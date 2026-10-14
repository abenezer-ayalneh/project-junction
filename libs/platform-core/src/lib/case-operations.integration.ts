/* eslint-disable @typescript-eslint/no-non-null-assertion -- integration requires a loopback DATABASE_URL */
import { randomBytes, randomUUID } from 'node:crypto'

import { GoodsCustomerDeliveryReadSchema, GoodsCustomerPickupReadSchema, type MixedCartSelection } from 'contracts'

import { AccessDeniedError } from './access.js'
import { goodsJson } from './goods-support.js'
import { LocalMixedPaymentAdapter, type MixedProviderEvent } from './local-mixed-payment.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 return and dispute operations PostgreSQL', () => {
	jest.setTimeout(30000)
	let repository: PostgresFoundation
	let other: PostgresFoundation
	let adapter: LocalMixedPaymentAdapter
	const secret = randomBytes(32).toString('hex')
	let now: Date
	const clock = () => new Date(now)
	async function customer() {
		const workspace = await repository.db.workspace.create({ data: { kind: 'real' } })
		const user = await repository.db.user.create({
			data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() },
		})
		const session = await repository.db.session.create({ data: { userId: user.id, workspaceId: workspace.id, expiresAt: new Date(Date.now() + 3600000) } })
		return { workspace, user, session }
	}
	async function vendor(twoStaff = false) {
		const owner = await customer()
		const vendor = await repository.db.vendor.create({
			data: {
				workspaceId: owner.workspace.id,
				applicationState: 'approved',
				publishedAt: new Date(),
				publicSlug: randomUUID(),
				displayName: 'Mixed quote Vendor',
			},
		})
		const location = await repository.db.location.create({ data: { vendorId: vendor.id, label: 'Shop', city: 'Test city' } })
		const membership = await repository.db.vendorMembership.create({
			data: { vendorId: vendor.id, userId: owner.user.id, role: 'vendor_owner', locationIds: [location.id] },
		})
		await repository.db.session.update({ where: { id: owner.session.id }, data: { activeVendorId: vendor.id, activeRole: 'vendor_owner' } })
		const product = await repository.createListing(owner.session.id, randomUUID(), {
			kind: 'product',
			category: 'goods',
			title: 'Mixed Product',
			description: 'Disposable quote Product.',
			priceCents: 1000,
		})
		await repository.db.listing.update({ where: { id: product.id }, data: { state: 'published' } })
		await repository.createInventoryMovement(owner.session.id, randomUUID(), {
			listingId: product.id,
			locationId: location.id,
			reason: 'received',
			quantityDelta: 20,
		})
		const zone = {
			id: randomUUID(),
			label: 'Local delivery',
			polygon: [
				[41, 9],
				[42, 9],
				[42, 10],
				[41, 10],
				[41, 9],
			],
			feeCents: 200,
			minimumCents: 1000,
			freeDeliveryThresholdCents: 3000,
			etaMinutes: 60,
		}
		await repository.configureGoodsLocation(owner.session.id, randomUUID(), location.id, {
			expectedVersion: 0,
			configuration: { pickupEnabled: true, returnTemplate: 'standard', deliveryZones: [zone] },
		})
		const linked = await repository.createStaffProfile(owner.session.id, randomUUID(), { displayName: 'Named Staff', memberUserId: owner.user.id })
		await repository.setStaffPublicConsent(owner.session.id, randomUUID(), linked.id, { expectedVersion: 1, publicDisplay: true })
		const hidden = twoStaff ? await repository.createStaffProfile(owner.session.id, randomUUID(), { displayName: 'Hidden Staff' }) : null
		const calendar = { timezone: 'UTC', weekly: [{ weekday: 1, hours: [{ startMinute: 540, endMinute: 1020 }], breaks: [] }], exceptions: [] }
		for (const staff of [linked, ...(hidden ? [hidden] : [])])
			await repository.configureStaffSchedule(owner.session.id, randomUUID(), staff.id, {
				expectedVersion: 0,
				schedule: {
					scopes: [
						{ mode: 'in_person', locationId: location.id, calendar },
						{ mode: 'online', locationId: null, calendar },
					],
				},
			})
		await repository.configureLocationSchedule(owner.session.id, randomUUID(), location.id, { expectedVersion: 0, calendar })
		const service = await repository.createListing(owner.session.id, randomUUID(), {
			kind: 'service',
			category: 'appointment',
			title: 'Mixed Service',
			description: 'Disposable quote Service.',
			priceCents: 1500,
			durationMinutes: 30,
		})
		const option = {
			id: randomUUID(),
			label: 'Fixed service',
			priceCents: 1500,
			durationMinutes: 30,
			bufferBeforeMinutes: 5,
			bufferAfterMinutes: 10,
			locationIds: [location.id],
			online: true,
			addons: [{ id: randomUUID(), label: 'Extra service', priceCents: 500, durationMinutes: 15 }],
			qualifications: [linked, ...(hidden ? [hidden] : [])].map((s) => ({ staffId: s.id, locationIds: [location.id], online: true })),
		}
		const configuration = { capacity: 'staff_only', options: [option] }
		await repository.configureService(owner.session.id, randomUUID(), service.id, { expectedVersion: 0, configuration, bookingPolicy: 'flexible' })
		await repository.configureServiceSchedulingRules(owner.session.id, randomUUID(), service.id, {
			expectedVersion: 0,
			rules: { timezone: 'UTC', leadTimeMinutes: 0, horizonDays: 30, slotIntervalMinutes: 15 },
		})
		await repository.db.listing.update({ where: { id: service.id }, data: { state: 'published' } })
		const selection: MixedCartSelection = {
			goodsGroups: [
				{
					vendorId: vendor.id,
					locationId: location.id,
					fulfillment: { method: 'pickup' },
					lines: [{ listingId: product.id, quantity: 1, expectedUnitPriceCents: 1000 }],
				},
			],
			bookings: [
				{
					intentId: randomUUID(),
					quantity: 1,
					expectedPriceCents: 1500,
					selection: {
						listingId: service.id,
						optionId: option.id,
						addonIds: [],
						mode: 'in_person',
						locationId: location.id,
						staffId: null,
						start: '2026-10-12T09:15:00Z',
						expectedConfigurationVersion: 1,
						expectedRulesVersion: 1,
					},
				},
			],
		}
		return { owner, vendor, location, membership, product, service, linked, hidden, option, configuration, zone, selection }
	}
	beforeEach(async () => {
		now = new Date('2026-10-12T08:00:00Z')
		adapter = new LocalMixedPaymentAdapter(secret)
		repository = new PostgresFoundation(process.env['DATABASE_URL']!, undefined, undefined, undefined, undefined, clock, undefined, undefined, adapter)
		other = new PostgresFoundation(process.env['DATABASE_URL']!, undefined, undefined, undefined, undefined, clock, undefined, undefined, adapter)
		// Mixed hold fixtures explicitly configure their controlled zero-rate
		// policy; production does not infer a commission when none was published.
		if (!(await repository.db.commissionRate.findFirst({ where: { vendorId: null, effectiveFrom: { lte: now } } }))) {
			const control = await customer()
			await repository.db.platformFinanceGrant.create({
				data: {
					userId: control.user.id,
					workspaceId: control.workspace.id,
					expiresAt: new Date(Date.now() + 3600000),
					grantedBy: 'C02 control fixture',
					reason: 'Controlled quote regression policy',
				},
			})
			await repository.publishCommissionRate(control.session.id, randomUUID(), {
				vendorId: null,
				basisPoints: 0,
				effectiveFrom: '2026-10-12T00:00:00Z',
				effectiveUntil: null,
				reason: 'Explicit zero-rate regression fixture',
			})
		}
	})
	afterEach(async () => {
		// Finish this fixture's asynchronous work before the next fixture resets
		// its clock. Pending cases must not leak future timestamps into that run.
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		await Promise.all([repository.close(), other.close()])
	})
	async function save(sessionId: string, selection: MixedCartSelection, expectedVersion = 0, key = randomUUID()) {
		return repository.writeMixedCart(sessionId, key, { expectedVersion, selection })
	}
	async function quote(sessionId: string, cart: { cartId: string | null; version: number }, key = randomUUID()) {
		return repository.createMixedQuote(sessionId, key, { cartId: cart.cartId!, expectedVersion: cart.version })
	}
	async function campaign(amount = 1000) {
		const f = await customer()
		await repository.db.platformFinanceGrant.create({
			data: {
				userId: f.user.id,
				workspaceId: f.workspace.id,
				expiresAt: new Date(Date.now() + 3600000),
				grantedBy: 'C04 fixture',
				reason: 'Controlled configuration',
			},
		})
		return repository.publishPlatformCampaign(f.session.id, randomUUID(), {
			definition: {
				code: `C_${randomUUID().slice(0, 12)}`,
				validFrom: '2026-10-12T00:00:00Z',
				validUntil: '2026-10-13T00:00:00Z',
				scope: { kinds: ['goods', 'booking'], listingIds: [] },
				rule: { kind: 'fixed', minorUnits: 100 },
				minimumMinorUnits: 0,
				usageLimit: null,
				perCustomerLimit: null,
				refundFundingRule: 'proportional_original_allocations',
			},
			vendorIds: [],
			budget: { minorUnits: amount, currency: 'ETB' },
			reason: 'C04 controlled campaign',
		})
	}
	async function prepared(c: Awaited<ReturnType<typeof customer>>, selection: MixedCartSelection) {
		const old = await repository.readMixedCart(c.session.id)
		const cart = await save(c.session.id, selection, old.version)
		return quote(c.session.id, cart)
	}
	const hold = (sessionId: string, quoteId: string, key = randomUUID(), repo = repository) => repo.createMixedHold(sessionId, key, { quoteId })
	async function event(id: string, outcome: MixedProviderEvent['outcome'] = 'succeeded', changes: Partial<MixedProviderEvent> = {}) {
		const p = await repository.db.mixedPaymentAttempt.findUniqueOrThrow({ where: { id } })
		return {
			...{
				eventId: randomUUID(),
				paymentId: p.id,
				workspaceId: p.workspaceId,
				reference: p.providerReference,
				merchant: 'junction' as const,
				environment: 'local-controlled' as const,
				amount: { minorUnits: Number(p.amountMinorUnits), currency: 'ETB' as const },
				outcome,
				occurredAt: now.toISOString(),
			},
			...changes,
		}
	}
	async function receive(e: unknown, repo = repository) {
		const raw = Buffer.from(JSON.stringify(e))
		return repo.receiveMixedPaymentWebhook(raw, adapter.sign(raw, now))
	}
	async function paid(quantity = 1, days = 7, promoted = false, future = false, delivery = false) {
		process.env['JUNCTION_GOODS_HANDOFF_SECRET'] = secret
		process.env['JUNCTION_BOOKING_ATTENDANCE_SECRET'] = secret
		const c = await customer(),
			v = await vendor()
		if (days === 14)
			await repository.configureGoodsLocation(v.owner.session.id, randomUUID(), v.location.id, {
				expectedVersion: 1,
				configuration: { pickupEnabled: true, returnTemplate: 'flexible', deliveryZones: [] },
			})
		const promotion = promoted ? await campaign() : null
		const q = await prepared(c, {
			...v.selection,
			bookings: future ? v.selection.bookings.map((b) => ({ ...b, selection: { ...b.selection, start: '2026-10-19T09:15:00Z' } })) : v.selection.bookings,
			promotions: { vendorCouponId: null, platformCampaignId: promotion?.promotionId ?? null },
			goodsGroups: [
				{
					...v.selection.goodsGroups[0],
					fulfillment: delivery
						? {
								method: 'delivery',
								zoneId: v.zone.id,
								address: { contactName: 'Customer', phone: '0911000000', locality: 'Test city', address: 'Original gate', point: [41.5, 9.5] },
							}
						: { method: 'pickup' },
					lines: [{ ...v.selection.goodsGroups[0].lines[0], quantity }],
				},
			],
		})
		const h = await hold(c.session.id, q.quoteId),
			payment = await repository.startMixedPayment(c.session.id, randomUUID(), { holdId: h.holdId })
		await receive(await event(payment.paymentId))
		const result = await repository.readMixedPayment(c.session.id, payment.paymentId)
		const purchase = await repository.readMixedPurchase(c.session.id, result.purchaseId!)
		return { c, v, purchase, order: purchase.orders[0], booking: purchase.bookings[0], delivery }
	}
	async function goodsHandoff(f: Awaited<ReturnType<typeof paid>>) {
		const fulfillment = await repository.readGoodsFulfillment(f.v.owner.session.id, f.order.orderId)
		await repository.prepareGoodsFulfillment(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		if (f.delivery) {
			await repository.deliveryMilestone(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, { action: 'dispatch' })
			const ready = GoodsCustomerDeliveryReadSchema.parse(await repository.readDelivery(f.c.session.id, fulfillment.fulfillmentId, true))
			await repository.deliveryHandoff(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
				proof: { method: 'code', code: ready.collectionProof!.code },
			})
			return
		}
		await repository.readyGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		const ready = GoodsCustomerPickupReadSchema.parse(await repository.readGoodsFulfillment(f.c.session.id, f.order.orderId, true))
		await repository.collectGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
			proof: { method: 'code', code: ready.collectionProof!.code },
		})
	}
	const evidence = [{ category: 'customer_statement', statement: 'The delivered goods differ from the original purchased description.' }]
	async function finance(scope: string) {
		const a = await customer()
		await repository.db.platformFinanceGrant.create({
			data: {
				userId: a.user.id,
				workspaceId: a.workspace.id,
				expiresAt: new Date(Date.now() + 90 * 86400000),
				grantedBy: 'C02 isolated fixture',
				reason: 'Scoped financial case proof',
				settlementWorkspaceIds: [scope],
			},
		})
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		return a
	}
	async function fixture(quantity = 2, delivery = false) {
		const f = await paid(quantity, 7, false, false, delivery)
		await goodsHandoff(f)
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'goods_line', lineId: line.id, quantity: 1 },
			reason: 'The received Product differs from its original terms.',
			evidence,
		})
		return { ...f, line, case: c, a: await finance(f.v.owner.workspace.id), b: await finance(f.v.owner.workspace.id) }
	}
	const proposal = (version: number, outcome: unknown) => ({
		action: 'propose',
		expectedVersion: version,
		outcome,
		basis: 'material_misdescription',
		reason: 'Reviewed the original policy and scoped participant evidence.',
		evidence,
	})
	async function decide(f: Awaited<ReturnType<typeof fixture>>, outcome: unknown) {
		const p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(f.case.version, outcome))
		const op = p.operations.find((o) => o.kind === 'proposal')!
		return repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, {
			action: 'approve',
			expectedVersion: p.case.version,
			proposalId: op.id,
			reason: 'Independent review of the original funding and evidence.',
		})
	}
	test('no-refund releases only exact goods value; unrelated Booking and original policy survive', async () => {
		const f = await fixture()
		expect((await repository.readPurchaseAftercare(f.c.session.id, f.purchase.purchaseId)).orders[0].lines[0].returnQuantity).toBe(1)
		const before = await repository.readVendorEarnings(f.v.owner.session.id)
		const lot = before.lots.find((l) => l.goodsOrderLineId === f.line.id)!
		expect(lot.amounts.frozen).toBe(1000)
		const completed = await decide(f, { kind: 'no_refund' })
		expect(completed.case.state).toBe('closed')
		expect((await repository.readPurchaseAftercare(f.c.session.id, f.purchase.purchaseId)).orders[0].lines[0].returnQuantity).toBe(2)
		expect(completed.refund).toBeNull()
		expect((await repository.readVendorEarnings(f.v.owner.session.id)).lots.find((l) => l.allocationId === lot.allocationId)!.amounts.frozen).toBe(0)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('partial refund conserves original funding, stays pending until verified, and replay cannot refund twice', async () => {
		const f = await fixture()
		const p = await repository.caseResolution(
			f.a.session.id,
			randomUUID(),
			f.case.id,
			proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 }),
		)
		const op = p.operations.find((o) => o.kind === 'proposal')!,
			key = randomUUID()
		const command = { action: 'approve', expectedVersion: p.case.version, proposalId: op.id, reason: 'Independent scoped half-value approval.' }
		const approved = await repository.caseResolution(f.b.session.id, key, f.case.id, command)
		expect(approved.case.state).toBe('refund_pending')
		expect(approved.refund?.amountMinorUnits).toBe(500)
		expect(await repository.completeCaseRefunds()).toBe(0)
		await repository.reconcileMixedComponentRefunds()
		expect(await repository.completeCaseRefunds()).toBe(1)
		const replay = await repository.caseResolution(f.b.session.id, key, f.case.id, command)
		expect(replay.replayed).toBe(true)
		expect(replay.case.state).toBe('closed')
		expect(await repository.completeCaseRefunds()).toBe(0)
		expect(
			await repository.db.goodsRefundOperation.count({ where: { semanticKey: 'case:' + approved.operations.find((o) => o.kind === 'approval')!.id } }),
		).toBe(1)
		await expect(repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, command)).rejects.toThrow()
	})
	test('full refund affects exact goods units without returning stock or cancelling independent Booking', async () => {
		const f = await fixture(),
			stock = await repository.db.inventoryMovement.count()
		const approved = await decide(f, { kind: 'full_refund' })
		expect(approved.refund?.amountMinorUnits).toBe(1000)
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		expect(await repository.db.inventoryMovement.count()).toBe(stock)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('fault mediation refunds the complete affected delivery fee once while preserving Booking value', async () => {
		const f = await fixture(1, true)
		const result = await decide(f, { kind: 'partial_refund', numerator: 1, denominator: 2 })
		expect(result.refund?.amountMinorUnits).toBe(700)
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const parts = await repository.db.mixedRefundFunding.findMany({ where: { goodsRefundId: result.refund!.id }, include: { allocation: true } })
		expect(parts.find((p) => p.allocation.kind === 'delivery')?.customerMinorUnits).toBe(200)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('promoted goods mediation preserves original cash and subsidy through partial then residual recovery', async () => {
		const f = await paid(2, 7, true)
		await goodsHandoff(f)
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'goods_line', lineId: line.id, quantity: 1 },
			reason: 'Promoted Product differs from the purchased description.',
			evidence,
		})
		const a = await finance(f.v.owner.workspace.id),
			b = await finance(f.v.owner.workspace.id)
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 }))
		const result = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: 2,
			proposalId: p.operations[0].id,
			reason: 'Checked original promotional sources and partial outcome.',
		})
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const funding = await repository.db.mixedRefundFunding.findMany({ where: { goodsRefundId: result.refund!.id } })
		const held = await repository.db.caseReservation.findUniqueOrThrow({ where: { caseId: c.id } })
		const original = held.funding as { customer: number; subsidy: number }[]
		const expectedCash = Math.floor(original.reduce((sum, p) => sum + p.customer, 0) / 2)
		const expectedSubsidy = Math.floor(original.reduce((sum, p) => sum + p.subsidy, 0) / 2)
		expect(funding.reduce((sum, p) => sum + p.customerMinorUnits, 0)).toBe(expectedCash)
		expect(funding.reduce((sum, p) => sum + p.subsidyMinorUnits, 0)).toBe(expectedSubsidy)
		expect(funding.reduce((sum, p) => sum + p.subsidyMinorUnits, 0)).toBeGreaterThan(0)
		expect(funding.reduce((sum, p) => sum + p.customerMinorUnits, 0)).toBe(result.refund?.amountMinorUnits)
		const residual = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'goods_line', lineId: line.id, quantity: 1 },
			reason: 'Resolve the remaining original value of the same Product.',
			evidence,
		})
		const next = await repository.caseResolution(a.session.id, randomUUID(), residual.id, proposal(1, { kind: 'full_refund' }))
		await repository.caseResolution(b.session.id, randomUUID(), residual.id, {
			action: 'approve',
			expectedVersion: 2,
			proposalId: next.operations[0].id,
			reason: 'Checked residual entitlement without another original sale.',
		})
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const all = await repository.db.mixedRefundFunding.findMany({ where: { allocation: { goodsOrderLineId: line.id } } })
		expect(all.reduce((sum, p) => sum + p.customerMinorUnits + p.subsidyMinorUnits, 0)).toBe(1000)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('competing checker decisions commit once; denial retains the exact affected freeze', async () => {
		const f = await fixture()
		const p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))
		const command = {
			action: 'deny',
			expectedVersion: 2,
			proposalId: p.operations[0].id,
			reason: 'The proposed outcome needs further participant evidence.',
		}
		const results = await Promise.allSettled([
			repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, command),
			other.caseResolution(f.b.session.id, randomUUID(), f.case.id, command),
		])
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		expect(await repository.db.caseOperation.count({ where: { caseId: f.case.id, kind: 'denial' } })).toBe(1)
		expect(await repository.db.caseRefund.count({ where: { operation: { caseId: f.case.id } } })).toBe(0)
		expect((await repository.readCase(f.c.session.id, f.case.id)).state).toBe('in_review')
		expect((await repository.readVendorEarnings(f.v.owner.session.id)).lots.find((l) => l.goodsOrderLineId === f.line.id)?.amounts.frozen).toBe(1000)
	})
	test.each(['completed', 'no_show'] as const)(
		'checked no-refund resolves a %s contest without fabricating attendance or refunding goods',
		async (outcome) => {
			const f = await paid()
			if (outcome === 'completed') {
				now = new Date(f.booking.snapshot.start)
				const proof = await repository.readBookingAttendanceProof(f.c.session.id, f.booking.bookingId)
				now = new Date(f.booking.snapshot.end)
				await repository.confirmBookingAttendance(f.v.owner.session.id, randomUUID(), f.booking.bookingId, {
					expectedVersion: 1,
					method: 'code',
					proof: proof.code,
					confirmed: true,
				})
			} else {
				now = new Date(f.booking.snapshot.end)
				await repository.reportBookingNoShow(f.v.owner.session.id, randomUUID(), f.booking.bookingId, {
					expectedVersion: 1,
					reason: 'customer_absent',
					waitedUntil: now.toISOString(),
					contactAttempts: [f.booking.snapshot.start],
					note: 'Staff reported an absent Customer after contact.',
				})
			}
			await repository.contestBookingAttendance(f.c.session.id, randomUUID(), f.booking.bookingId, {
				expectedVersion: 2,
				reason: 'Purchased service outcome disputed.',
			})
			const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
				kind: 'dispute',
				target: { type: 'booking', bookingId: f.booking.bookingId },
				reason: 'Review the disputed original service outcome.',
				evidence,
			})
			const a = await finance(f.v.owner.workspace.id),
				b = await finance(f.v.owner.workspace.id)
			const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, { ...proposal(1, { kind: 'no_refund' }), basis: 'booking_contest' })
			const result = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
				action: 'approve',
				expectedVersion: 2,
				proposalId: p.operations[0].id,
				reason: 'Independent review retains the original service consideration.',
			})
			expect(result.case.state).toBe('closed')
			expect(result.refund).toBeNull()
			const attendance = await repository.readBookingAttendance(f.c.session.id, f.booking.bookingId)
			expect(attendance.state).toBe('case_decided')
			expect(attendance.contestedAt).not.toBeNull()
			expect(attendance.completedAt).toBe(outcome === 'completed' ? f.booking.snapshot.end : null)
			expect(attendance.noShowFinalAt).toBeNull()
			now = new Date(now.getTime() + 48 * 3600000)
			const earnings = await repository.readVendorEarnings(f.v.owner.session.id)
			expect(earnings.lots.find((l) => l.bookingId === f.booking.bookingId)?.amounts).toMatchObject({ available: 1500, frozen: 0, refunded: 0 })
			expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).orders[0].state).toBe('confirmed')
		},
	)
	test('a later ordinary return refunds only residual unit value after partial compensation', async () => {
		const f = await fixture()
		await decide(f, { kind: 'partial_refund', numerator: 1, denominator: 2 })
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const ret = await repository.submitGoodsReturn(f.c.session.id, randomUUID(), f.order.orderId, {
			lineId: f.line.id,
			quantity: 1,
			reason: 'material_misdescription',
			unused: false,
			evidence: 'The same partially compensated unit is now physically returned.',
		})
		for (const command of [
			{ action: 'approve', instructions: 'Return this exact Product quantity to this Location.' },
			{ action: 'ship', evidence: 'The Customer shipped the inspected quantity to the Vendor.' },
			{ action: 'receive', evidence: 'The Vendor received the exact documented returned quantity.' },
			{ action: 'inspect', evidence: 'The returned Product was inspected and can be restocked.', stockDisposition: 'restock' },
			{ action: 'refund', evidence: 'Refund only the remaining original unit funding.' },
		])
			await repository.actOnGoodsReturn(
				command.action === 'ship' ? f.c.session.id : f.v.owner.session.id,
				randomUUID(),
				ret.returnId,
				command,
				command.action === 'ship' ? 'customer' : 'vendor',
			)
		const returned = await repository.readGoodsReturn(f.c.session.id, ret.returnId, 'customer')
		expect(returned.refund?.amountCents).toBe(500)
		await repository.reconcileMixedComponentRefunds()
		const funding = await repository.db.mixedRefundFunding.findMany({ where: { allocation: { goodsOrderLineId: f.line.id } } })
		expect(funding.reduce((sum, r) => sum + r.customerMinorUnits, 0)).toBe(1000)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('live Finance scope, fresh MFA and a distinct current maker/checker are required', async () => {
		const f = await fixture(),
			stranger = await customer()
		await expect(repository.caseResolution(stranger.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))).rejects.toThrow(
			AccessDeniedError,
		)
		await expect(repository.caseResolution(f.v.owner.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))).rejects.toThrow(
			AccessDeniedError,
		)
		const p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' })),
			op = p.operations[0]
		const check = { action: 'approve', expectedVersion: p.case.version, proposalId: op.id, reason: 'Current separate checker review.' }
		await expect(repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, check)).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: f.b.session.id }, data: { mfaVerifiedAt: null, recentAuthAt: null } })
		await expect(repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, check)).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: f.b.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		await repository.db.platformFinanceGrant.update({
			where: { userId_workspaceId: { userId: f.a.user.id, workspaceId: f.a.workspace.id } },
			data: { revokedAt: now },
		})
		await expect(repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, check)).rejects.toThrow(AccessDeniedError)
	})
	test('new evidence and exact expiry invalidate the pending proposal without releasing its affected hold', async () => {
		const f = await fixture()
		const p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))
		await repository.caseCommand(f.c.session.id, randomUUID(), f.case.id, {
			action: 'message',
			expectedVersion: 2,
			statement: 'New participant evidence changes the case record.',
			evidence: [],
		})
		await expect(
			repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, {
				action: 'approve',
				expectedVersion: 3,
				proposalId: p.operations[0].id,
				reason: 'Stale evidence must not authorize a refund.',
			}),
		).rejects.toThrow()
		const next = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(3, { kind: 'full_refund' }))
		now = new Date(now.getTime() + 15 * 60 * 1000)
		for (const actor of [f.a, f.b]) await repository.db.session.update({ where: { id: actor.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		await expect(
			repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, {
				action: 'approve',
				expectedVersion: 4,
				proposalId: next.operations.find((o) => o.kind === 'proposal' && o.id !== p.operations[0].id)!.id,
				reason: 'Exact proposal deadline has been reached.',
			}),
		).rejects.toThrow()
		expect((await repository.readVendorEarnings(f.v.owner.session.id)).lots.find((l) => l.goodsOrderLineId === f.line.id)!.amounts.frozen).toBe(1000)
	})
	test('original reservation and financial evidence reject edits and deletion', async () => {
		const f = await fixture(),
			p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))
		await expect(
			repository.db.caseOperation.update({ where: { id: p.operations[0].id }, data: { payload: goodsJson({ forged: true }) } }),
		).rejects.toThrow()
		await expect(repository.db.caseReservation.update({ where: { caseId: f.case.id }, data: { funding: goodsJson([]) } })).rejects.toThrow()
		await expect(repository.db.caseOperation.deleteMany({ where: { caseId: f.case.id } })).rejects.toThrow()
	})
	test('confirmed provider-disrupted Booking refunds in full, releases Staff, and preserves goods', async () => {
		const f = await paid(2, 7, false, true),
			a = await finance(f.v.owner.workspace.id),
			b = await finance(f.v.owner.workspace.id)
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'booking', bookingId: f.booking.bookingId },
			reason: 'The Vendor cannot provide the confirmed appointment.',
			evidence,
		})
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, { ...proposal(1, { kind: 'full_refund' }), basis: 'provider_failure' })
		const approved = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: p.case.version,
			proposalId: p.operations[0].id,
			reason: 'Confirmed provider disruption returns all remaining value.',
		})
		expect(approved.refund?.amountMinorUnits).toBe(1500)
		expect((await repository.readBooking(f.c.session.id, f.booking.bookingId)).state).toBe('cancelled')
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).orders[0].state).toBe('confirmed')
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		expect((await repository.readCaseOperations(f.c.session.id, c.id)).case.state).toBe('closed')
	})
	test('completed Booking partial dispute reverses only its original component and releases retained value', async () => {
		const f = await paid()
		now = new Date(f.booking.snapshot.start)
		const proof = await repository.readBookingAttendanceProof(f.c.session.id, f.booking.bookingId)
		now = new Date(f.booking.snapshot.end)
		await repository.confirmBookingAttendance(f.v.owner.session.id, randomUUID(), f.booking.bookingId, {
			expectedVersion: 1,
			method: 'code',
			proof: proof.code,
			confirmed: true,
		})
		const a = await finance(f.v.owner.workspace.id),
			b = await finance(f.v.owner.workspace.id)
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'booking', bookingId: f.booking.bookingId },
			reason: 'The completed service differs from its purchased terms.',
			evidence,
		})
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, {
			...proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 }),
			basis: 'booking_contest',
		})
		const approved = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: p.case.version,
			proposalId: p.operations[0].id,
			reason: 'Independent half-value service dispute approval.',
		})
		expect(approved.refund?.amountMinorUnits).toBe(750)
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const allocation = await repository.db.mixedCommerceAllocation.findUniqueOrThrow({ where: { bookingId: f.booking.bookingId } })
		const funding = await repository.db.mixedRefundFunding.findMany({ where: { allocationId: allocation.id } })
		expect(funding.reduce((s, r) => s + r.customerMinorUnits, 0)).toBe(750)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).orders[0].state).toBe('confirmed')
	})
	test('standalone historical goods use bounded residual cash without retrospective sale postings', async () => {
		const buyer = await customer(),
			v = await vendor()
		const q = await repository.createGoodsQuote(buyer.session.id, randomUUID(), {
			groups: [
				{ vendorId: v.vendor.id, locationId: v.location.id, fulfillment: { method: 'pickup' }, lines: [{ listingId: v.product.id, quantity: 2 }] },
			],
		})
		const h = await repository.createGoodsHold(buyer.session.id, randomUUID(), { quoteId: q.quoteId }),
			payment = await repository.startGoodsPayment(buyer.session.id, randomUUID(), { holdId: h.holdId })
		await repository.recordLocalGoodsPaymentResult(buyer.session.id, randomUUID(), payment.paymentId, { outcome: 'succeeded' })
		const ready = await repository.readGoodsPayment(buyer.session.id, payment.paymentId),
			purchase = await repository.readGoodsPurchase(buyer.session.id, ready.purchaseId!)
		const order = purchase.orders[0],
			fulfillment = await repository.readGoodsFulfillment(v.owner.session.id, order.orderId)
		await repository.prepareGoodsFulfillment(v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		await repository.readyGoodsPickup(v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		const handoff = GoodsCustomerPickupReadSchema.parse(await repository.readGoodsFulfillment(buyer.session.id, order.orderId, true))
		await repository.collectGoodsPickup(v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
			proof: { method: 'code', code: handoff.collectionProof!.code },
		})
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: order.orderId } }),
			a = await finance(v.owner.workspace.id),
			b = await finance(v.owner.workspace.id)
		const c = await repository.caseIntake(buyer.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'goods_line', lineId: line.id, quantity: 1 },
			reason: 'The standalone purchased goods need scoped financial mediation.',
			evidence,
		})
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 })),
			ledger = await repository.db.ledgerTransaction.count()
		const approved = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: p.case.version,
			proposalId: p.operations[0].id,
			reason: 'Independent standalone residual funding approval.',
		})
		expect(approved.refund?.amountMinorUnits).toBe(500)
		await repository.reconcileGoodsRefunds()
		await repository.completeCaseRefunds()
		expect(await repository.db.ledgerTransaction.count()).toBe(ledger)
		expect(await repository.db.legacyGoodsUnitRefund.count({ where: { lineId: line.id } })).toBe(1)
	})
	test.each([7, 14] as const)(
		'scoped %i-day unused return follows actual logistics and inspection; exchange is a fresh current-price Purchase',
		async (days) => {
			const f = await paid(1, days, false, true)
			await goodsHandoff(f)
			const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
			const ret = await repository.submitGoodsReturn(f.c.session.id, randomUUID(), f.order.orderId, {
				lineId: line.id,
				quantity: 1,
				reason: 'change_of_mind',
				unused: true,
				evidence: 'Unused goods are returned under their original selected policy.',
			})
			const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
				kind: 'return',
				target: { type: 'goods_line', lineId: line.id, quantity: 1 },
				returnId: ret.returnId,
				reason: 'Complete the original unused goods return.',
				evidence,
			})
			for (const command of [
				{ action: 'approve', instructions: 'Ship this unused Product to its original Vendor Location.' },
				{ action: 'ship', evidence: 'Customer shipped the original unused purchased quantity.' },
				{ action: 'receive', evidence: 'Vendor received the exact unused Product quantity.' },
				{ action: 'inspect', evidence: 'The unused original Product can be restocked.', stockDisposition: 'restock' },
			])
				await repository.actOnGoodsReturn(
					command.action === 'ship' ? f.c.session.id : f.v.owner.session.id,
					randomUUID(),
					ret.returnId,
					command,
					command.action === 'ship' ? 'customer' : 'vendor',
				)
			const a = await finance(f.v.owner.workspace.id),
				b = await finance(f.v.owner.workspace.id)
			const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, { ...proposal(1, { kind: 'full_refund' }), basis: 'change_of_mind' })
			const result = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
				action: 'approve',
				expectedVersion: p.case.version,
				proposalId: p.operations[0].id,
				reason: 'Unused return follows original policy with no restocking fee.',
			})
			expect(result.refund?.amountMinorUnits).toBe(1000)
			await repository.reconcileMixedComponentRefunds()
			await repository.completeCaseRefunds()
			expect((await repository.readGoodsReturn(f.c.session.id, ret.returnId, 'customer')).state).toBe('refunded')
			await repository.db.listing.update({ where: { id: f.v.product.id }, data: { priceCents: 2000 } })
			const old = await repository.readMixedCart(f.c.session.id)
			const next = await repository.writeMixedCart(f.c.session.id, randomUUID(), {
				expectedVersion: old.version,
				selection: {
					goodsGroups: [
						{
							vendorId: f.v.vendor.id,
							locationId: f.v.location.id,
							fulfillment: { method: 'pickup' },
							lines: [{ listingId: f.v.product.id, quantity: 1, expectedUnitPriceCents: 2000 }],
						},
					],
					bookings: [],
				},
			})
			const q = await repository.createMixedQuote(f.c.session.id, randomUUID(), { cartId: next.cartId, expectedVersion: next.version })
			const h = await repository.createMixedHold(f.c.session.id, randomUUID(), { quoteId: q.quoteId }),
				pay = await repository.startMixedPayment(f.c.session.id, randomUUID(), { holdId: h.holdId })
			await receive(await event(pay.paymentId))
			const current = await repository.readMixedPayment(f.c.session.id, pay.paymentId)
			expect(current.purchaseId).not.toBe(f.purchase.purchaseId)
			const purchase = await repository.readMixedPurchase(f.c.session.id, current.purchaseId!)
			expect(purchase.orders[0].lines[0].funding.listMinorUnits).toBe(2000)
			expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).orders[0].lines[0].funding.listMinorUnits).toBe(1000)
		},
	)
	test('30-day fault protection uses original handoff; later acceptance requires an explicit checked exception', async () => {
		const f = await paid(2, 7, false, true)
		await goodsHandoff(f)
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
		now = new Date(now.getTime() + 30 * 86400000)
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
				kind: 'dispute',
				target: { type: 'goods_line', lineId: line.id, quantity: 1 },
				reason: 'A fault is documented after the original thirty-day baseline.',
				evidence,
			}),
			a = await finance(f.v.owner.workspace.id),
			b = await finance(f.v.owner.workspace.id)
		await expect(repository.caseResolution(a.session.id, randomUUID(), c.id, proposal(1, { kind: 'full_refund' }))).rejects.toThrow('window has ended')
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, {
			...proposal(1, { kind: 'full_refund' }),
			lateFaultException: 'Reviewed evidence justifies this explicitly accepted later fault claim.',
		})
		const result = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: 2,
			proposalId: p.operations[0].id,
			reason: 'Independent approval of the recorded later-fault exception.',
		})
		expect(result.refund?.amountMinorUnits).toBe(1000)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).bookings[0].state).toBe('confirmed')
	})
	test('a failed provider attempt preserves pending intent; retry completes without another posting or refund', async () => {
		const f = await fixture(),
			approved = await decide(f, { kind: 'partial_refund', numerator: 1, denominator: 2 })
		const fail = jest.spyOn(adapter, 'refund').mockRejectedValue(new Error('Controlled provider outage'))
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		expect((await repository.readCaseOperations(f.c.session.id, f.case.id)).refund?.state).toBe('pending')
		fail.mockRestore()
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const posting = await repository.db.mixedRefundFunding.findFirstOrThrow({ where: { goodsRefundId: approved.refund!.id } })
		expect(posting.ledgerId).not.toBeNull()
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		expect((await repository.db.mixedRefundFunding.findFirstOrThrow({ where: { id: posting.id } })).ledgerId).toBe(posting.ledgerId)
	})
	test('case evidence failure rolls back approval, refund, source funding and state together', async () => {
		const f = await fixture(),
			p = await repository.caseResolution(f.a.session.id, randomUUID(), f.case.id, proposal(1, { kind: 'full_refund' }))
		await repository.db.$executeRawUnsafe(
			`CREATE FUNCTION reject_case_approval_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='approval' THEN RAISE EXCEPTION 'Controlled case history failure'; END IF; RETURN NEW; END; $$`,
		)
		await repository.db.$executeRawUnsafe(
			'CREATE TRIGGER reject_case_approval_event BEFORE INSERT ON support_case_events FOR EACH ROW EXECUTE FUNCTION reject_case_approval_event()',
		)
		try {
			await expect(
				repository.caseResolution(f.b.session.id, randomUUID(), f.case.id, {
					action: 'approve',
					expectedVersion: 2,
					proposalId: p.operations[0].id,
					reason: 'Approval must be atomic with original evidence and refund intent.',
				}),
			).rejects.toThrow()
			expect(await repository.db.caseRefund.count({ where: { operation: { caseId: f.case.id } } })).toBe(0)
			expect(await repository.db.caseOperation.count({ where: { caseId: f.case.id, kind: 'approval' } })).toBe(0)
			expect((await repository.readCase(f.c.session.id, f.case.id)).version).toBe(2)
		} finally {
			await repository.db.$executeRawUnsafe('DROP TRIGGER reject_case_approval_event ON support_case_events')
			await repository.db.$executeRawUnsafe('DROP FUNCTION reject_case_approval_event()')
		}
	})
	test('Booking mediation includes original and additive captures without affecting goods', async () => {
		const f = await paid(1, 7, false, true)
		const amendment = await repository.amendBooking(f.c.session.id, randomUUID(), f.booking.bookingId, {
			expectedVersion: 1,
			selection: {
				listingId: f.v.service.id,
				optionId: f.v.option.id,
				addonIds: [f.v.option.addons[0].id],
				mode: 'in_person',
				locationId: f.v.location.id,
				staffId: null,
				start: '2026-10-19T10:15:00Z',
				expectedConfigurationVersion: 1,
				expectedRulesVersion: 1,
			},
			extraPaymentOutcome: 'succeeded',
		})
		expect(amendment.deltaCents).toBe(500)
		const book = await repository.readBooking(f.c.session.id, f.booking.bookingId)
		now = new Date(book.snapshot.start)
		const proof = await repository.readBookingAttendanceProof(f.c.session.id, book.bookingId)
		now = new Date(book.snapshot.end)
		await repository.confirmBookingAttendance(f.v.owner.session.id, randomUUID(), book.bookingId, {
			expectedVersion: book.version,
			method: 'code',
			proof: proof.code,
			confirmed: true,
		})
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
				kind: 'dispute',
				target: { type: 'booking', bookingId: book.bookingId },
				reason: 'Original and amended appointment consideration is contested.',
				evidence,
			}),
			a = await finance(f.v.owner.workspace.id),
			b = await finance(f.v.owner.workspace.id)
		const p = await repository.caseResolution(a.session.id, randomUUID(), c.id, {
			...proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 }),
			basis: 'booking_contest',
		})
		const result = await repository.caseResolution(b.session.id, randomUUID(), c.id, {
			action: 'approve',
			expectedVersion: 2,
			proposalId: p.operations[0].id,
			reason: 'Independent review of both original and additive funding.',
		})
		expect(result.refund?.amountMinorUnits).toBe(1000)
		await repository.reconcileMixedComponentRefunds()
		await repository.completeCaseRefunds()
		const parts = await repository.db.mixedRefundFunding.findMany({ where: { bookingRefundId: result.refund!.id } })
		expect(parts).toHaveLength(2)
		expect(parts.some((p) => p.additionalCaptureId !== null)).toBe(true)
		expect((await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).orders[0].state).toBe('confirmed')
	})
	test('standalone Booking mediation uses original captured cash and verified native refund recovery', async () => {
		const c = await customer(),
			v = await vendor()
		const hold = await repository.createBookingHold(c.session.id, randomUUID(), v.selection.bookings[0].selection)
		const payment = await repository.startBookingPayment(c.session.id, randomUUID(), { holdId: hold.holdId })
		await repository.recordLocalBookingPaymentResult(c.session.id, randomUUID(), payment.paymentId, { outcome: 'succeeded' })
		const result = await repository.readBookingPayment(c.session.id, payment.paymentId)
		const booking = await repository.readBooking(c.session.id, result.bookingId!)
		now = new Date(booking.snapshot.start)
		const proof = await repository.readBookingAttendanceProof(c.session.id, booking.bookingId)
		now = new Date(booking.snapshot.end)
		await repository.confirmBookingAttendance(v.owner.session.id, randomUUID(), booking.bookingId, {
			expectedVersion: 1,
			method: 'code',
			proof: proof.code,
			confirmed: true,
		})
		const claim = await repository.caseIntake(c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'booking', bookingId: booking.bookingId },
			reason: 'Review original standalone service consideration.',
			evidence,
		})
		const a = await finance(v.owner.workspace.id),
			b = await finance(v.owner.workspace.id)
		const proposalResult = await repository.caseResolution(a.session.id, randomUUID(), claim.id, {
			...proposal(1, { kind: 'partial_refund', numerator: 1, denominator: 2 }),
			basis: 'booking_contest',
		})
		const approved = await repository.caseResolution(b.session.id, randomUUID(), claim.id, {
			action: 'approve',
			expectedVersion: 2,
			proposalId: proposalResult.operations[0].id,
			reason: 'Checked original captured cash and partial service outcome.',
		})
		expect(approved.refund?.amountMinorUnits).toBe(750)
		expect(approved.case.state).toBe('refund_pending')
		await repository.reconcileBookingRefunds()
		await repository.completeCaseRefunds()
		expect((await repository.readCaseOperations(c.session.id, claim.id)).case.state).toBe('closed')
		expect(await repository.db.mixedRefundFunding.count({ where: { bookingRefundId: approved.refund!.id } })).toBe(0)
	})
})

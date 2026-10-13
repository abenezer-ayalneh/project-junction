/* eslint-disable @typescript-eslint/no-non-null-assertion -- integration requires a loopback DATABASE_URL */
import { randomBytes, randomUUID } from 'node:crypto'

import { GoodsCustomerPickupReadSchema, type MixedCartSelection } from 'contracts'

import { AccessDeniedError } from './access.js'
import { goodsJson } from './goods-support.js'
import { LocalMixedPaymentAdapter, type MixedProviderEvent } from './local-mixed-payment.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 scoped support cases PostgreSQL', () => {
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
		return { c, v, purchase, order: purchase.orders[0], booking: purchase.bookings[0] }
	}
	async function goodsHandoff(f: Awaited<ReturnType<typeof paid>>) {
		const fulfillment = await repository.readGoodsFulfillment(f.v.owner.session.id, f.order.orderId)
		await repository.prepareGoodsFulfillment(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		await repository.readyGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		const ready = GoodsCustomerPickupReadSchema.parse(await repository.readGoodsFulfillment(f.c.session.id, f.order.orderId, true))
		await repository.collectGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
			proof: { method: 'code', code: ready.collectionProof!.code },
		})
	}
	const evidence = [{ category: 'customer_statement', statement: 'The purchased component needs assistance.' }]
	async function opened() {
		const f = await paid(2)
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
		const input = { kind: 'support', target: { type: 'goods_line', lineId: line.id, quantity: 1 }, reason: 'Request help for purchased goods.', evidence }
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), input)
		return { ...f, line, input, case: c }
	}
	async function support(w: string) {
		const a = await customer()
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		const grant = await repository.db.supportGrant.create({
			data: { userId: a.user.id, workspaceId: a.workspace.id, vendorWorkspaceIds: [w], expiresAt: new Date(now.getTime() + 3600000) },
		})
		return { ...a, grant }
	}
	test('owned intake snapshots original terms and exact quantity; immutable complete audit history', async () => {
		const f = await opened()
		expect(f.case.events).toHaveLength(1)
		expect(f.case.target).toEqual(f.input.target)
		const before = f.case.policySnapshot
		await repository.configureGoodsLocation(f.v.owner.session.id, randomUUID(), f.v.location.id, {
			expectedVersion: 1,
			configuration: { pickupEnabled: true, returnTemplate: 'flexible', deliveryZones: [] },
		})
		expect((await repository.readCase(f.c.session.id, f.case.id)).policySnapshot).toEqual(before)
		await expect(repository.db.supportCase.update({ where: { id: f.case.id }, data: { policySnapshot: { tampered: true } } })).rejects.toThrow()
		await expect(repository.db.supportCaseEvent.deleteMany({ where: { caseId: f.case.id } })).rejects.toThrow()
		await expect(repository.db.$executeRawUnsafe('TRUNCATE TABLE support_case_events')).rejects.toThrow()
		const events = await repository.db.outboxEvent.findMany({ where: { type: 'SupportCaseRecorded' } })
		expect(events).toHaveLength(2)
		expect(JSON.stringify(events)).not.toContain(f.input.reason)
		expect(JSON.stringify(events)).not.toContain(evidence[0].statement)
		await expect(repository.db.supportCase.update({ where: { id: f.case.id }, data: { version: 2 } })).rejects.toThrow()
		expect(await repository.db.auditLog.count({ where: { action: 'case.intake' } })).toBeGreaterThanOrEqual(2)
	})
	test('cross Customer, Vendor, workspace and unknown component are denied', async () => {
		const f = await opened(),
			stranger = await customer(),
			v = await vendor()
		await expect(repository.readCase(stranger.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await expect(repository.caseIntake(stranger.session.id, randomUUID(), f.input)).rejects.toThrow(AccessDeniedError)
		await expect(repository.caseIntake(stranger.session.id, randomUUID(), { ...f.input, target: { ...f.input.target, quantity: 999 } })).rejects.toThrow(
			AccessDeniedError,
		)
		await expect(repository.readCase(v.owner.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await expect(repository.caseIntake(f.c.session.id, randomUUID(), { ...f.input, target: { ...f.input.target, lineId: randomUUID() } })).rejects.toThrow(
			AccessDeniedError,
		)
		await repository.db.session.update({ where: { id: f.c.session.id }, data: { workspaceId: stranger.workspace.id } })
		await expect(repository.readCase(f.c.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
	})
	test('missing evidence, excess quantity, forged attachments and unmatched ReturnCase are rejected', async () => {
		const f = await opened()
		for (const input of [
			{ ...f.input, evidence: [] },
			{ ...f.input, evidence: [{ ...evidence[0], mediaId: randomUUID() }] },
			{ ...f.input, target: { ...f.input.target, quantity: 3 } },
			{ ...f.input, kind: 'return' },
			{ ...f.input, kind: 'dispute', returnId: randomUUID() },
		])
			await expect(repository.caseIntake(f.c.session.id, randomUUID(), input)).rejects.toThrow()
	})
	test('participants communicate; Support alone triages with fresh MFA; replay returns current history', async () => {
		const f = await opened(),
			a = await support(f.v.owner.workspace.id),
			key = randomUUID()
		const message = { action: 'message', expectedVersion: 1, statement: 'Additional private customer statement.', evidence: [] }
		await repository.caseCommand(f.c.session.id, key, f.case.id, message)
		await repository.caseCommand(f.v.owner.session.id, randomUUID(), f.case.id, {
			...message,
			expectedVersion: 2,
			statement: 'Private scoped Vendor response.',
		})
		const triage = { action: 'triage', expectedVersion: 3, state: 'in_review', reason: 'Review the submitted evidence.' }
		await expect(repository.caseCommand(f.c.session.id, randomUUID(), f.case.id, triage)).rejects.toThrow(AccessDeniedError)
		const result = await repository.caseCommand(a.session.id, randomUUID(), f.case.id, triage)
		expect(result.version).toBe(4)
		expect(result.events.map((e) => e.actorRole)).toEqual(['customer', 'customer', 'vendor', 'support'])
		const replay = await repository.caseCommand(f.c.session.id, key, f.case.id, message)
		expect(replay.replayed).toBe(true)
		expect(replay.version).toBe(4)
		await repository.caseCommand(a.session.id, randomUUID(), f.case.id, { ...triage, expectedVersion: 4, state: 'closed' })
		expect((await repository.caseCommand(f.c.session.id, key, f.case.id, message)).state).toBe('closed')
		await expect(repository.caseCommand(f.c.session.id, randomUUID(), f.case.id, message)).rejects.toThrow()
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: null, recentAuthAt: null } })
		await expect(repository.caseCommand(a.session.id, randomUUID(), f.case.id, { ...triage, expectedVersion: 4 })).rejects.toThrow()
	})
	test('revoked, expired, unscoped and newly affiliated Support grants are denied', async () => {
		const f = await opened(),
			a = await support(f.v.owner.workspace.id)
		await repository.db.supportGrant.update({ where: { id: a.grant.id }, data: { vendorWorkspaceIds: [randomUUID()] } })
		await expect(repository.readCase(a.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.supportGrant.update({ where: { id: a.grant.id }, data: { vendorWorkspaceIds: [f.v.owner.workspace.id], expiresAt: now } })
		await expect(repository.readCase(a.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.supportGrant.update({ where: { id: a.grant.id }, data: { expiresAt: new Date(now.getTime() + 3600000), revokedAt: now } })
		await expect(repository.readCase(a.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.supportGrant.update({ where: { id: a.grant.id }, data: { revokedAt: null } })
		await repository.db.vendorMembership.create({ data: { vendorId: f.v.vendor.id, userId: a.user.id, role: 'vendor_staff', locationIds: [] } })
		await expect(repository.readCase(a.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
	})
	test('Booking intake preserves original purchased policy; Support cannot resolve dispute economics', async () => {
		const f = await paid(),
			a = await support(f.v.owner.workspace.id)
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'dispute',
			target: { type: 'booking', bookingId: f.booking.bookingId },
			reason: 'Dispute the purchased appointment.',
			evidence,
		})
		expect(c.policySnapshot).toEqual(f.booking.snapshot.policy)
		await expect(
			repository.caseCommand(a.session.id, randomUUID(), c.id, {
				action: 'triage',
				expectedVersion: 1,
				state: 'closed',
				reason: 'Close without financial authority.',
			}),
		).rejects.toThrow()
		await expect(repository.caseCommand(a.session.id, randomUUID(), c.id, { action: 'refund', expectedVersion: 1, amount: 1 })).rejects.toThrow()
	})
	test('Return intake binds existing exact ReturnCase and preserves refund and stock state', async () => {
		const f = await opened()
		await goodsHandoff(f)
		const returned = await repository.submitGoodsReturn(f.c.session.id, randomUUID(), f.order.orderId, {
			lineId: f.line.id,
			quantity: 1,
			reason: 'material_misdescription',
			unused: false,
			evidence: 'The goods do not match the purchased description.',
		})
		const refunds = await repository.db.goodsRefundOperation.count(),
			movements = await repository.db.inventoryMovement.count(),
			postings = await repository.db.ledgerPosting.count()
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), { ...f.input, kind: 'return', returnId: returned.returnId })
		expect(await repository.db.goodsRefundOperation.count()).toBe(refunds)
		expect(await repository.db.inventoryMovement.count()).toBe(movements)
		expect(await repository.db.ledgerPosting.count()).toBe(postings)
		expect(c.kind).toBe('return')
		expect((await repository.db.goodsReturnCase.findUniqueOrThrow({ where: { id: returned.returnId } })).state).toBe('submitted')
		await expect(
			repository.caseIntake(f.c.session.id, randomUUID(), {
				...f.input,
				kind: 'return',
				returnId: returned.returnId,
				target: { ...f.input.target, quantity: 2 },
			}),
		).rejects.toThrow(AccessDeniedError)
	})
	test('concurrent same-version messages append exactly once; case lists preserve scope', async () => {
		const f = await opened(),
			stranger = await customer(),
			a = await support(f.v.owner.workspace.id)
		const command = { action: 'message', expectedVersion: 1, statement: 'One concurrent private statement.', evidence: [] }
		const results = await Promise.allSettled([
			repository.caseCommand(f.c.session.id, randomUUID(), f.case.id, command),
			other.caseCommand(f.c.session.id, randomUUID(), f.case.id, command),
		])
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		expect((await repository.readCase(f.c.session.id, f.case.id)).events).toHaveLength(2)
		expect((await repository.listCases(stranger.session.id)).cases).toHaveLength(0)
		expect((await repository.listCases(f.c.session.id)).cases.map((c) => c.id)).toContain(f.case.id)
		expect((await repository.listCases(f.v.owner.session.id)).cases.map((c) => c.id)).toContain(f.case.id)
		expect((await repository.listCases(a.session.id)).cases.map((c) => c.id)).toContain(f.case.id)
	})
	test('database rejects forged original policy, customer and component scope', async () => {
		const f = await opened(),
			original = await repository.db.supportCase.findUniqueOrThrow({ where: { id: f.case.id } }),
			data = { ...original, target: goodsJson(original.target), policySnapshot: goodsJson(original.policySnapshot) }
		await expect(
			repository.db.supportCase.create({
				data: {
					...data,
					id: randomUUID(),
					policySnapshot: { forged: true },
				},
			}),
		).rejects.toThrow()
		const stranger = await customer()
		await expect(
			repository.db.supportCase.create({
				data: {
					...data,
					id: randomUUID(),
					customerId: stranger.user.id,
				},
			}),
		).rejects.toThrow()
		await expect(
			repository.db.supportCase.create({
				data: {
					...data,
					id: randomUUID(),
					target: { type: 'goods_line', lineId: randomUUID(), quantity: 1 },
				},
			}),
		).rejects.toThrow()
	})
	test('history failure rolls back case version, audit and outbox atomically', async () => {
		const f = await opened()
		const audit = await repository.db.auditLog.count({ where: { action: 'case.message' } }),
			outbox = await repository.db.outboxEvent.count({ where: { type: 'SupportCaseRecorded' } })
		await repository.db.$executeRawUnsafe(
			`CREATE FUNCTION reject_case_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='message' THEN RAISE EXCEPTION 'fixture history failure'; END IF; RETURN NEW; END; $$`,
		)
		await repository.db.$executeRawUnsafe(
			`CREATE TRIGGER reject_case_message BEFORE INSERT ON support_case_events FOR EACH ROW EXECUTE FUNCTION reject_case_message()`,
		)
		try {
			await expect(
				repository.caseCommand(f.c.session.id, randomUUID(), f.case.id, {
					action: 'message',
					expectedVersion: 1,
					statement: 'Private statement that must roll back.',
					evidence: [],
				}),
			).rejects.toThrow()
			expect((await repository.readCase(f.c.session.id, f.case.id)).version).toBe(1)
			expect(await repository.db.auditLog.count({ where: { action: 'case.message' } })).toBe(audit)
			expect(await repository.db.outboxEvent.count({ where: { type: 'SupportCaseRecorded' } })).toBe(outbox)
		} finally {
			await repository.db.$executeRawUnsafe('DROP TRIGGER reject_case_message ON support_case_events')
			await repository.db.$executeRawUnsafe('DROP FUNCTION reject_case_message()')
		}
	})
	test('revoked Vendor membership and Location scope deny historical reads and communication', async () => {
		const f = await opened()
		await repository.db.vendorMembership.update({ where: { id: f.v.membership.id }, data: { locationIds: [] } })
		await expect(repository.readCase(f.v.owner.session.id, f.case.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.vendorMembership.update({ where: { id: f.v.membership.id }, data: { locationIds: [f.v.location.id], revokedAt: now } })
		await expect(
			repository.caseCommand(f.v.owner.session.id, randomUUID(), f.case.id, {
				action: 'message',
				expectedVersion: 1,
				statement: 'Revoked Vendor response must fail.',
				evidence: [],
			}),
		).rejects.toThrow(AccessDeniedError)
	})
})

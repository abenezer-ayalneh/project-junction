/* eslint-disable @typescript-eslint/no-non-null-assertion -- integration requires a loopback DATABASE_URL */
import { randomBytes, randomUUID } from 'node:crypto'

import { GoodsCustomerPickupReadSchema, type MixedCartSelection } from 'contracts'

import { AccessDeniedError } from './access.js'
import { LocalMixedPaymentAdapter, type MixedProviderEvent } from './local-mixed-payment.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 restricted suspension and appeal PostgreSQL', () => {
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
	const evidence = [{ category: 'policy', statement: 'Controlled evidence for scoped prospective enforcement.' }]
	const enforce = (expectedVersion = 0, risk = 'standard', state = 'restricted') => ({
		action: 'enforce',
		expectedVersion,
		risk,
		state,
		reason: 'Recorded proportionate enforcement reason.',
		evidence,
	})
	async function operator(v: Awaited<ReturnType<typeof vendor>>) {
		const c = await customer()
		const grant = await repository.db.trustGrant.create({
			data: { userId: c.user.id, workspaceId: c.workspace.id, vendorWorkspaceIds: [v.owner.workspace.id], expiresAt: new Date(now.getTime() + 3600000) },
		})
		await repository.db.session.update({ where: { id: c.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		return { ...c, grant }
	}
	async function restricted(high = false) {
		const v = await vendor(),
			maker = await operator(v),
			checker = await operator(v)
		let r = await repository.trustCommand(maker.session.id, randomUUID(), v.vendor.id, enforce(0, high ? 'high' : 'standard'))
		if (high)
			r = await repository.trustCommand(checker.session.id, randomUUID(), v.vendor.id, {
				action: 'check',
				expectedVersion: r.version,
				proposalId: r.events[0].id,
				decision: 'approve',
				reason: 'Independent evidence and policy approval.',
			})
		return { v, maker, checker, r }
	}
	test('standard restriction removes public discovery; current scoped Owner access and immutable evidence remain', async () => {
		const f = await restricted()
		expect((await repository.browsePublicVendors({ limit: 100 })).items.some((v) => v.id === f.v.vendor.id)).toBe(false)
		expect(await repository.accessContext(f.v.owner.session.id)).toMatchObject({ activeVendorId: f.v.vendor.id })
		expect((await repository.listOwnerMemberships(f.v.owner.session.id)).items.some((m) => m.vendorId === f.v.vendor.id)).toBe(true)
		expect(await repository.readTrust(f.v.owner.session.id, f.v.vendor.id)).toMatchObject({ state: 'restricted', version: 1 })
		await expect(
			repository.createListing(f.v.owner.session.id, randomUUID(), {
				kind: 'product',
				category: 'goods',
				title: 'Blocked new listing',
				description: 'Blocked new commitment.',
				priceCents: 100,
			}),
		).rejects.toThrow(AccessDeniedError)
		await expect(repository.db.trustEvent.update({ where: { id: f.r.events[0].id }, data: { payload: {} } })).rejects.toThrow()
		await expect(repository.db.trustRecord.delete({ where: { vendorId: f.v.vendor.id } })).rejects.toThrow()
		expect(await repository.db.outboxEvent.count({ where: { type: 'TrustDecisionRecorded', workspaceId: f.v.owner.workspace.id } })).toBe(1)
	})
	test('high-risk enforcement is prospective only after distinct checked approval', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v)
		const proposed = await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'high', 'suspended'))
		expect(proposed.state).toBeNull()
		expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: v.vendor.id } })).applicationState).toBe('approved')
		const command = {
			action: 'check',
			expectedVersion: 1,
			proposalId: proposed.events[0].id,
			decision: 'approve',
			reason: 'Independent high-risk evidence approval.',
		}
		await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, command)).rejects.toThrow(AccessDeniedError)
		expect(await repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, command)).toMatchObject({ state: 'suspended', version: 2 })
		await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(2, 'standard', 'warning'))).rejects.toThrow()
	})
	test('dedicated Trust authority excludes Support, Finance, reviewer and Vendor self enforcement', async () => {
		const v = await vendor(),
			s = await customer()
		await repository.db.supportGrant.create({
			data: { userId: s.user.id, workspaceId: s.workspace.id, vendorWorkspaceIds: [v.owner.workspace.id], expiresAt: new Date(now.getTime() + 3600000) },
		})
		await repository.db.platformFinanceGrant.create({
			data: {
				userId: s.user.id,
				workspaceId: s.workspace.id,
				expiresAt: new Date(now.getTime() + 3600000),
				grantedBy: 'test',
				reason: 'Test role separation',
			},
		})
		await repository.db.platformReviewerGrant.create({ data: { userId: s.user.id, grantedBy: 'test' } })
		await expect(repository.trustCommand(s.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
		await expect(repository.readTrust(s.session.id, v.vendor.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.trustGrant.create({
			data: {
				userId: v.owner.user.id,
				workspaceId: v.owner.workspace.id,
				vendorWorkspaceIds: [v.owner.workspace.id],
				expiresAt: new Date(now.getTime() + 3600000),
			},
		})
		await expect(repository.trustCommand(v.owner.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
		await expect(
			repository.reviewVendorApplication(s.session.id, randomUUID(), v.vendor.id, { decision: 'restrict', note: 'Legacy bypass denied' }),
		).rejects.toThrow(AccessDeniedError)
	})
	test('fresh MFA is required even locally; cross-workspace, expired and revoked Trust grants deny', async () => {
		const v = await vendor(),
			a = await operator(v),
			foreign = await vendor()
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: null } })
		await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: now } })
		await expect(repository.trustCommand(a.session.id, randomUUID(), foreign.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { expiresAt: now } })
		await expect(repository.readTrust(a.session.id, v.vendor.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { expiresAt: new Date(now.getTime() + 3600000), revokedAt: now } })
		await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
	})
	test('approval rechecks maker grant and fixed expiry without changing effective enforcement', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v)
		const r = await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'high'))
		const check = {
			action: 'check',
			expectedVersion: 1,
			proposalId: r.events[0].id,
			decision: 'approve',
			reason: 'Independent evidence checked carefully.',
		}
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { revokedAt: now } })
		await expect(repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, check)).rejects.toThrow(AccessDeniedError)
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { revokedAt: null } })
		now = new Date(now.getTime() + 15 * 60000)
		await repository.db.session.update({ where: { id: b.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		await expect(repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, check)).rejects.toThrow('expired')
		expect((await repository.readTrust(v.owner.session.id, v.vendor.id)).state).toBeNull()
	})
	test('Owner appeals while restricted; independent maker/checker reinstatement preserves prior publication', async () => {
		const f = await restricted(true),
			a = await operator(f.v),
			b = await operator(f.v)
		const appealed = await repository.trustCommand(f.v.owner.session.id, randomUUID(), f.v.vendor.id, {
			action: 'appeal',
			expectedVersion: 2,
			reason: 'Affected Owner supplies appeal evidence.',
			evidence,
		})
		expect(appealed).toMatchObject({ state: 'restricted', appealState: 'open', version: 3 })
		const resolve = {
			action: 'resolve_appeal',
			expectedVersion: 3,
			outcome: 'reinstated',
			reason: 'Independent appeal evidence supports restoration.',
			evidence,
		}
		await expect(repository.trustCommand(f.maker.session.id, randomUUID(), f.v.vendor.id, resolve)).rejects.toThrow(AccessDeniedError)
		await expect(repository.trustCommand(f.checker.session.id, randomUUID(), f.v.vendor.id, resolve)).rejects.toThrow(AccessDeniedError)
		const proposal = await repository.trustCommand(a.session.id, randomUUID(), f.v.vendor.id, resolve)
		const check = {
			action: 'check',
			expectedVersion: 4,
			proposalId: proposal.events[3].id,
			decision: 'approve',
			reason: 'Distinct independent appeal approval.',
		}
		await expect(repository.trustCommand(f.maker.session.id, randomUUID(), f.v.vendor.id, check)).rejects.toThrow(AccessDeniedError)
		const r = await repository.trustCommand(b.session.id, randomUUID(), f.v.vendor.id, check)
		expect(r).toMatchObject({ state: 'reinstated', appealState: 'closed', version: 5 })
		expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: f.v.vendor.id } })).publishedAt).toEqual(f.v.vendor.publishedAt)
		expect((await repository.browsePublicVendors({ limit: 100 })).items.some((v) => v.id === f.v.vendor.id)).toBe(true)
	})
	test.each(['upheld', 'modified'])('checked %s appeal preserves scoped prospective outcome and original evidence', async (outcome) => {
		const f = await restricted(),
			a = await operator(f.v),
			b = await operator(f.v)
		await repository.trustCommand(f.v.owner.session.id, randomUUID(), f.v.vendor.id, {
			action: 'appeal',
			expectedVersion: 1,
			reason: 'Affected Owner supplies detailed evidence.',
			evidence,
		})
		const p = await repository.trustCommand(a.session.id, randomUUID(), f.v.vendor.id, {
			action: 'resolve_appeal',
			expectedVersion: 2,
			outcome,
			...(outcome === 'modified' ? { state: 'warning' } : {}),
			reason: 'Independent complete appeal assessment.',
			evidence,
		})
		const r = await repository.trustCommand(b.session.id, randomUUID(), f.v.vendor.id, {
			action: 'check',
			expectedVersion: 3,
			proposalId: p.events[2].id,
			decision: 'approve',
			reason: 'Distinct independent final appeal assessment.',
		})
		expect(r.state).toBe(outcome === 'modified' ? 'warning' : 'restricted')
		expect(r.appealState).toBe('closed')
		expect(r.events[0].payload).toMatchObject(enforce())
	})
	test('appeal exact deadline, duplicate intake and non-owner scope are enforced', async () => {
		const f = await restricted(),
			stranger = await customer()
		const appeal = { action: 'appeal', expectedVersion: 1, reason: 'Affected Owner submits appeal evidence.', evidence }
		await expect(repository.trustCommand(stranger.session.id, randomUUID(), f.v.vendor.id, appeal)).rejects.toThrow(AccessDeniedError)
		now = new Date(f.r.appealDeadline!)
		await expect(repository.trustCommand(f.v.owner.session.id, randomUUID(), f.v.vendor.id, appeal)).rejects.toThrow('window')
		now = new Date(now.getTime() - 1)
		await repository.trustCommand(f.v.owner.session.id, randomUUID(), f.v.vendor.id, appeal)
		await expect(repository.trustCommand(f.v.owner.session.id, randomUUID(), f.v.vendor.id, { ...appeal, expectedVersion: 2 })).rejects.toThrow()
	})
	test('replay returns current history after current grant validation; stale command cannot mutate', async () => {
		const v = await vendor(),
			a = await operator(v),
			key = randomUUID()
		await repository.trustCommand(a.session.id, key, v.vendor.id, enforce())
		await repository.trustCommand(v.owner.session.id, randomUUID(), v.vendor.id, {
			action: 'appeal',
			expectedVersion: 1,
			reason: 'Affected Owner submits appeal evidence.',
			evidence,
		})
		expect(await repository.trustCommand(a.session.id, key, v.vendor.id, enforce())).toMatchObject({ version: 2, replayed: true, appealState: 'open' })
		await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow('changed')
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { revokedAt: now } })
		await expect(repository.trustCommand(a.session.id, key, v.vendor.id, enforce())).rejects.toThrow(AccessDeniedError)
	})
	test('restriction preserves paid Orders, Booking allocations, receipt, ledger and scoped cooperation', async () => {
		const f = await paid(),
			a = await operator(f.v)
		const original = await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)
		const ledger = await repository.db.ledgerTransaction.count(),
			allocations = await repository.db.staffAllocation.findMany({ where: { booking: { id: f.booking.bookingId } } })
		await repository.trustCommand(a.session.id, randomUUID(), f.v.vendor.id, enforce())
		expect(await repository.readMixedPurchase(f.c.session.id, f.purchase.purchaseId)).toEqual(original)
		expect(await repository.db.ledgerTransaction.count()).toBe(ledger)
		expect(await repository.db.staffAllocation.findMany({ where: { booking: { id: f.booking.bookingId } } })).toEqual(allocations)
		expect(await repository.readBookingAttendance(f.v.owner.session.id, f.booking.bookingId, true)).toBeDefined()
		const fulfillment = await repository.readGoodsFulfillment(f.v.owner.session.id, f.order.orderId)
		await repository.prepareGoodsFulfillment(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		await repository.readyGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		const ready = GoodsCustomerPickupReadSchema.parse(await repository.readGoodsFulfillment(f.c.session.id, f.order.orderId, true))
		await repository.collectGoodsPickup(f.v.owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
			proof: { method: 'code', code: ready.collectionProof!.code },
		})
		const c = await repository.caseIntake(f.c.session.id, randomUUID(), {
			kind: 'support',
			target: { type: 'goods_line', lineId: f.order.lines[0].lineId, quantity: 1 },
			reason: 'Scoped help under restricted Vendor.',
			evidence,
		})
		expect(
			await repository.caseCommand(f.v.owner.session.id, randomUUID(), c.id, {
				action: 'message',
				expectedVersion: 1,
				statement: 'Restricted Vendor fulfills existing obligation.',
				evidence: [],
			}),
		).toMatchObject({ version: 2 })
	})
	test('live restriction wins against a stale mixed quote and blocks new reservations', async () => {
		const v = await vendor(),
			c = await customer(),
			a = await operator(v),
			q = await prepared(c, v.selection)
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())
		await expect(hold(c.session.id, q.quoteId)).rejects.toThrow()
		expect(await repository.db.mixedCheckoutHold.count({ where: { customerId: c.user.id } })).toBe(0)
	})
	test('restriction and hold creation serialize across independent connections; release survives either ordering', async () => {
		const v = await vendor(),
			c = await customer(),
			a = await operator(v),
			q = await prepared(c, v.selection)
		const [restriction, reservation] = await Promise.allSettled([
			other.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce()),
			hold(c.session.id, q.quoteId),
		])
		expect(restriction.status).toBe('fulfilled')
		if (reservation.status === 'fulfilled') {
			await expect(repository.startMixedPayment(c.session.id, randomUUID(), { holdId: reservation.value.holdId })).rejects.toThrow()
			await repository.releaseMixedHold(c.session.id, randomUUID(), reservation.value.holdId)
		}
		expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: v.vendor.id } })).applicationState).toBe('restricted')
	})
	test('verified mixed success after restriction compensates once and never creates a Purchase', async () => {
		const v = await vendor(),
			c = await customer(),
			a = await operator(v),
			q = await prepared(c, v.selection),
			h = await hold(c.session.id, q.quoteId)
		const p = await repository.startMixedPayment(c.session.id, randomUUID(), { holdId: h.holdId })
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())
		const receipt = await event(p.paymentId)
		await receive(receipt)
		const result = await repository.readMixedPayment(c.session.id, p.paymentId)
		expect(result.purchaseId).toBeNull()
		expect(['refund_pending', 'refunded']).toContain(result.state)
		await receive(receipt, other)
		await repository.reconcileMixedPayments()
		expect(await repository.db.mixedPaymentRefund.count({ where: { paymentId: p.paymentId } })).toBe(1)
		expect(await repository.db.mixedPurchase.count({ where: { paymentId: p.paymentId } })).toBe(0)
	})
	test('warning preserves approved publication; a rejected checked proposal leaves it intact', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v)
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'standard', 'warning'))
		const p = await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(1, 'high', 'suspended'))
		const r = await repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, {
			action: 'check',
			expectedVersion: 2,
			proposalId: p.events[1].id,
			decision: 'reject',
			reason: 'Evidence does not justify this escalation.',
		})
		expect(r.state).toBe('warning')
		expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: v.vendor.id } })).applicationState).toBe('approved')
	})
	test('audit or outbox failure rolls back effective restriction and complete history', async () => {
		const v = await vendor(),
			a = await operator(v)
		await repository.db.$executeRawUnsafe(
			"CREATE FUNCTION reject_trust_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='TrustDecisionRecorded' THEN RAISE EXCEPTION 'Controlled event failure'; END IF; RETURN NEW; END; $$",
		)
		await repository.db.$executeRawUnsafe(
			'CREATE TRIGGER reject_trust_event BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION reject_trust_event()',
		)
		try {
			await expect(repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())).rejects.toThrow()
			expect(await repository.db.trustRecord.findUnique({ where: { vendorId: v.vendor.id } })).toBeNull()
			expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: v.vendor.id } })).applicationState).toBe('approved')
			expect(await repository.db.auditLog.count({ where: { action: 'trust.enforcement', workspaceId: v.owner.workspace.id } })).toBe(0)
		} finally {
			await repository.db.$executeRawUnsafe('DROP TRIGGER reject_trust_event ON outbox_events')
			await repository.db.$executeRawUnsafe('DROP FUNCTION reject_trust_event()')
		}
	})
	test('standalone goods success after restriction refunds once without creating an Order', async () => {
		const v = await vendor(),
			c = await customer(),
			a = await operator(v)
		const q = await repository.createGoodsQuote(c.session.id, randomUUID(), {
			groups: v.selection.goodsGroups.map((g) => ({ ...g, lines: g.lines.map((l) => ({ listingId: l.listingId, quantity: l.quantity })) })),
		})
		const h = await repository.createGoodsHold(c.session.id, randomUUID(), { quoteId: q.quoteId })
		const p = await repository.startGoodsPayment(c.session.id, randomUUID(), { holdId: h.holdId })
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())
		await repository.recordLocalGoodsPaymentResult(c.session.id, randomUUID(), p.paymentId, { outcome: 'succeeded' })
		await repository.reconcileGoodsPayments()
		await other.reconcileGoodsPayments()
		expect(await repository.db.goodsPurchase.count({ where: { paymentId: p.paymentId } })).toBe(0)
		expect(await repository.db.goodsRefundOperation.count({ where: { paymentId: p.paymentId } })).toBe(1)
		await repository.reconcileGoodsRefunds()
		await other.reconcileGoodsRefunds()
		expect((await repository.readGoodsPayment(c.session.id, p.paymentId)).state).toBe('refunded')
	})
	test('standalone Booking success after restriction releases private Staff and refunds once', async () => {
		const v = await vendor(),
			c = await customer(),
			a = await operator(v)
		const command = v.selection.bookings[0].selection
		const h = await repository.createBookingHold(c.session.id, randomUUID(), command)
		const p = await repository.startBookingPayment(c.session.id, randomUUID(), {
			holdId: h.holdId,
			attendee: { name: 'Local attendee' },
		})
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce())
		await repository.recordLocalBookingPaymentResult(c.session.id, randomUUID(), p.paymentId, { outcome: 'succeeded' })
		await repository.reconcileBookingPayments()
		await other.reconcileBookingPayments()
		expect(await repository.db.booking.count({ where: { paymentId: p.paymentId } })).toBe(0)
		expect(await repository.db.bookingRefund.count({ where: { paymentId: p.paymentId } })).toBe(1)
		expect(await repository.db.staffAllocation.count({ where: { holdId: h.holdId, state: 'held' } })).toBe(0)
		await expect(repository.createBookingHold(c.session.id, randomUUID(), command)).rejects.toThrow()
	})
	test('simultaneous checked enforcement has one accepted version and one complete history', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v),
			checker = await operator(v)
		const p = await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'high'))
		const command = {
			action: 'check',
			expectedVersion: 1,
			proposalId: p.events[0].id,
			decision: 'approve',
			reason: 'Independent concurrent evidence review.',
		}
		const results = await Promise.allSettled([
			repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, command),
			other.trustCommand(checker.session.id, randomUUID(), v.vendor.id, command),
		])
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		expect((await repository.readTrust(v.owner.session.id, v.vendor.id)).events).toHaveLength(2)
	})
	test('orphaned or forged projection changes fail the database complete-history guard', async () => {
		const f = await restricted()
		await expect(
			repository.db.trustRecord.update({ where: { vendorId: f.v.vendor.id }, data: { state: 'reinstated', version: { increment: 1 } } }),
		).rejects.toThrow()
		await expect(
			repository.db.$transaction(async (tx) => {
				await tx.trustRecord.update({ where: { vendorId: f.v.vendor.id }, data: { state: 'reinstated', version: { increment: 1 } } })
				await tx.trustEvent.create({
					data: {
						vendorId: f.v.vendor.id,
						version: 2,
						action: 'proposal',
						actorId: f.maker.user.id,
						actorRole: 'trust',
						occurredAt: now,
						payload: { command: enforce(1, 'high'), makerGrantId: f.maker.grant.id, expiresAt: new Date(now.getTime() + 15 * 60000).toISOString() },
					},
				})
			}),
		).rejects.toThrow()
		expect((await repository.readTrust(f.v.owner.session.id, f.v.vendor.id)).state).toBe('restricted')
	})
	test('revoked original maker session denies checked enforcement without leaking session or grant identity', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v)
		const p = await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'high'))
		expect(p.events[0].payload).not.toHaveProperty('makerSessionId')
		expect(p.events[0].payload).not.toHaveProperty('makerGrantId')
		await repository.db.session.update({ where: { id: a.session.id }, data: { revokedAt: now } })
		await expect(
			repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, {
				action: 'check',
				expectedVersion: 1,
				proposalId: p.events[0].id,
				decision: 'approve',
				reason: 'Independent approval must recheck live maker.',
			}),
		).rejects.toThrow(AccessDeniedError)
		expect((await repository.readTrust(v.owner.session.id, v.vendor.id)).state).toBeNull()
	})
	test('standard restriction queues explicit distinct post-action review without lifting its scope', async () => {
		const f = await restricted(),
			reviewer = await operator(f.v)
		expect(f.r.postActionReviewRequired).toBe(true)
		const command = { action: 'post_review', expectedVersion: 1, reason: 'Independent review checks proportionate policy and evidence.', evidence }
		await expect(repository.trustCommand(f.maker.session.id, randomUUID(), f.v.vendor.id, command)).rejects.toThrow(AccessDeniedError)
		const reviewed = await repository.trustCommand(reviewer.session.id, randomUUID(), f.v.vendor.id, command)
		expect(reviewed).toMatchObject({ state: 'restricted', version: 2, postActionReviewRequired: false })
		await expect(repository.trustCommand(reviewer.session.id, randomUUID(), f.v.vendor.id, { ...command, expectedVersion: 2 })).rejects.toThrow(
			'No pending',
		)
	})
	test('a fresh restriction snapshots voluntary unpublication after a warning; checked appeal cannot republish it', async () => {
		const v = await vendor(),
			a = await operator(v),
			b = await operator(v),
			c = await operator(v)
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(0, 'standard', 'warning'))
		await repository.db.vendor.update({ where: { id: v.vendor.id }, data: { publishedAt: null } })
		await repository.trustCommand(a.session.id, randomUUID(), v.vendor.id, enforce(1))
		await repository.trustCommand(v.owner.session.id, randomUUID(), v.vendor.id, {
			action: 'appeal',
			expectedVersion: 2,
			reason: 'Owner appeals while retaining voluntary unpublication.',
			evidence,
		})
		const p = await repository.trustCommand(b.session.id, randomUUID(), v.vendor.id, {
			action: 'resolve_appeal',
			expectedVersion: 3,
			outcome: 'reinstated',
			reason: 'Independent appeal supports account restoration only.',
			evidence,
		})
		await repository.trustCommand(c.session.id, randomUUID(), v.vendor.id, {
			action: 'check',
			expectedVersion: 4,
			proposalId: p.events[3].id,
			decision: 'approve',
			reason: 'Distinct independent restoration approval.',
		})
		expect((await repository.db.vendor.findUniqueOrThrow({ where: { id: v.vendor.id } })).publishedAt).toBeNull()
		expect((await repository.readTrust(v.owner.session.id, v.vendor.id)).state).toBe('reinstated')
	})
	test('lifting a standard restriction through a warning requires a distinct checked review', async () => {
		const f = await restricted(),
			checker = await operator(f.v)
		const p = await repository.trustCommand(f.maker.session.id, randomUUID(), f.v.vendor.id, enforce(1, 'standard', 'warning'))
		expect(p).toMatchObject({ state: 'restricted', postActionReviewRequired: true, version: 2 })
		const check = {
			action: 'check',
			expectedVersion: 2,
			proposalId: p.events[1].id,
			decision: 'approve',
			reason: 'Distinct review accepts prospective reduction.',
		}
		await expect(repository.trustCommand(f.maker.session.id, randomUUID(), f.v.vendor.id, check)).rejects.toThrow(AccessDeniedError)
		expect(await repository.trustCommand(checker.session.id, randomUUID(), f.v.vendor.id, check)).toMatchObject({
			state: 'warning',
			postActionReviewRequired: false,
			version: 3,
		})
	})
})

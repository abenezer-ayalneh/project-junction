/* eslint-disable @typescript-eslint/no-non-null-assertion -- isolated local fixture */
import { randomBytes, randomUUID } from 'node:crypto'

import { DomainEventSchema } from 'contracts'

import { AccessDeniedError } from './access.js'
import { goodsJson } from './goods-support.js'
import { LocalMixedPaymentAdapter } from './local-mixed-payment.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 personalization analytics PostgreSQL', () => {
	let r: PostgresFoundation
	beforeEach(() => {
		r = new PostgresFoundation(process.env['DATABASE_URL']!)
	})
	afterEach(async () => {
		await r.close()
	})
	async function customer(workspaceId?: string, userId?: string) {
		const w = workspaceId ? await r.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }) : await r.db.workspace.create({ data: { kind: 'real' } })
		const u = userId
			? await r.db.user.findUniqueOrThrow({ where: { id: userId } })
			: await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid` } })
		const s = await r.db.session.create({ data: { workspaceId: w.id, userId: u.id, expiresAt: new Date(Date.now() + 3600000) } })
		return { w, u, s }
	}
	async function fixture() {
		const owner = await customer(),
			v = await r.db.vendor.create({
				data: {
					workspaceId: owner.w.id,
					applicationState: 'approved',
					publishedAt: new Date(),
					publicSlug: randomUUID(),
					displayName: 'Analytics Vendor',
				},
			})
		const l = await r.db.location.create({ data: { vendorId: v.id, label: 'Shop', city: 'Test city' } })
		await r.db.vendorMembership.create({ data: { userId: owner.u.id, vendorId: v.id, role: 'vendor_owner', locationIds: [l.id] } })
		await r.db.session.update({ where: { id: owner.s.id }, data: { activeVendorId: v.id, activeRole: 'vendor_owner' } })
		const p = await r.db.listing.create({
			data: {
				vendorId: v.id,
				kind: 'product',
				category: 'goods',
				title: 'Analytics offering',
				description: 'An offering',
				priceCents: 1000,
				state: 'published',
				publishedAt: new Date(),
			},
		})
		const c = await customer(owner.w.id)
		return { owner, v, l, p, c }
	}
	async function drain() {
		for (let i = 0; i < 20; i++) if ((await r.projectAnalytics()).projected < 100) return
		throw new Error('Unexpected projection volume')
	}
	const general = 'Recently published in public discovery.'
	test('default and withdrawal use public rules while preserving explicit saves/follows', async () => {
		const f = await fixture()
		await r.saveListing(f.c.s.id, f.p.id, true)
		await r.followVendor(f.c.s.id, f.v.id, true)
		expect((await r.recommendPublicListings(f.c.s.id)).items.find((x) => x.id === f.p.id)?.reason).toBe(general)
		expect((await r.recommendPublicListings(undefined)).items.every((x) => x.reason === general)).toBe(true)
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true })
		expect((await r.recommendPublicListings(f.c.s.id)).items.find((x) => x.id === f.p.id)?.reason).toBe('From a Vendor you follow.')
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: false })
		expect((await r.recommendPublicListings(f.c.s.id)).items.every((x) => x.reason === general)).toBe(true)
		const state = await r.readCustomerDiscoveryState(f.c.s.id)
		expect(state.savedListingIds).toContain(f.p.id)
		expect(state.followedVendorIds).toContain(f.v.id)
		expect(
			(await r.db.auditLog.findMany({ where: { actorId: f.c.u.id, action: 'discovery.preference' } })).map(
				(x) => (x.metadata as { personalizationOptIn: boolean }).personalizationOptIn,
			),
		).toEqual([true, false])
	})
	test('one User keeps independent workspace consent and scoped recommendation inputs', async () => {
		const f = await fixture(),
			other = await customer(undefined, f.c.u.id)
		await r.saveListing(f.c.s.id, f.p.id, true)
		await r.followVendor(f.c.s.id, f.v.id, true)
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true })
		expect((await r.readCustomerDiscoveryState(other.s.id)).personalizationOptIn).toBe(false)
		await r.setDiscoveryPreference(other.s.id, { personalizationOptIn: true })
		expect((await r.recommendPublicListings(other.s.id)).items.every((x) => x.reason === general)).toBe(true)
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: false })
		expect((await r.readCustomerDiscoveryState(other.s.id)).personalizationOptIn).toBe(true)
		expect(await r.db.discoveryPreference.count({ where: { userId: f.c.u.id } })).toBe(2)
	})
	test('withdrawal is ordered with recommendation reads and revoked sessions cannot opt in', async () => {
		const f = await fixture()
		await r.followVendor(f.c.s.id, f.v.id, true)
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true })
		await Promise.all([r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: false }), r.recommendPublicListings(f.c.s.id)])
		expect((await r.recommendPublicListings(f.c.s.id)).items.every((x) => x.reason === general)).toBe(true)
		await r.db.session.update({ where: { id: f.c.s.id }, data: { revokedAt: new Date() } })
		await expect(r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true })).rejects.toThrow(AccessDeniedError)
		await expect(r.recommendPublicListings(f.c.s.id)).rejects.toThrow(AccessDeniedError)
	})
	test('unpublished saved/followed offerings cannot influence personalized reasons', async () => {
		const f = await fixture(),
			g = await fixture()
		await r.saveListing(f.c.s.id, f.p.id, true)
		await r.followVendor(f.c.s.id, f.v.id, true)
		await r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true })
		await r.db.vendor.update({ where: { id: f.v.id }, data: { publishedAt: null } })
		const result = await r.recommendPublicListings(f.c.s.id)
		expect(result.items.some((x) => x.id === f.p.id)).toBe(false)
		expect(result.items.find((x) => x.id === g.p.id)?.reason).toBe(general)
	})
	test('repeated save/follow commands and projections count real changes once without personal data', async () => {
		const f = await fixture()
		await Promise.all([r.saveListing(f.c.s.id, f.p.id, true), r.saveListing(f.c.s.id, f.p.id, true)])
		await r.followVendor(f.c.s.id, f.v.id, true)
		await r.followVendor(f.c.s.id, f.v.id, true)
		await drain()
		await drain()
		const summary = await r.vendorAnalytics(f.owner.s.id, f.v.id, {})
		expect(summary.metrics.map((x) => [x.kind, x.count])).toEqual([
			['listing_saved', 1],
			['vendor_followed', 1],
		])
		const rows = await r.db.analyticsEvent.findMany({ where: { vendorId: f.v.id } })
		for (const row of rows) {
			expect(Object.keys(row).sort()).toEqual(['day', 'eventId', 'factKey', 'kind', 'vendorId'])
			expect(row.day.getUTCHours()).toBe(0)
		}
		expect(JSON.stringify(summary)).not.toContain(f.c.u.id)
		await r.saveListing(f.c.s.id, f.p.id, false)
		await r.saveListing(f.c.s.id, f.p.id, true)
		await r.followVendor(f.c.s.id, f.v.id, false)
		await drain()
		expect((await r.vendorAnalytics(f.owner.s.id, f.v.id, {})).metrics.find((x) => x.kind === 'listing_saved')?.count).toBe(2)
	})
	test('duplicate audience copies count one fact and projections rebuild exactly from outbox truth', async () => {
		const f = await fixture(),
			other = await customer()
		await r.createInventoryMovement(f.owner.s.id, randomUUID(), {
			listingId: f.p.id,
			locationId: f.l.id,
			quantityDelta: 5,
			reason: 'received',
		})
		const original = await r.db.outboxEvent.findFirstOrThrow({ where: { type: 'StockMoved', workspaceId: f.owner.w.id } })
		const source = DomainEventSchema.parse(original.payload),
			id = randomUUID(),
			copy = { ...source, eventId: id, workspaceId: other.w.id }
		await r.db.outboxEvent.create({
			data: { eventId: id, workspaceId: other.w.id, type: copy.type, payload: goodsJson(copy), occurredAt: new Date(copy.occurredAt) },
		})
		await drain()
		const before = await r.vendorAnalytics(f.owner.s.id, f.v.id, {})
		expect(before.metrics.find((x) => x.kind === 'stock_moved')?.count).toBe(1)
		const movements = await r.db.inventoryMovement.count()
		await r.db.analyticsEvent.deleteMany()
		await r.db.analyticsProjection.deleteMany()
		await drain()
		expect(await r.vendorAnalytics(f.owner.s.id, f.v.id, {})).toEqual(before)
		expect(await r.db.inventoryMovement.count()).toBe(movements)
	})
	test('current Owner and Platform workspace authority prevents cross-Vendor analytics', async () => {
		const f = await fixture(),
			g = await fixture()
		await r.saveListing(f.c.s.id, f.p.id, true)
		await drain()
		await expect(r.vendorAnalytics(g.owner.s.id, f.v.id, {})).rejects.toThrow(AccessDeniedError)
		await expect(r.vendorAnalytics(f.c.s.id, f.v.id, {})).rejects.toThrow(AccessDeniedError)
		await expect(r.platformAnalytics(f.c.s.id, {})).rejects.toThrow(AccessDeniedError)
		await r.db.platformReviewerGrant.create({ data: { userId: f.c.u.id, grantedBy: 'Local analytics verifier' } })
		expect((await r.platformAnalytics(f.c.s.id, {})).metrics.find((x) => x.kind === 'listing_saved')?.count).toBe(1)
		await r.db.platformReviewerGrant.update({ where: { userId: f.c.u.id }, data: { revokedAt: new Date() } })
		await expect(r.platformAnalytics(f.c.s.id, {})).rejects.toThrow(AccessDeniedError)
		await r.db.vendorMembership.update({ where: { userId_vendorId: { userId: f.owner.u.id, vendorId: f.v.id } }, data: { revokedAt: new Date() } })
		await expect(r.vendorAnalytics(f.owner.s.id, f.v.id, {})).rejects.toThrow(AccessDeniedError)
	})
	test('strict preference and analytics schemas reject tracking fields and unbounded queries', async () => {
		const f = await fixture()
		await expect(r.setDiscoveryPreference(f.c.s.id, { personalizationOptIn: true, deviceId: 'tracking' })).rejects.toThrow()
		await expect(r.vendorAnalytics(f.owner.s.id, f.v.id, { days: 91 })).rejects.toThrow()
		await expect(r.vendorAnalytics(f.owner.s.id, f.v.id, { userId: f.c.u.id })).rejects.toThrow()
		expect((await r.vendorAnalytics(f.owner.s.id, f.v.id, { days: 1 })).days).toBe(1)
	})

	test('pre-capture same-Vendor goods and multiple Booking facts remain distinct through aliases and rebuild', async () => {
		await r.close()
		const adapter = new LocalMixedPaymentAdapter(randomBytes(32).toString('hex'))
		r = new PostgresFoundation(process.env['DATABASE_URL']!, undefined, undefined, undefined, undefined, () => new Date(), undefined, undefined, adapter)
		const f = await fixture(),
			calendar = {
				timezone: 'UTC',
				weekly: Array.from({ length: 7 }, (_, weekday) => ({ weekday, hours: [{ startMinute: 540, endMinute: 1020 }], breaks: [] })),
				exceptions: [],
			}
		await r.db.user.update({ where: { id: f.c.u.id }, data: { adultVerificationState: 'verified', verifiedAt: new Date() } })
		await r.db.location.update({
			where: { id: f.l.id },
			data: { goodsConfiguration: { pickupEnabled: true, returnTemplate: 'standard', deliveryZones: [] }, goodsConfigurationVersion: 1 },
		})
		const staff = await r.db.staff.create({
			data: {
				vendorId: f.v.id,
				displayName: 'Private analytics fixture Staff',
				schedule: { scopes: [{ mode: 'online', locationId: null, calendar }] },
				scheduleVersion: 1,
			},
		})
		const optionId = randomUUID(),
			service = await r.db.listing.create({
				data: {
					vendorId: f.v.id,
					kind: 'service',
					category: 'appointment',
					title: 'Analytics appointment',
					description: 'Local analytics lifecycle fixture',
					priceCents: 1000,
					durationMinutes: 30,
					state: 'published',
					serviceConfigurationVersion: 1,
					schedulingRulesVersion: 1,
					schedulingRules: { timezone: 'UTC', leadTimeMinutes: 0, horizonDays: 30, slotIntervalMinutes: 15 },
					serviceConfiguration: {
						capacity: 'staff_only',
						options: [
							{
								id: optionId,
								label: 'Appointment',
								priceCents: 1000,
								durationMinutes: 30,
								bufferBeforeMinutes: 0,
								bufferAfterMinutes: 0,
								locationIds: [],
								online: true,
								addons: [],
								qualifications: [{ staffId: staff.id, locationIds: [], online: true }],
							},
						],
					},
				},
			})
		await r.db.commissionRate.create({
			data: {
				workspaceId: f.owner.w.id,
				actorId: f.owner.u.id,
				scopeKey: f.v.id,
				vendorId: f.v.id,
				basisPoints: 500,
				effectiveFrom: new Date(Date.now() - 60000),
				reason: 'Controlled local analytics configuration',
			},
		})
		await r.createInventoryMovement(f.owner.s.id, randomUUID(), { listingId: f.p.id, locationId: f.l.id, reason: 'received', quantityDelta: 5 })
		const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
		const cart = await r.writeMixedCart(f.c.s.id, randomUUID(), {
			expectedVersion: 0,
			selection: {
				goodsGroups: [
					{
						vendorId: f.v.id,
						locationId: f.l.id,
						fulfillment: { method: 'pickup' },
						lines: [{ listingId: f.p.id, quantity: 1, expectedUnitPriceCents: 1000 }],
					},
				],
				bookings: ['10:00', '11:00'].map((time) => ({
					intentId: randomUUID(),
					quantity: 1,
					expectedPriceCents: 1000,
					selection: {
						listingId: service.id,
						optionId,
						addonIds: [],
						mode: 'online',
						locationId: null,
						staffId: null,
						start: `${day}T${time}:00Z`,
						expectedConfigurationVersion: 1,
						expectedRulesVersion: 1,
					},
				})),
			},
		})
		const quote = await r.createMixedQuote(f.c.s.id, randomUUID(), { cartId: cart.cartId, expectedVersion: cart.version })
		expect(quote.state).toBe('ready')
		const hold = await r.createMixedHold(f.c.s.id, randomUUID(), { quoteId: quote.quoteId })
		await drain()
		const held = async () => (await r.vendorAnalytics(f.owner.s.id, f.v.id, {})).metrics.filter((x) => ['goods_held', 'booking_held'].includes(x.kind))
		expect(await held()).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: 'goods_held', count: 1 }), expect.objectContaining({ kind: 'booking_held', count: 2 })]),
		)
		const before = await held(),
			payment = await r.startMixedPayment(f.c.s.id, randomUUID(), { holdId: hold.holdId })
		const p = await r.db.mixedPaymentAttempt.findUniqueOrThrow({ where: { id: payment.paymentId } })
		const raw = Buffer.from(
			JSON.stringify({
				eventId: randomUUID(),
				paymentId: p.id,
				workspaceId: p.workspaceId,
				reference: p.providerReference,
				merchant: 'junction',
				environment: 'local-controlled',
				amount: { minorUnits: Number(p.amountMinorUnits), currency: p.currency },
				outcome: 'succeeded',
				occurredAt: new Date().toISOString(),
			}),
		)
		await r.receiveMixedPaymentWebhook(raw, adapter.sign(raw, new Date()))
		expect((await r.readMixedPayment(f.c.s.id, p.id)).purchaseId).not.toBeNull()
		const projected = await r.db.mixedCheckoutHold.findUniqueOrThrow({
			where: { id: hold.holdId },
			include: { goodsProjection: true, bookingIntents: { include: { bookingProjection: true } } },
		})
		async function emit(type: 'HoldCreated' | 'BookingHoldCreated', aggregateId: string) {
			const eventId = randomUUID(),
				occurredAt = new Date().toISOString(),
				event = DomainEventSchema.parse({
					eventId,
					type,
					aggregateId,
					aggregateVersion: 1,
					workspaceId: f.c.w.id,
					idempotencyKey: null,
					causationId: eventId,
					correlationId: eventId,
					occurredAt,
					schemaVersion: 1,
					payload: {},
				})
			await r.db.outboxEvent.create({ data: { eventId, type, workspaceId: f.c.w.id, payload: goodsJson(event), occurredAt: new Date(occurredAt) } })
		}
		await emit('HoldCreated', projected.goodsProjection!.id)
		for (const intent of projected.bookingIntents) await emit('BookingHoldCreated', intent.bookingProjection!.id)
		await drain()
		expect(await held()).toEqual(before)
		const after = await r.vendorAnalytics(f.owner.s.id, f.v.id, {})
		await r.db.analyticsEvent.deleteMany()
		await r.db.analyticsProjection.deleteMany()
		await drain()
		expect(await r.vendorAnalytics(f.owner.s.id, f.v.id, {})).toEqual(after)
	}, 30000)
})

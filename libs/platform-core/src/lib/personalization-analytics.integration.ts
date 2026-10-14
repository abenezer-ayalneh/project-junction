/* eslint-disable @typescript-eslint/no-non-null-assertion -- isolated local fixture */
import { randomUUID } from 'node:crypto'

import { DomainEventSchema } from 'contracts'

import { AccessDeniedError } from './access.js'
import { goodsJson } from './goods-support.js'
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
})

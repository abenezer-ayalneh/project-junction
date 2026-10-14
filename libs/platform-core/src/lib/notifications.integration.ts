/* eslint-disable @typescript-eslint/no-non-null-assertion -- isolated loopback fixture */
import { randomUUID } from 'node:crypto'

import { AccessDeniedError } from './access.js'
import { LocalNotificationSink } from './notifications.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 notifications PostgreSQL', () => {
	let r: PostgresFoundation
	beforeEach(() => {
		r = new PostgresFoundation(process.env['DATABASE_URL']!)
	})
	afterEach(async () => {
		await r.close()
	})
	async function customer(workspaceId?: string) {
		const w = workspaceId ? await r.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }) : await r.db.workspace.create({ data: { kind: 'real' } })
		const u = await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid` } })
		const s = await r.db.session.create({ data: { userId: u.id, workspaceId: w.id, expiresAt: new Date(Date.now() + 3600000) } })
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
					displayName: 'Notifications Vendor',
				},
			})
		await r.db.vendorMembership.create({ data: { vendorId: v.id, userId: owner.u.id, role: 'vendor_owner', locationIds: [] } })
		await r.db.session.update({ where: { id: owner.s.id }, data: { activeVendorId: v.id, activeRole: 'vendor_owner' } })
		const listing = await r.db.listing.create({
			data: { vendorId: v.id, kind: 'product', category: 'goods', title: 'Offering', description: 'Offering', priceCents: 1000, state: 'published' },
		})
		const c = await customer(owner.w.id)
		return { owner, v, listing, c }
	}
	test('defaults deny optional channels and do not claim provider delivery or read', async () => {
		const f = await fixture()
		expect(await r.notificationPreference(f.owner.s.id)).toEqual({ emailOptIn: false, updatesOptIn: false })
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'A private question' })
		await r.projectNotifications()
		const h = await r.notificationHistory(f.owner.s.id)
		expect(h.notifications).toHaveLength(1)
		expect(h.notifications[0]).toMatchObject({ kind: 'InquiryRecorded', state: 'suppressed', attempts: 0, seenAt: null })
		expect(JSON.stringify(h)).not.toContain('private question')
	})
	test('duplicate projections and delivery retries preserve source and once-only visible identity', async () => {
		const f = await fixture()
		await r.notificationPreference(f.owner.s.id, { emailOptIn: true, updatesOptIn: false })
		const inquiry = await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await Promise.all([r.projectNotifications(), r.projectNotifications()])
		const [n] = (await r.notificationHistory(f.owner.s.id)).notifications
		expect(n).toBeDefined()
		await r.deliverNotification()
		expect((await r.notificationHistory(f.owner.s.id)).notifications[0].state).toBe('failed')
		expect((await r.readInquiry(f.c.s.id, inquiry.id)).events).toHaveLength(1)
		await r.notificationCommand(f.owner.s.id, n.id, { action: 'retry' })
		const keys: string[] = []
		await r.deliverNotification({
			send: (x) => {
				keys.push(x.idempotencyKey)
				return Promise.resolve({ reference: 'provider-accepted' })
			},
		})
		await r.deliverNotification(new LocalNotificationSink())
		const h = await r.notificationHistory(f.owner.s.id)
		expect(h.notifications).toHaveLength(1)
		expect(h.notifications[0]).toMatchObject({ state: 'accepted', attempts: 2, seenAt: null })
		expect(keys).toEqual([n.id])
		expect(h.notifications[0].deliveries.map((x) => x.outcome)).toEqual(['failed', 'accepted'])
	})
	test('withdrawal prevents queued/retried delivery and optional preferences stay independent', async () => {
		const f = await fixture()
		await r.notificationPreference(f.owner.s.id, { emailOptIn: true, updatesOptIn: true })
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await r.projectNotifications()
		await r.deliverNotification()
		const [n] = (await r.notificationHistory(f.owner.s.id)).notifications
		await r.notificationPreference(f.owner.s.id, { emailOptIn: false, updatesOptIn: false })
		expect(await r.deliverNotification(new LocalNotificationSink())).toEqual({ processed: false })
		await expect(r.notificationCommand(f.owner.s.id, n.id, { action: 'retry' })).rejects.toThrow()
		expect((await r.notificationHistory(f.owner.s.id)).notifications[0].state).toBe('suppressed')
	})
	test('history and commands enforce owner/workspace and revoked sessions', async () => {
		const f = await fixture(),
			stranger = await customer(f.owner.w.id)
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await r.projectNotifications()
		const [n] = (await r.notificationHistory(f.owner.s.id)).notifications
		expect((await r.notificationHistory(stranger.s.id)).notifications).toHaveLength(0)
		await expect(r.notificationCommand(stranger.s.id, n.id, { action: 'seen' })).rejects.toThrow(AccessDeniedError)
		await r.notificationCommand(f.owner.s.id, n.id, { action: 'seen' })
		expect((await r.notificationHistory(f.owner.s.id)).notifications[0].seenAt).not.toBeNull()
		await r.db.session.update({ where: { id: f.owner.s.id }, data: { revokedAt: new Date() } })
		await expect(r.notificationHistory(f.owner.s.id)).rejects.toThrow(AccessDeniedError)
	})
	test('provider failures stop after three attempts; evidence cannot be edited', async () => {
		const f = await fixture()
		await r.notificationPreference(f.owner.s.id, { emailOptIn: true, updatesOptIn: false })
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await r.projectNotifications()
		const [n] = (await r.notificationHistory(f.owner.s.id)).notifications
		for (let i = 0; i < 3; i++) {
			if (i) await r.notificationCommand(f.owner.s.id, n.id, { action: 'retry' })
			await r.deliverNotification()
		}
		await expect(r.notificationCommand(f.owner.s.id, n.id, { action: 'retry' })).rejects.toThrow()
		expect(await r.deliverNotification(new LocalNotificationSink())).toEqual({ processed: false })
		const d = await r.db.notificationDelivery.findFirstOrThrow({ where: { notificationId: n.id } })
		await expect(r.db.notificationDelivery.update({ where: { id: d.id }, data: { outcome: 'accepted' } })).rejects.toThrow()
	})
	test('enabling email after a committed event does not retroactively enqueue it', async () => {
		const f = await fixture()
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await r.notificationPreference(f.owner.s.id, { emailOptIn: true, updatesOptIn: false })
		await r.projectNotifications()
		expect((await r.notificationHistory(f.owner.s.id)).notifications[0].state).toBe('suppressed')
	})
	test('uncertain provider acceptance retries under the original identity', async () => {
		const f = await fixture()
		await r.notificationPreference(f.owner.s.id, { emailOptIn: true, updatesOptIn: false })
		await r.openInquiry(f.c.s.id, randomUUID(), f.listing.id, { text: 'Private question' })
		await r.projectNotifications()
		const [n] = (await r.notificationHistory(f.owner.s.id)).notifications
		const identities = new Set<string>()
		await r.deliverNotification({
			send: (x) => {
				identities.add(x.idempotencyKey)
				return Promise.reject(new Error('Accepted remotely but response lost'))
			},
		})
		await r.notificationCommand(f.owner.s.id, n.id, { action: 'retry' })
		await r.deliverNotification({
			send: (x) => {
				identities.add(x.idempotencyKey)
				return Promise.resolve({ reference: 'already-accepted' })
			},
		})
		expect([...identities]).toEqual([n.id])
		expect((await r.notificationHistory(f.owner.s.id)).notifications[0].state).toBe('accepted')
	})
	test('only opted-in current followers receive moderated Vendor updates', async () => {
		const f = await fixture(),
			other = await customer(f.owner.w.id),
			trust = await customer()
		await r.db.session.update({ where: { id: trust.s.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		await r.db.trustGrant.create({
			data: { userId: trust.u.id, workspaceId: trust.w.id, vendorWorkspaceIds: [f.owner.w.id], expiresAt: new Date(Date.now() + 3600000) },
		})
		await r.followVendor(f.c.s.id, f.v.id, true)
		await r.followVendor(other.s.id, f.v.id, true)
		await r.notificationPreference(f.c.s.id, { emailOptIn: true, updatesOptIn: true })
		const update = await r.submitVendorUpdate(f.owner.s.id, randomUUID(), f.v.id, { listingId: f.listing.id, text: 'An update from this Vendor.' })
		await r.vendorUpdateCommand(trust.s.id, randomUUID(), update.id, {
			action: 'moderate',
			expectedVersion: 1,
			decision: 'publish',
			reason: 'Human review of this public update.',
		})
		await r.projectNotifications()
		expect((await r.notificationHistory(f.c.s.id)).notifications).toHaveLength(1)
		expect((await r.notificationHistory(other.s.id)).notifications).toHaveLength(0)
		await r.notificationPreference(f.c.s.id, { emailOptIn: true, updatesOptIn: false })
		expect(await r.deliverNotification(new LocalNotificationSink())).toEqual({ processed: false })
	})
})

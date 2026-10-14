/* eslint-disable @typescript-eslint/no-non-null-assertion -- disposable local fixtures */
import { randomUUID } from 'node:crypto'

import { AccessDeniedError } from './access.js'
import { ImmutableLedger } from './ledger.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 data rights PostgreSQL', () => {
	let r: PostgresFoundation
	beforeEach(async () => {
		r = new PostgresFoundation(process.env['DATABASE_URL']!)
		while ((await r.processRights()).processed) {
			/* Drain earlier fixtures before processing the current subject. */
		}
	})
	afterEach(async () => {
		await r.close()
	})
	async function customer(workspaceId?: string, userId?: string) {
		const w = workspaceId ? await r.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }) : await r.db.workspace.create({ data: { kind: 'real' } })
		const u = userId
			? await r.db.user.findUniqueOrThrow({ where: { id: userId } })
			: await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid` } })
		const s = await r.db.session.create({ data: { userId: u.id, workspaceId: w.id, expiresAt: new Date(Date.now() + 3600000), recentAuthAt: new Date() } })
		return { w, u, s }
	}
	async function request(c: Awaited<ReturnType<typeof customer>>, kind = 'export', key = randomUUID()) {
		return r.rightsRequest(c.s.id, key, { kind, reason: 'Account data request for local verification.' })
	}
	test('requires recent authentication and rejects unknown request fields', async () => {
		const c = await customer()
		await r.db.session.update({ where: { id: c.s.id }, data: { recentAuthAt: null } })
		await expect(request(c)).rejects.toThrow(AccessDeniedError)
		await expect(r.rightsRequest(c.s.id, randomUUID(), { kind: 'export', reason: 'Valid reason text', userId: randomUUID() })).rejects.toThrow()
		await r.db.session.update({ where: { id: c.s.id }, data: { recentAuthAt: new Date(Date.now() - 16 * 60000) } })
		await expect(request(c)).rejects.toThrow(AccessDeniedError)
	})
	test('deduplicates requests, conflicts globally across workspaces, and supports checked cancellation', async () => {
		const c = await customer(),
			other = await customer(undefined, c.u.id),
			key = randomUUID()
		const first = await request(c, 'export', key)
		expect((await request(c, 'export', key)).id).toBe(first.id)
		expect((await r.rightsHistory(other.s.id)).accountRequestPendingElsewhere).toBe(true)
		await expect(request(other, 'deletion')).rejects.toThrow('active data request')
		await expect(r.rightsCommand(other.s.id, first.id, { action: 'cancel', expectedVersion: 1 })).rejects.toThrow(AccessDeniedError)
		await expect(r.rightsCommand(c.s.id, first.id, { action: 'cancel', expectedVersion: 2 })).rejects.toThrow('Refresh')
		const cancelled = await r.rightsCommand(c.s.id, first.id, { action: 'cancel', expectedVersion: 1 })
		expect(cancelled.state).toBe('cancelled')
		expect((await request(other, 'deletion')).state).toBe('pending')
	})
	test('exports own workspace state and authored content without secrets or other identities', async () => {
		const c = await customer(),
			other = await customer(c.w.id),
			away = await customer(undefined, c.u.id)
		await r.db.savedSearch.create({ data: { userId: c.u.id, workspaceId: c.w.id, query: 'own search' } })
		await r.db.savedSearch.create({ data: { userId: other.u.id, workspaceId: c.w.id, query: 'OTHER PRIVATE SEARCH' } })
		await r.db.savedSearch.create({ data: { userId: c.u.id, workspaceId: away.w.id, query: 'OTHER WORKSPACE' } })
		await r.db.auditLog.create({
			data: { workspaceId: c.w.id, actorId: c.u.id, action: 'account.read', correlationId: randomUUID(), metadata: { secret: 'SECURITY SECRET' } },
		})
		const req = await request(c)
		await r.processRights()
		const file = await r.rightsDownload(c.s.id, req.id),
			serialized = JSON.stringify(file)
		expect(serialized).toContain('own search')
		expect(serialized).toContain(c.u.email)
		for (const secret of ['OTHER PRIVATE SEARCH', 'OTHER WORKSPACE', 'SECURITY SECRET', other.u.email]) expect(serialized).not.toContain(secret)
		await expect(r.rightsDownload(other.s.id, req.id)).rejects.toThrow(AccessDeniedError)
		await expect(r.rightsDownload(away.s.id, req.id)).rejects.toThrow(AccessDeniedError)
		expect((await r.rightsHistory(c.s.id)).requests[0].state).toBe('ready')
	})
	test('normal worker blocks unadopted policy and retries never authorize deletion', async () => {
		const c = await customer(),
			req = await request(c, 'deletion')
		await r.processRights()
		let current = (await r.rightsHistory(c.s.id)).requests.find((x) => x.id === req.id)!
		expect(current.state).toBe('blocked')
		expect(current.blockers).toContain('governing_policy_not_adopted')
		await r.rightsCommand(c.s.id, req.id, { action: 'retry', expectedVersion: current.version })
		await r.processRights()
		current = (await r.rightsHistory(c.s.id)).requests.find((x) => x.id === req.id)!
		expect(current.state).toBe('blocked')
		expect((await r.db.user.findUniqueOrThrow({ where: { id: c.u.id } })).email).toBe(c.u.email)
		await expect(r.db.rightsEvent.updateMany({ where: { requestId: req.id }, data: { action: 'edited' } })).rejects.toThrow('immutable')
	})
	test('fixture deletion honors preservation hold and immutable hold release', async () => {
		const c = await customer(),
			req = await request(c, 'deletion')
		const hold = await r.db.privacyHold.create({
			data: {
				userId: c.u.id,
				workspaceId: c.w.id,
				reference: 'fixture-case',
				nextReviewAt: new Date(Date.now() + 3600000),
				recordClasses: ['case'],
				purpose: 'Specific local preservation evidence',
				authority: 'Disposable fixture operator',
			},
		})
		await r.processRights({ fixtureDeletion: true })
		const current = (await r.rightsHistory(c.s.id)).requests.find((x) => x.id === req.id)!
		expect(current.blockers).toEqual(['preservation_hold'])
		await expect(r.db.privacyHold.delete({ where: { id: hold.id } })).rejects.toThrow('retained')
		await r.db.privacyHold.update({ where: { id: hold.id }, data: { releasedAt: new Date() } })
		await expect(r.db.privacyHold.update({ where: { id: hold.id }, data: { releasedAt: null } })).rejects.toThrow('Invalid hold')
		await r.rightsCommand(c.s.id, req.id, { action: 'cancel', expectedVersion: current.version })
	})
	test('atomic fixture cleanup revokes identity while retaining stable audit references', async () => {
		const c = await customer(),
			otherSession = await customer(undefined, c.u.id)
		await r.db.savedSearch.create({ data: { userId: c.u.id, workspaceId: c.w.id, query: 'erase optional search' } })
		await r.db.discoveryPreference.create({ data: { userId: c.u.id, workspaceId: c.w.id, personalizationOptIn: true } })
		await r.db.notificationPreference.create({ data: { userId: c.u.id, workspaceId: c.w.id, emailOptIn: true } })
		const req = await request(c, 'deletion')
		await r.processRights({ fixtureDeletion: true })
		const user = await r.db.user.findUniqueOrThrow({ where: { id: c.u.id } })
		expect(user.closedAt).not.toBeNull()
		expect(user.email).toBe(`closed-${c.u.id}@example.invalid`)
		expect(await r.db.savedSearch.count({ where: { userId: c.u.id } })).toBe(0)
		expect(await r.db.discoveryPreference.count({ where: { userId: c.u.id } })).toBe(0)
		expect(await r.db.notificationPreference.count({ where: { userId: c.u.id } })).toBe(0)
		expect(await r.db.session.count({ where: { userId: c.u.id, revokedAt: null } })).toBe(0)
		await expect(r.rightsHistory(otherSession.s.id)).rejects.toThrow(AccessDeniedError)
		expect((await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })).state).toBe('completed')
		expect((await r.processRights({ fixtureDeletion: true })).processed).toBe(0)
		expect(await r.db.auditLog.count({ where: { actorId: c.u.id, action: 'privacy.completed' } })).toBe(1)
		await expect(
			r.ensureAuthenticatedSession({ sessionId: randomUUID(), userId: c.u.id, email: c.u.email, expiresAt: new Date(Date.now() + 3600000) }),
		).rejects.toThrow(AccessDeniedError)
	})
	test('fixture disposal cannot operate in the application database', async () => {
		const original = process.env['DATABASE_URL']!
		const url = new URL(original)
		url.searchParams.delete('schema')
		const application = new PostgresFoundation(url.toString())
		try {
			await expect(application.processRights({ fixtureDeletion: true })).rejects.toThrow('disposable local test schema')
		} finally {
			await application.close()
		}
	})
	test('expired export is denied and artifact is removed by worker without deleting audit', async () => {
		const c = await customer(),
			req = await request(c)
		await r.processRights()
		const row = await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })
		await r.db.$transaction(async (tx) => {
			await tx.rightsRequest.update({ where: { id: req.id }, data: { version: { increment: 1 }, expiresAt: new Date(Date.now() - 1000) } })
			await tx.rightsEvent.create({ data: { requestId: req.id, version: row.version + 1, action: 'fixture-expiry', evidence: {} } })
		})
		await expect(r.rightsDownload(c.s.id, req.id)).rejects.toThrow('expired')
		await r.processRights()
		const expired = await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })
		expect(expired.state).toBe('expired')
		expect(expired.artifact).toBeNull()
	})
	test('scoped Trust holds require actual recent MFA and live independent grants', async () => {
		const c = await customer(),
			operator = await customer(),
			outside = await customer()
		const command = {
			action: 'place',
			reference: 'fixture-case',
			nextReviewAt: new Date(Date.now() + 3600000).toISOString(),
			recordClasses: ['case'],
			userId: c.u.id,
			workspaceId: c.w.id,
			reason: 'Preserve a specific pending local case.',
		}
		await expect(r.rightsHold(operator.s.id, randomUUID(), command)).rejects.toThrow(AccessDeniedError)
		await r.db.session.update({ where: { id: operator.s.id }, data: { mfaVerifiedAt: new Date() } })
		const grant = await r.db.trustGrant.create({
			data: { userId: operator.u.id, workspaceId: operator.w.id, vendorWorkspaceIds: [c.w.id], expiresAt: new Date(Date.now() + 3600000) },
		})
		await expect(r.rightsHold(operator.s.id, randomUUID(), { ...command, userId: outside.u.id, workspaceId: outside.w.id })).rejects.toThrow(
			AccessDeniedError,
		)
		const key = randomUUID(),
			hold = await r.rightsHold(operator.s.id, key, command)
		expect(hold.active).toBe(true)
		expect((await r.rightsHold(operator.s.id, key, command)).replayed).toBe(true)
		await r.db.trustGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } })
		await expect(
			r.rightsHold(operator.s.id, randomUUID(), { action: 'release', holdId: hold.id, reason: 'Review confirms preservation is no longer needed.' }),
		).rejects.toThrow(AccessDeniedError)
		await r.db.trustGrant.update({ where: { id: grant.id }, data: { revokedAt: null } })
		expect(
			(
				await r.rightsHold(operator.s.id, randomUUID(), {
					action: 'release',
					holdId: hold.id,
					reason: 'Review confirms preservation is no longer needed.',
				})
			).active,
		).toBe(false)
		await expect(r.rightsHold(c.s.id, randomUUID(), command)).rejects.toThrow(AccessDeniedError)
	})
	test('open Booking hold and active Vendor relationship prevent fixture closure', async () => {
		const c = await customer(),
			v = await r.db.vendor.create({ data: { workspaceId: c.w.id } })
		await r.db.vendorMembership.create({ data: { userId: c.u.id, vendorId: v.id, role: 'vendor_owner', locationIds: [] } })
		await r.db.bookingHold.create({
			data: { customerId: c.u.id, workspaceId: c.w.id, vendorId: v.id, state: 'holding', snapshot: {}, expiresAt: new Date(Date.now() + 3600000) },
		})
		const req = await request(c, 'deletion')
		await r.processRights({ fixtureDeletion: true })
		const row = await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })
		expect(row.state).toBe('blocked')
		expect(row.blockers).toEqual(expect.arrayContaining(['active_vendor_relationship', 'active_booking_hold']))
		expect((await r.db.user.findUniqueOrThrow({ where: { id: c.u.id } })).closedAt).toBeNull()
	})
	test('closure preserves immutable balanced ledger and its stable source reference', async () => {
		const c = await customer(),
			ledger = new ImmutableLedger()
		const posted = await r.db.$transaction((tx) =>
			ledger.post(tx, {
				workspaceId: c.w.id,
				economicEventId: randomUUID(),
				sourceId: c.u.id,
				reason: 'Local integrity fixture',
				postings: [
					{ account: 'processor_clearing', vendorId: null, locationId: null, componentId: null, money: { minorUnits: 100, currency: 'ETB' } },
					{ account: 'platform_commission', vendorId: null, locationId: null, componentId: null, money: { minorUnits: -100, currency: 'ETB' } },
				],
			}),
		)
		const before = await r.db.ledgerTransaction.findUniqueOrThrow({ where: { id: posted.transaction.id }, include: { postings: true } })
		await request(c, 'deletion')
		await r.processRights({ fixtureDeletion: true })
		expect(await r.db.ledgerTransaction.findUniqueOrThrow({ where: { id: posted.transaction.id }, include: { postings: true } })).toEqual(before)
		expect((await r.db.user.findUniqueOrThrow({ where: { id: c.u.id } })).closedAt).not.toBeNull()
		await expect(r.db.user.update({ where: { id: c.u.id }, data: { email: c.u.email, closedAt: null } })).rejects.toThrow('cannot be restored')
	})
	test('cleanup failure rolls back identity and optional records and permits safe retry', async () => {
		const c = await customer()
		await r.db.savedSearch.create({ data: { userId: c.u.id, workspaceId: c.w.id, query: 'Retain until successful cleanup' } })
		await r.db.$executeRawUnsafe(
			`CREATE FUNCTION fixture_cleanup_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled cleanup failure'; END $$`,
		)
		await r.db.$executeRawUnsafe(
			'CREATE TRIGGER fixture_cleanup_failure BEFORE DELETE ON saved_searches FOR EACH ROW EXECUTE FUNCTION fixture_cleanup_failure()',
		)
		const req = await request(c, 'deletion')
		try {
			await r.processRights({ fixtureDeletion: true })
			const blocked = await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })
			expect(blocked.state).toBe('blocked')
			expect(blocked.blockers).toEqual(['processing_failed'])
			expect((await r.db.user.findUniqueOrThrow({ where: { id: c.u.id } })).email).toBe(c.u.email)
			expect(await r.db.savedSearch.count({ where: { userId: c.u.id } })).toBe(1)
			await r.db.$executeRawUnsafe('DROP TRIGGER fixture_cleanup_failure ON saved_searches')
			await r.rightsCommand(c.s.id, req.id, { action: 'retry', expectedVersion: blocked.version })
			await r.processRights({ fixtureDeletion: true })
			expect((await r.db.rightsRequest.findUniqueOrThrow({ where: { id: req.id } })).state).toBe('completed')
		} finally {
			await r.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fixture_cleanup_failure ON saved_searches')
			await r.db.$executeRawUnsafe('DROP FUNCTION fixture_cleanup_failure()')
		}
	})
	test('closed identity cannot receive email even if a stale preference or queue is restored', async () => {
		const c = await customer(),
			eventId = randomUUID()
		await r.db.outboxEvent.create({ data: { eventId, workspaceId: c.w.id, type: 'InquiryRecorded', payload: {}, occurredAt: new Date() } })
		const notification = await r.db.notification.create({
			data: { userId: c.u.id, workspaceId: c.w.id, eventId, kind: 'InquiryRecorded', resourceId: randomUUID() },
		})
		await request(c, 'deletion')
		await r.processRights({ fixtureDeletion: true })
		expect((await r.db.notification.findUniqueOrThrow({ where: { id: notification.id } })).state).toBe('suppressed')
		await r.db.notificationPreference.create({ data: { userId: c.u.id, workspaceId: c.w.id, emailOptIn: true } })
		await r.db.notification.update({ where: { id: notification.id }, data: { state: 'pending' } })
		const send = jest.fn(() => Promise.resolve({ reference: 'Must not be used' }))
		await r.deliverNotification({ send })
		expect(send).not.toHaveBeenCalled()
		expect((await r.db.notification.findUniqueOrThrow({ where: { id: notification.id } })).state).toBe('suppressed')
	})
	test('operator authorship cannot export privileged moderation text about another person', async () => {
		const c = await customer(),
			stranger = await customer(c.w.id)
		const vendor = await r.db.vendor.create({
			data: {
				workspaceId: c.w.id,
				applicationState: 'approved',
				publishedAt: new Date(),
				publicSlug: randomUUID(),
				displayName: 'Privacy offering fixture',
			},
		})
		const offering = await r.db.listing.create({
			data: {
				vendorId: vendor.id,
				kind: 'product',
				category: 'goods',
				title: 'Privacy offering',
				description: 'Local export boundary fixture',
				priceCents: 1000,
				state: 'published',
				publishedAt: new Date(),
			},
		})
		const inquiry = await r.openInquiry(stranger.s.id, randomUUID(), offering.id, { text: 'A private question owned by another person.' })
		await r.db.trustGrant.create({ data: { userId: c.u.id, workspaceId: c.w.id, vendorWorkspaceIds: [c.w.id], expiresAt: new Date(Date.now() + 3600000) } })
		await r.db.session.update({ where: { id: c.s.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		await r.inquiryCommand(c.s.id, randomUUID(), inquiry.id, {
			action: 'moderate',
			expectedVersion: inquiry.version,
			state: 'restricted',
			reason: 'PRIVILEGED MODERATION DETAILS MUST NOT ENTER SELF EXPORT',
		})
		const req = await request(c)
		await r.processRights()
		const exported = JSON.stringify(await r.rightsDownload(c.s.id, req.id))
		expect(exported).not.toContain('PRIVILEGED MODERATION DETAILS')
		expect(exported).not.toContain('A private question owned by another person.')
	})
})

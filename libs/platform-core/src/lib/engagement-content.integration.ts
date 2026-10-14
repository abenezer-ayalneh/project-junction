/* eslint-disable @typescript-eslint/no-non-null-assertion -- local integration owns a disposable loopback schema */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { AccessDeniedError } from './access.js'
import { S3MediaStore } from './media-store.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 engagement content PostgreSQL', () => {
	let r: PostgresFoundation
	beforeEach(() => {
		r = new PostgresFoundation(process.env['DATABASE_URL']!)
	})
	afterEach(async () => {
		await r.close()
	})
	async function customer(workspaceId?: string) {
		const w = workspaceId
				? await r.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })
				: await r.db.workspace.create({ data: { kind: 'real' } }),
			u = await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() } }),
			s = await r.db.session.create({ data: { userId: u.id, workspaceId: w.id, expiresAt: new Date(Date.now() + 3600000) } })
		return { w, u, s }
	}
	async function vendor() {
		const owner = await customer(),
			v = await r.db.vendor.create({
				data: {
					workspaceId: owner.w.id,
					applicationState: 'approved',
					publishedAt: new Date(),
					publicSlug: randomUUID(),
					displayName: 'Engagement Vendor',
				},
			}),
			l = await r.db.location.create({ data: { vendorId: v.id, label: 'Shop', city: 'Test city' } }),
			m = await r.db.vendorMembership.create({ data: { vendorId: v.id, userId: owner.u.id, role: 'vendor_owner', locationIds: [l.id] } })
		await r.db.session.update({ where: { id: owner.s.id }, data: { activeVendorId: v.id, activeRole: 'vendor_owner' } })
		const p = await r.createListing(owner.s.id, randomUUID(), {
			kind: 'product',
			category: 'goods',
			title: 'Engagement Product',
			description: 'An offering for scoped inquiry fixtures.',
			priceCents: 1000,
		})
		await r.db.listing.update({ where: { id: p.id }, data: { state: 'published' } })
		return { owner, v, l, m, p }
	}
	async function trust(w: string) {
		const a = await customer()
		await r.db.session.update({ where: { id: a.s.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		const g = await r.db.trustGrant.create({
			data: { userId: a.u.id, workspaceId: a.w.id, vendorWorkspaceIds: [w], expiresAt: new Date(Date.now() + 3600000) },
		})
		return { ...a, g }
	}
	async function fixture() {
		const v = await vendor(),
			c = await customer(v.v.workspaceId),
			stranger = await customer(),
			a = await trust(v.v.workspaceId),
			b = await trust(v.v.workspaceId)
		return { v, c, stranger, a, b }
	}
	const reason = 'Evidence reviewed under scoped engagement policy.'
	test('Vendor updates remain pending until actual-MFA Trust moderation; follows select only published content', async () => {
		const f = await fixture(),
			u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, {
				listingId: f.v.p.id,
				text: 'A new collection is available from this Vendor.',
			})
		expect((await r.listPublicVendorUpdates(f.v.v.id)).updates).toHaveLength(0)
		await r.followVendor(f.c.s.id, f.v.v.id, true)
		expect((await r.listFollowedVendorUpdates(f.c.s.id)).updates).toHaveLength(0)
		await r.vendorUpdateCommand(f.a.s.id, randomUUID(), u.id, { action: 'moderate', expectedVersion: 1, decision: 'publish', reason })
		expect((await r.listFollowedVendorUpdates(f.c.s.id)).updates.map((x) => x.id)).toContain(u.id)
		expect(Object.keys((await r.listPublicVendorUpdates(f.v.v.id)).updates[0]).sort()).toEqual(['id', 'vendorId', 'listingId', 'text', 'createdAt'].sort())
		await r.followVendor(f.c.s.id, f.v.v.id, false)
		expect((await r.listFollowedVendorUpdates(f.c.s.id)).updates).toHaveLength(0)
		await r.db.listing.update({ where: { id: f.v.p.id }, data: { state: 'unpublished' } })
		expect((await r.listPublicVendorUpdates(f.v.v.id)).updates).toHaveLength(0)
	})
	test('update reports retain public visibility and independently resolved appeal preserves content and history', async () => {
		const f = await fixture(),
			u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { text: 'A new collection is available from this Vendor.' })
		const command = (s: string, action: string, v: number, decision?: string) =>
			r.vendorUpdateCommand(s, randomUUID(), u.id, { action, expectedVersion: v, reason, ...(decision ? { decision } : {}) })
		await command(f.a.s.id, 'moderate', 1, 'publish')
		const report = await command(f.c.s.id, 'report', 2)
		expect('events' in report).toBe(false)
		expect((await r.listPublicVendorUpdates(f.v.v.id)).updates).toHaveLength(1)
		await command(f.a.s.id, 'moderate', 3, 'hide')
		await command(f.v.owner.s.id, 'appeal', 4)
		await expect(command(f.a.s.id, 'resolve_appeal', 5, 'publish')).rejects.toThrow('independent')
		await command(f.b.s.id, 'resolve_appeal', 5, 'publish')
		const final = await r.readVendorUpdate(f.v.owner.s.id, u.id)
		expect(final.events).toHaveLength(6)
		expect(final.text).toBe(u.text)
	})
	test('updates reject foreign offering ownership and revoked or stale Trust moderation', async () => {
		const f = await fixture(),
			foreign = await vendor()
		await expect(
			r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { listingId: foreign.p.id, text: 'A new collection is available from this Vendor.' }),
		).rejects.toThrow(AccessDeniedError)
		const u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { text: 'A new collection is available from this Vendor.' })
		await r.db.session.update({ where: { id: f.a.s.id }, data: { mfaVerifiedAt: null } })
		await expect(
			r.vendorUpdateCommand(f.a.s.id, randomUUID(), u.id, { action: 'moderate', expectedVersion: 1, decision: 'publish', reason }),
		).rejects.toThrow(AccessDeniedError)
		await r.db.trustGrant.update({ where: { id: f.b.g.id }, data: { revokedAt: new Date() } })
		await expect(r.readVendorUpdate(f.b.s.id, u.id)).rejects.toThrow(AccessDeniedError)
	})
	test('private inquiry opens once for an offering and has only context-derived participants', async () => {
		const f = await fixture(),
			key = randomUUID(),
			input = { text: 'Can this Product be collected at the listed Location?' },
			i = await r.openInquiry(f.c.s.id, key, f.v.p.id, input)
		expect(await r.openInquiry(f.c.s.id, key, f.v.p.id, input)).toMatchObject({ id: i.id, replayed: true })
		await expect(r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, input)).rejects.toThrow('already')
		expect((await r.readInquiry(f.v.owner.s.id, i.id)).events[0].text).toBe(input.text)
		await expect(r.readInquiry(f.stranger.s.id, i.id)).rejects.toThrow(AccessDeniedError)
		expect((await r.listOfferingInquiries(f.stranger.s.id, f.v.p.id)).inquiries).toHaveLength(0)
		expect((await r.listOfferingInquiries(f.c.s.id, f.v.p.id)).inquiries).toHaveLength(1)
		await expect(r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { ...input, recipientId: f.stranger.u.id })).rejects.toThrow()
	})
	test('blocks stop messages on both sides without deleting evidence; only the blocker unblocks', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })
		await r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, {
			action: 'message',
			expectedVersion: 1,
			text: 'The Product can be collected from the Shop.',
			mediaIds: [],
		})
		await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { action: 'block', expectedVersion: 2, blocked: true, reason })
		await expect(
			r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, {
				action: 'message',
				expectedVersion: 3,
				text: 'A further message after the Customer block.',
			}),
		).rejects.toThrow('cannot')
		const own = await r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, { action: 'block', expectedVersion: 3, blocked: false, reason })
		expect(own.customerBlocked).toBe(true)
		await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { action: 'block', expectedVersion: 4, blocked: false, reason })
		const msg = await r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, {
			action: 'message',
			expectedVersion: 5,
			text: 'The Product can still be collected from the Shop.',
		})
		expect(msg.events).toHaveLength(6)
	})
	test('private reports, human restriction and independent appeal preserve original inquiry evidence', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })
		await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, {
			action: 'report',
			expectedVersion: 1,
			reason: 'A private participant report needs Trust review.',
		})
		expect(JSON.stringify(await r.readInquiry(f.v.owner.s.id, i.id))).not.toContain('private participant report')
		await r.inquiryCommand(f.a.s.id, randomUUID(), i.id, { action: 'moderate', expectedVersion: 2, state: 'restricted', reason })
		expect((await r.readInquiry(f.v.owner.s.id, i.id)).events[0].text).toBeNull()
		expect((await r.readInquiry(f.a.s.id, i.id)).events[0].text).not.toBeNull()
		await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { action: 'appeal', expectedVersion: 3, reason })
		await expect(r.inquiryCommand(f.a.s.id, randomUUID(), i.id, { action: 'resolve_appeal', expectedVersion: 4, state: 'open', reason })).rejects.toThrow(
			'independent',
		)
		const final = await r.inquiryCommand(f.b.s.id, randomUUID(), i.id, { action: 'resolve_appeal', expectedVersion: 4, state: 'open', reason })
		expect(final.events).toHaveLength(5)
		expect((await r.readInquiry(f.v.owner.s.id, i.id)).events[0].text).not.toBeNull()
	})
	test('offering withdrawal blocks new inquiries/messages while retaining entitled private history', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })
		await r.db.listing.update({ where: { id: f.v.p.id }, data: { state: 'unpublished' } })
		await expect(
			r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, {
				action: 'message',
				expectedVersion: 1,
				text: 'A further message after offering withdrawal.',
			}),
		).rejects.toThrow(AccessDeniedError)
		await expect(r.openInquiry(f.stranger.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })).rejects.toThrow(
			AccessDeniedError,
		)
		expect((await r.readInquiry(f.c.s.id, i.id)).events).toHaveLength(1)
	})
	test('membership revocation and foreign attachments are denied before current-state replay', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' }),
			k = randomUUID(),
			cmd = { action: 'message', expectedVersion: 1, text: 'The Product can be collected from the Shop.', mediaIds: [] }
		await r.inquiryCommand(f.v.owner.s.id, k, i.id, cmd)
		await expect(
			r.inquiryCommand(f.c.s.id, randomUUID(), i.id, {
				action: 'message',
				expectedVersion: 2,
				text: 'A message with an unknown attachment.',
				mediaIds: [randomUUID()],
			}),
		).rejects.toThrow(AccessDeniedError)
		await r.db.vendorMembership.update({ where: { id: f.v.m.id }, data: { revokedAt: new Date() } })
		await expect(r.inquiryCommand(f.v.owner.s.id, k, i.id, cmd)).rejects.toThrow(AccessDeniedError)
	})
	test('database protects original update/inquiry content and complete projections', async () => {
		const f = await fixture(),
			u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { text: 'A new collection is available from this Vendor.' }),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })
		await expect(r.db.vendorUpdate.update({ where: { id: u.id }, data: { text: 'Forged original Vendor update.' } })).rejects.toThrow()
		await expect(r.db.offeringInquiry.update({ where: { id: i.id }, data: { customerId: f.stranger.u.id } })).rejects.toThrow()
		await expect(r.db.inquiryEvent.deleteMany({ where: { inquiryId: i.id } })).rejects.toThrow()
		await expect(r.db.offeringInquiry.update({ where: { id: i.id }, data: { version: 2, state: 'restricted' } })).rejects.toThrow()
	})
	test('private inquiry image admission, actual scanning and sharing never grant public or unrelated access', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' }),
			store = S3MediaStore.fromEnvironment()
		if (!store || !['localhost', '127.0.0.1'].includes(new URL(process.env['MEDIA_S3_ENDPOINT']!).hostname))
			throw new Error('Inquiry image proof requires loopback storage.')
		const dir = await mkdtemp(join(tmpdir(), 'junction-inquiry-')),
			path = join(dir, 'attachment.png'),
			keys: string[] = []
		try {
			await promisify(execFile)('ffmpeg', [
				'-hide_banner',
				'-nostdin',
				'-loglevel',
				'error',
				'-f',
				'lavfi',
				'-i',
				'color=c=royalblue:s=320x180',
				'-frames:v',
				'1',
				'-c:v',
				'png',
				'-threads',
				'1',
				'-y',
				path,
			])
			const body = await readFile(path),
				sha256 = createHash('sha256').update(body).digest('hex'),
				cmd = { alt: 'Private offering inquiry image.', bytes: body.length, sha256, contentType: 'image/png' }
			const intent = await r.createInquiryImageUploadIntent(f.c.s.id, randomUUID(), i.id, cmd)
			expect((await fetch(intent.url, { method: intent.method, headers: intent.headers, body: new Uint8Array(body) })).ok).toBe(true)
			await expect(r.completeInquiryImageUpload(f.stranger.s.id, intent.mediaId, { sha256 })).rejects.toThrow(AccessDeniedError)
			await r.completeInquiryImageUpload(f.c.s.id, intent.mediaId, { sha256 })
			let a = await r.db.mediaAsset.findUniqueOrThrow({ where: { id: intent.mediaId } })
			keys.push(a.uploadKey!, a.sealedKey!)
			await expect(
				r.inquiryCommand(f.c.s.id, randomUUID(), i.id, {
					action: 'message',
					expectedVersion: 1,
					text: 'Private details about the requested offering.',
					mediaIds: [a.id],
				}),
			).rejects.toThrow(AccessDeniedError)
			expect(await r.processQuarantinedMedia(a.id)).toMatchObject({ processed: true, state: 'needs_moderation' })
			a = await r.db.mediaAsset.findUniqueOrThrow({ where: { id: a.id } })
			keys.push(a.renditionKey!)
			expect((await r.readInquiryMediaQueue(f.a.s.id, f.v.p.id)).items.map((x) => x.id)).toContain(a.id)
			expect((await r.previewMediaForReview(f.a.s.id, a.id)).kind).toBe('inquiry_image')
			await r.reviewMedia(f.a.s.id, randomUUID(), a.id, {
				expectedVersion: a.version,
				decision: 'approve',
				note: 'Scanned private inquiry attachment is relevant and safe.',
			})
			await expect(r.readPublicMedia(a.id, 'image')).rejects.toThrow(AccessDeniedError)
			await expect(r.readInquiryImage(f.v.owner.s.id, a.id)).rejects.toThrow(AccessDeniedError)
			expect((await r.readInquiryImage(f.c.s.id, a.id)).contentType).toBe('image/jpeg')
			const other = await r.createListing(f.v.owner.s.id, randomUUID(), {
				kind: 'product',
				category: 'goods',
				title: 'Second offering',
				description: 'Second independent private inquiry scope.',
				priceCents: 1000,
			})
			await r.db.listing.update({ where: { id: other.id }, data: { state: 'published' } })
			const thread = await r.openInquiry(f.c.s.id, randomUUID(), other.id, { text: 'Can this second Product be collected at the Location?' })
			await expect(
				r.inquiryCommand(f.c.s.id, randomUUID(), thread.id, {
					action: 'message',
					expectedVersion: 1,
					text: 'Attempt to attach another offering private image.',
					mediaIds: [a.id],
				}),
			).rejects.toThrow(AccessDeniedError)
			await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, {
				action: 'message',
				expectedVersion: 1,
				text: 'Private details about the requested offering.',
				mediaIds: [a.id],
			})
			expect((await r.readInquiryImage(f.v.owner.s.id, a.id)).contentType).toBe('image/jpeg')
			await expect(r.readInquiryImage(f.stranger.s.id, a.id)).rejects.toThrow(AccessDeniedError)
			expect(JSON.stringify(await r.readPublicListing(f.v.p.id))).not.toContain(a.id)
			await r.inquiryCommand(f.a.s.id, randomUUID(), i.id, { action: 'moderate', expectedVersion: 2, state: 'restricted', reason })
			await expect(r.readInquiryImage(f.v.owner.s.id, a.id)).rejects.toThrow(AccessDeniedError)
			expect((await r.readInquiryImage(f.a.s.id, a.id)).contentType).toBe('image/jpeg')
		} finally {
			await Promise.all(keys.map((key) => store.deletePrivate(key)))
			await rm(dir, { recursive: true, force: true })
		}
	})
	test('preserves Product and Service saves/follows and permits owned removal after withdrawal', async () => {
		const f = await fixture(),
			service = await r.createListing(f.v.owner.s.id, randomUUID(), {
				kind: 'service',
				category: 'repair',
				title: 'Saved Service',
				description: 'Service offering for saved engagement proof.',
				priceCents: 1000,
				durationMinutes: 30,
			})
		await r.db.listing.update({ where: { id: service.id }, data: { state: 'published' } })
		await r.saveListing(f.c.s.id, f.v.p.id, true)
		await r.saveListing(f.c.s.id, service.id, true)
		await r.followVendor(f.c.s.id, f.v.v.id, true)
		expect((await r.readCustomerDiscoveryState(f.c.s.id)).savedListingIds.sort()).toEqual([f.v.p.id, service.id].sort())
		expect((await r.readCustomerDiscoveryState(f.stranger.s.id)).savedListingIds).toHaveLength(0)
		await r.db.listing.updateMany({ where: { id: { in: [f.v.p.id, service.id] } }, data: { state: 'unpublished' } })
		await r.db.vendor.update({ where: { id: f.v.v.id }, data: { publishedAt: null } })
		expect((await r.readCustomerDiscoveryState(f.c.s.id)).savedListingIds).toHaveLength(0)
		await expect(r.saveListing(f.c.s.id, f.v.p.id, true)).rejects.toThrow(AccessDeniedError)
		await r.saveListing(f.c.s.id, f.v.p.id, false)
		await r.saveListing(f.c.s.id, service.id, false)
		await r.followVendor(f.c.s.id, f.v.v.id, false)
		expect(await r.db.savedListing.count({ where: { userId: f.c.u.id } })).toBe(0)
		expect(await r.db.vendorFollow.count({ where: { userId: f.c.u.id } })).toBe(0)
	})
	test('concurrent same-version messages append once and audit failure rolls back state/history/outbox', async () => {
		const f = await fixture(),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' }),
			cmd = { action: 'message', expectedVersion: 1, text: 'The Product is available at the listed Shop.' }
		const results = await Promise.allSettled([
			r.inquiryCommand(f.c.s.id, randomUUID(), i.id, cmd),
			r.inquiryCommand(f.v.owner.s.id, randomUUID(), i.id, cmd),
		])
		expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
		const before = await r.readInquiry(f.c.s.id, i.id),
			events = await r.db.outboxEvent.count({ where: { type: 'InquiryRecorded' } }),
			name = 'inquiry_fail_' + randomUUID().replaceAll('-', '')
		await r.db.$executeRawUnsafe(
			`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='inquiry.message' THEN RAISE EXCEPTION 'Controlled inquiry audit failure'; END IF; RETURN NEW; END; $$`,
		)
		await r.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${name}()`)
		try {
			await expect(r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { ...cmd, expectedVersion: 2 })).rejects.toThrow()
			expect(await r.readInquiry(f.c.s.id, i.id)).toEqual(before)
			expect(await r.db.outboxEvent.count({ where: { type: 'InquiryRecorded' } })).toBe(events)
		} finally {
			await r.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON audit_logs`)
			await r.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
		}
		expect((await r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { ...cmd, expectedVersion: 2 })).version).toBe(3)
	})
	test('Vendor restriction suppresses public updates and new inquiries but preserves scoped history', async () => {
		const f = await fixture(),
			u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { text: 'The new Product collection is available from this Vendor.' }),
			i = await r.openInquiry(f.c.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })
		await r.vendorUpdateCommand(f.a.s.id, randomUUID(), u.id, { action: 'moderate', expectedVersion: 1, decision: 'publish', reason })
		await r.trustCommand(f.a.s.id, randomUUID(), f.v.v.id, {
			action: 'enforce',
			expectedVersion: 0,
			state: 'restricted',
			risk: 'standard',
			reason: 'Restrict prospective engagement during policy investigation.',
			evidence: [{ category: 'policy', statement: 'Scoped engagement policy evidence requires investigation.' }],
		})
		await expect(r.listPublicVendorUpdates(f.v.v.id)).rejects.toThrow(AccessDeniedError)
		expect((await r.listFollowedVendorUpdates(f.c.s.id)).updates).toHaveLength(0)
		await expect(r.openInquiry(f.stranger.s.id, randomUUID(), f.v.p.id, { text: 'Can this Product be collected at the listed Location?' })).rejects.toThrow(
			AccessDeniedError,
		)
		await expect(
			r.inquiryCommand(f.c.s.id, randomUUID(), i.id, { action: 'message', expectedVersion: 1, text: 'A message after the Vendor restriction.' }),
		).rejects.toThrow(AccessDeniedError)
		expect((await r.readInquiry(f.v.owner.s.id, i.id)).events).toHaveLength(1)
		expect((await r.readVendorUpdate(f.v.owner.s.id, u.id)).text).toBe(u.text)
	})
	test('former Vendor author cannot moderate their own update through a new Trust grant', async () => {
		const f = await fixture(),
			u = await r.submitVendorUpdate(f.v.owner.s.id, randomUUID(), f.v.v.id, { text: 'The new Product collection is available from this Vendor.' })
		await r.db.vendorMembership.update({ where: { id: f.v.m.id }, data: { revokedAt: new Date() } })
		await r.db.session.update({
			where: { id: f.v.owner.s.id },
			data: { activeVendorId: null, activeRole: null, mfaVerifiedAt: new Date(), recentAuthAt: new Date() },
		})
		await r.db.trustGrant.create({
			data: { userId: f.v.owner.u.id, workspaceId: f.v.owner.w.id, vendorWorkspaceIds: [f.v.v.workspaceId], expiresAt: new Date(Date.now() + 3600000) },
		})
		await expect(
			r.vendorUpdateCommand(f.v.owner.s.id, randomUUID(), u.id, { action: 'moderate', expectedVersion: 1, decision: 'publish', reason }),
		).rejects.toThrow(AccessDeniedError)
		expect((await r.readVendorUpdate(f.a.s.id, u.id)).state).toBe('pending')
	})
})

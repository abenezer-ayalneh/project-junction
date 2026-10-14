/* eslint-disable @typescript-eslint/no-non-null-assertion -- integration requires a loopback DATABASE_URL */
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { GoodsCustomerPickupReadSchema, type MixedCartSelection } from 'contracts'

import { AccessDeniedError } from './access.js'
import { LocalMixedPaymentAdapter, type MixedProviderEvent } from './local-mixed-payment.js'
import { S3MediaStore } from './media-store.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 verified reviews PostgreSQL', () => {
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

	async function fixture(completed = true) {
		const f = await paid()
		const line = await repository.db.goodsOrderLine.findFirstOrThrow({ where: { orderId: f.order.orderId } })
		if (completed) await goodsHandoff(f)
		return {
			...f,
			line,
			input: {
				target: { type: 'goods_line', lineId: line.id },
				qualityRating: 4,
				vendorRating: 5,
				text: 'The completed Product matches its description.',
			},
		}
	}
	async function trust(w: string) {
		const a = await customer()
		await repository.db.session.update({ where: { id: a.session.id }, data: { mfaVerifiedAt: now, recentAuthAt: now } })
		const grant = await repository.db.trustGrant.create({
			data: { userId: a.user.id, workspaceId: a.workspace.id, vendorWorkspaceIds: [w], expiresAt: new Date(now.getTime() + 3600000) },
		})
		return { ...a, grant }
	}
	test('requires exact completion and ownership; duplicate and concurrent entitlement stays once only', async () => {
		const f = await fixture(false),
			stranger = await customer()
		await expect(repository.submitReview(f.c.session.id, randomUUID(), f.input)).rejects.toThrow('Complete')
		await goodsHandoff(f)
		await expect(repository.submitReview(stranger.session.id, randomUUID(), f.input)).rejects.toThrow(AccessDeniedError)
		const results = await Promise.allSettled([
			repository.submitReview(f.c.session.id, randomUUID(), f.input),
			other.submitReview(f.c.session.id, randomUUID(), f.input),
		])
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		expect(await repository.db.verifiedReview.count({ where: { componentId: f.line.id } })).toBe(1)
	})
	test('pending is private; publication and reputation contain only moderated public dimensions', async () => {
		const f = await fixture(),
			t = await trust(f.v.vendor.workspaceId),
			r = await repository.submitReview(f.c.session.id, randomUUID(), f.input)
		expect((await repository.readPublicReviews(f.v.product.id)).reputation.count).toBe(0)
		await repository.reviewCommand(t.session.id, randomUUID(), r.id, {
			action: 'moderate',
			expectedVersion: 1,
			decision: 'publish',
			reason: 'Content complies with the review policy.',
		})
		const pub = await repository.readPublicReviews(f.v.product.id)
		expect(pub.reputation).toEqual({ count: 1, qualityRating: 4, vendorRating: 5 })
		expect(Object.keys(pub.reviews[0]).sort()).toEqual(
			['id', 'listingId', 'vendorId', 'qualityRating', 'vendorRating', 'text', 'mediaIds', 'verified'].sort(),
		)
	})
	test('moderation requires dedicated live scoped Trust and actual recent MFA', async () => {
		const f = await fixture(),
			t = await trust(f.v.vendor.workspaceId),
			r = await repository.submitReview(f.c.session.id, randomUUID(), f.input),
			cmd = { action: 'moderate', expectedVersion: 1, decision: 'publish', reason: 'Content complies with the review policy.' }
		await expect(repository.reviewCommand(f.v.owner.session.id, randomUUID(), r.id, cmd)).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: t.session.id }, data: { mfaVerifiedAt: null } })
		await expect(repository.reviewCommand(t.session.id, randomUUID(), r.id, cmd)).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: t.session.id }, data: { mfaVerifiedAt: now } })
		await repository.db.trustGrant.update({ where: { id: t.grant.id }, data: { revokedAt: now } })
		await expect(repository.reviewCommand(t.session.id, randomUUID(), r.id, cmd)).rejects.toThrow(AccessDeniedError)
	})
	test('report preserves publication until human decision; independent appeal restores without losing history', async () => {
		const f = await fixture(),
			a = await trust(f.v.vendor.workspaceId),
			b = await trust(f.v.vendor.workspaceId),
			r = await repository.submitReview(f.c.session.id, randomUUID(), f.input)
		const command = (s: string, action: string, version: number, decision?: string) =>
			repository.reviewCommand(s, randomUUID(), r.id, {
				action,
				expectedVersion: version,
				reason: 'Evidence considered under the review policy.',
				...(decision ? { decision } : {}),
			})
		await command(a.session.id, 'moderate', 1, 'publish')
		await command(f.v.owner.session.id, 'report', 2)
		expect((await repository.readPublicReviews(f.v.product.id)).reviews).toHaveLength(1)
		await command(a.session.id, 'moderate', 3, 'hide')
		expect((await repository.readPublicReviews(f.v.product.id)).reviews).toHaveLength(0)
		await command(f.c.session.id, 'appeal', 4)
		await expect(command(a.session.id, 'resolve_appeal', 5, 'publish')).rejects.toThrow('independent')
		const final = await command(b.session.id, 'resolve_appeal', 5, 'publish')
		expect(final.events).toHaveLength(6)
		expect(final.appealState).toBe('closed')
	})
	test('completed Booking feedback remains private from public and Vendor reads', async () => {
		const f = await paid()
		now = new Date('2026-10-12T09:15:00Z')
		const proof = await repository.readBookingAttendanceProof(f.c.session.id, f.booking.bookingId)
		await repository.confirmBookingAttendance(f.v.owner.session.id, randomUUID(), f.booking.bookingId, {
			expectedVersion: 1,
			method: 'code',
			proof: proof.code,
			confirmed: true,
		})
		const r = await repository.submitReview(f.c.session.id, randomUUID(), {
			target: { type: 'booking', bookingId: f.booking.bookingId },
			qualityRating: 5,
			vendorRating: 4,
			text: 'The completed Service matched its description.',
			staffFeedback: 'Private feedback about the assigned Staff.',
		})
		const a = await trust(f.v.vendor.workspaceId)
		await repository.reviewCommand(a.session.id, randomUUID(), r.id, {
			action: 'moderate',
			expectedVersion: 1,
			decision: 'publish',
			reason: 'Content complies with the review policy.',
		})
		expect((await repository.readReview(f.v.owner.session.id, r.id)).staffFeedback).toBeNull()
		expect(JSON.stringify(await repository.readPublicReviews(f.v.service.id))).not.toContain('Staff')
		expect((await repository.readReview(f.c.session.id, r.id)).staffFeedback).toContain('Staff')
	})
	test('rejects unscanned foreign media and Staff feedback on goods', async () => {
		const f = await fixture()
		await expect(repository.submitReview(f.c.session.id, randomUUID(), { ...f.input, mediaIds: [randomUUID()] })).rejects.toThrow(AccessDeniedError)
		await expect(
			repository.submitReview(f.c.session.id, randomUUID(), { ...f.input, staffFeedback: 'Private feedback on a goods component.' }),
		).rejects.toThrow('Booking')
	})
	test('same-key retry returns current history; revoked authority is checked before replay', async () => {
		const f = await fixture(),
			key = randomUUID(),
			r = await repository.submitReview(f.c.session.id, key, f.input),
			a = await trust(f.v.vendor.workspaceId)
		const k = randomUUID(),
			cmd = { action: 'moderate', expectedVersion: 1, decision: 'publish', reason: 'Content complies with the review policy.' }
		await repository.reviewCommand(a.session.id, k, r.id, cmd)
		expect(await repository.submitReview(f.c.session.id, key, f.input)).toMatchObject({ version: 2, replayed: true })
		await repository.db.trustGrant.update({ where: { id: a.grant.id }, data: { revokedAt: now } })
		await expect(repository.reviewCommand(a.session.id, k, r.id, cmd)).rejects.toThrow(AccessDeniedError)
	})
	test('immutable content and decision history resist update/delete and projection forgery', async () => {
		const f = await fixture(),
			r = await repository.submitReview(f.c.session.id, randomUUID(), f.input)
		await expect(repository.db.verifiedReview.update({ where: { id: r.id }, data: { text: 'Forged review content.' } })).rejects.toThrow()
		await expect(repository.db.reviewEvent.deleteMany({ where: { reviewId: r.id } })).rejects.toThrow()
		await expect(repository.db.verifiedReview.update({ where: { id: r.id }, data: { version: 2, state: 'published' } })).rejects.toThrow()
	})
	test('restriction suppresses public review without deleting private history', async () => {
		const f = await fixture(),
			a = await trust(f.v.vendor.workspaceId),
			r = await repository.submitReview(f.c.session.id, randomUUID(), f.input)
		await repository.reviewCommand(a.session.id, randomUUID(), r.id, {
			action: 'moderate',
			expectedVersion: 1,
			decision: 'publish',
			reason: 'Content complies with the review policy.',
		})
		await repository.trustCommand(a.session.id, randomUUID(), f.v.vendor.id, {
			action: 'enforce',
			expectedVersion: 0,
			state: 'restricted',
			risk: 'standard',
			reason: 'Restrict new commitments during review.',
			evidence: [{ category: 'policy', statement: 'Scoped policy breach under investigation.' }],
		})
		await expect(repository.readPublicReviews(f.v.product.id)).rejects.toThrow(AccessDeniedError)
		expect((await repository.readReview(f.c.session.id, r.id)).text).toBe(f.input.text)
	})
	test('review image upload, scan and moderation stay separate from catalog and revoke with review hiding', async () => {
		const f = await fixture(),
			a = await trust(f.v.vendor.workspaceId),
			store = S3MediaStore.fromEnvironment()
		if (!store || !['localhost', '127.0.0.1'].includes(new URL(process.env['MEDIA_S3_ENDPOINT']!).hostname))
			throw new Error('Review media requires configured loopback storage.')
		const dir = await mkdtemp(join(tmpdir(), 'junction-review-')),
			path = join(dir, 'review.png')
		const keys: string[] = []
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
				image = { alt: 'Product review image.', bytes: body.length, contentType: 'image/png', sha256 }
			const intent = await repository.createReviewImageUploadIntent(f.c.session.id, randomUUID(), f.input.target, image)
			expect((await fetch(intent.url, { method: intent.method, headers: intent.headers, body: new Uint8Array(body) })).ok).toBe(true)
			const stranger = await customer()
			await expect(repository.completeReviewImageUpload(stranger.session.id, intent.mediaId, { sha256 })).rejects.toThrow(AccessDeniedError)
			await repository.completeReviewImageUpload(f.c.session.id, intent.mediaId, { sha256 })
			let asset = await repository.db.mediaAsset.findUniqueOrThrow({ where: { id: intent.mediaId } })
			keys.push(asset.uploadKey!, asset.sealedKey!)
			await expect(repository.submitReview(f.c.session.id, randomUUID(), { ...f.input, mediaIds: [asset.id] })).rejects.toThrow(AccessDeniedError)
			expect(await repository.processQuarantinedMedia(asset.id)).toMatchObject({ processed: true, state: 'needs_moderation' })
			asset = await repository.db.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })
			keys.push(asset.renditionKey!)
			expect((await repository.readReviewMediaQueue(a.session.id)).items.map((r) => r.id)).toContain(asset.id)
			expect((await repository.previewMediaForReview(a.session.id, asset.id)).kind).toBe('review_image')
			await repository.reviewMedia(a.session.id, randomUUID(), asset.id, {
				expectedVersion: asset.version,
				decision: 'approve',
				note: 'Safe scanned Customer image under review policy.',
			})
			await expect(repository.readPublicMedia(asset.id, 'image')).rejects.toThrow(AccessDeniedError)
			const r = await repository.submitReview(f.c.session.id, randomUUID(), { ...f.input, mediaIds: [asset.id] })
			await repository.reviewCommand(a.session.id, randomUUID(), r.id, {
				action: 'moderate',
				expectedVersion: 1,
				decision: 'publish',
				reason: 'Safe eligible completed-component review.',
			})
			expect((await repository.readPublicMedia(asset.id, 'image')).contentType).toBe('image/jpeg')
			expect(JSON.stringify(await repository.readPublicListing(f.v.product.id))).not.toContain(asset.id)
			await repository.reviewCommand(a.session.id, randomUUID(), r.id, {
				action: 'moderate',
				expectedVersion: 2,
				decision: 'hide',
				reason: 'Evidence requires additional moderation review.',
			})
			await expect(repository.readPublicMedia(asset.id, 'image')).rejects.toThrow(AccessDeniedError)
		} finally {
			await Promise.all(keys.map((key) => store.deletePrivate(key)))
			await rm(dir, { recursive: true, force: true })
		}
	})
	test('failed audit boundary rolls back review and entitlement together', async () => {
		const f = await fixture()
		const name = 'review_fail_' + randomUUID().replaceAll('-', '')
		await repository.db.$executeRawUnsafe(
			`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='review.submit' THEN RAISE EXCEPTION 'Controlled review failure'; END IF; RETURN NEW; END; $$`,
		)
		await repository.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${name}()`)
		try {
			await expect(repository.submitReview(f.c.session.id, randomUUID(), f.input)).rejects.toThrow()
			expect(await repository.db.verifiedReview.count({ where: { componentId: f.line.id } })).toBe(0)
		} finally {
			await repository.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON audit_logs`)
			await repository.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
		}
		expect((await repository.submitReview(f.c.session.id, randomUUID(), f.input)).version).toBe(1)
	})
})

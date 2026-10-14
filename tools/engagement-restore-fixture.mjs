import { randomUUID } from 'node:crypto'
import { PostgresFoundation } from '../libs/platform-core/dist/lib/postgres-foundation.js'
export async function createEngagementRestoreFixture(url, ids) {
	const parsed = new URL(url)
	if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || !parsed.searchParams.get('schema')?.startsWith('phase00_restore_'))
		throw new Error('Engagement restoration requires its disposable loopback schema.')
	const r = new PostgresFoundation(url)
	try {
		const review = await r.db.verifiedReview.findFirstOrThrow(),
			session = await r.db.session.findFirstOrThrow({ where: { userId: review.customerId, workspaceId: review.customerWorkspaceId } })
		const u = await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() } }),
			w = await r.db.workspace.create({ data: { kind: 'real' } }),
			s = await r.db.session.create({
				data: { userId: u.id, workspaceId: w.id, expiresAt: new Date(Date.now() + 3600000), mfaVerifiedAt: new Date(), recentAuthAt: new Date() },
			})
		await r.db.trustGrant.create({
			data: { userId: u.id, workspaceId: w.id, vendorWorkspaceIds: [review.vendorWorkspaceId], expiresAt: new Date(Date.now() + 3600000) },
		})
		const update = await r.submitVendorUpdate(ids.session, randomUUID(), ids.vendor, {
			listingId: review.listingId,
			text: 'Disposable Vendor update for immutable restoration evidence.',
		})
		await r.vendorUpdateCommand(s.id, randomUUID(), update.id, {
			action: 'moderate',
			expectedVersion: 1,
			decision: 'publish',
			reason: 'Disposable scoped human moderation restoration evidence.',
		})
		const inquiry = await r.openInquiry(session.id, randomUUID(), review.listingId, {
			text: 'Private offering question for immutable restoration evidence.',
		})
		await r.inquiryCommand(ids.session, randomUUID(), inquiry.id, {
			action: 'message',
			expectedVersion: 1,
			text: 'Private Vendor reply for immutable restoration evidence.',
		})
		await r.inquiryCommand(session.id, randomUUID(), inquiry.id, {
			action: 'block',
			expectedVersion: 2,
			blocked: true,
			reason: 'Preserve participant blocking through restoration evidence.',
		})
		await r.db.mediaAsset.create({
			data: {
				listingId: review.listingId,
				inquiryId: inquiry.id,
				uploaderId: review.customerId,
				kind: 'inquiry_image',
				state: 'quarantined',
				contentType: 'image/png',
				description: 'Private quarantine metadata restoration fixture.',
			},
		})
		await r.createSavedSearch(session.id, randomUUID(), {
			filters: { kind: 'product', q: 'restore', minPriceCents: 100, maxPriceCents: 10000, sort: 'price_asc' },
		})
	} finally {
		await r.close()
	}
}

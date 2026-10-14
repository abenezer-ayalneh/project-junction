import { randomBytes, randomUUID } from 'node:crypto'
import { PostgresFoundation } from '../libs/platform-core/dist/lib/postgres-foundation.js'
/** Build a completed disposable component through commerce and handoff authority. */
export async function createReviewRestoreFixture(url, ids) {
	if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname) || !new URL(url).searchParams.get('schema')?.startsWith('phase00_restore_'))
		throw new Error('Review restoration fixture requires its disposable loopback schema.')
	process.env.JUNCTION_GOODS_HANDOFF_SECRET ??= randomBytes(32).toString('hex')
	const r = new PostgresFoundation(url)
	try {
		await r.db.vendor.update({
			where: { id: ids.vendor },
			data: { applicationState: 'approved', publishedAt: new Date(), publicSlug: randomUUID(), displayName: 'Restore Vendor' },
		})
		await r.db.location.update({ where: { id: ids.location }, data: { label: 'Restore shop', city: 'Test city' } })
		await r.db.vendorMembership.create({ data: { vendorId: ids.vendor, userId: ids.user, role: 'vendor_owner', locationIds: [ids.location] } })
		const product = await r.createListing(ids.session, randomUUID(), {
			kind: 'product',
			category: 'goods',
			title: 'Restore review Product',
			description: 'Disposable completed-component restore fixture.',
			priceCents: 1000,
		})
		await r.db.listing.update({ where: { id: product.id }, data: { state: 'published' } })
		await r.createInventoryMovement(ids.session, randomUUID(), { listingId: product.id, locationId: ids.location, reason: 'received', quantityDelta: 2 })
		await r.configureGoodsLocation(ids.session, randomUUID(), ids.location, {
			expectedVersion: 0,
			configuration: { pickupEnabled: true, returnTemplate: 'standard', deliveryZones: [] },
		})
		const w = await r.db.workspace.create({ data: { kind: 'real' } }),
			u = await r.db.user.create({ data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() } }),
			s = await r.db.session.create({ data: { userId: u.id, workspaceId: w.id, expiresAt: new Date(Date.now() + 3600000) } })
		const q = await r.createGoodsQuote(s.id, randomUUID(), {
				groups: [
					{ vendorId: ids.vendor, locationId: ids.location, fulfillment: { method: 'pickup' }, lines: [{ listingId: product.id, quantity: 1 }] },
				],
			}),
			h = await r.createGoodsHold(s.id, randomUUID(), { quoteId: q.quoteId }),
			p = await r.startGoodsPayment(s.id, randomUUID(), { holdId: h.holdId })
		await r.recordLocalGoodsPaymentResult(s.id, randomUUID(), p.paymentId, { outcome: 'succeeded' })
		await r.reconcileGoodsPayments()
		const result = await r.readGoodsPayment(s.id, p.paymentId),
			purchase = await r.readGoodsPurchase(s.id, result.purchaseId),
			order = purchase.orders[0]
		const f = await r.readGoodsFulfillment(ids.session, order.orderId)
		await r.prepareGoodsFulfillment(ids.session, randomUUID(), f.fulfillmentId)
		await r.readyGoodsPickup(ids.session, randomUUID(), f.fulfillmentId)
		const proof = await r.readGoodsFulfillment(s.id, order.orderId, true)
		await r.collectGoodsPickup(ids.session, randomUUID(), f.fulfillmentId, { proof: { method: 'code', code: proof.collectionProof.code } })
		return await r.submitReview(s.id, randomUUID(), {
			target: { type: 'goods_line', lineId: order.lines[0].lineId },
			qualityRating: 4,
			vendorRating: 5,
			text: 'Disposable completed Product review for restoration proof.',
		})
	} finally {
		await r.close()
	}
}

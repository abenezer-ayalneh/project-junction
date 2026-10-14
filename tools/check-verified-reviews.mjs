import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { LocalMixedPaymentAdapter } from '../libs/platform-core/dist/lib/local-mixed-payment.js'
import { PostgresFoundation } from '../libs/platform-core/dist/lib/postgres-foundation.js'

export async function checkVerifiedReviews({ repository, identity, request, owner, vendor, location, product, secret, origin }) {
	const buyer = await identity(),
		stranger = await identity(),
		operator = await identity(),
		adapter = new LocalMixedPaymentAdapter(secret)
	const repo = new PostgresFoundation(process.env.DATABASE_URL, undefined, undefined, undefined, undefined, () => new Date(), undefined, undefined, adapter)
	try {
		const cart = await repo.writeMixedCart(buyer.session.id, randomUUID(), {
			expectedVersion: 0,
			selection: {
				goodsGroups: [
					{
						vendorId: vendor.id,
						locationId: location.id,
						fulfillment: { method: 'pickup' },
						lines: [{ listingId: product.id, quantity: 1, expectedUnitPriceCents: 1000 }],
					},
				],
				bookings: [],
			},
		})
		const quote = await repo.createMixedQuote(buyer.session.id, randomUUID(), { cartId: cart.cartId, expectedVersion: cart.version }),
			hold = await repo.createMixedHold(buyer.session.id, randomUUID(), { quoteId: quote.quoteId }),
			payment = await repo.startMixedPayment(buyer.session.id, randomUUID(), { holdId: hold.holdId })
		const p = await repo.db.mixedPaymentAttempt.findUniqueOrThrow({ where: { id: payment.paymentId } })
		const raw = Buffer.from(
			JSON.stringify({
				eventId: randomUUID(),
				paymentId: p.id,
				workspaceId: p.workspaceId,
				reference: p.providerReference,
				merchant: 'junction',
				environment: 'local-controlled',
				amount: { minorUnits: Number(p.amountMinorUnits), currency: 'ETB' },
				outcome: 'succeeded',
				occurredAt: new Date().toISOString(),
			}),
		)
		await repo.receiveMixedPaymentWebhook(raw, adapter.sign(raw, new Date()))
		const paid = await repo.readMixedPayment(buyer.session.id, p.id),
			purchase = await repo.readMixedPurchase(buyer.session.id, paid.purchaseId),
			line = purchase.orders[0].lines[0]

		const initial = await request(buyer, `/customer/purchases/${purchase.purchaseId}/aftercare`)
		assert.equal(initial.status, 200)
		assert.match(initial.cacheControl, /no-store/)
		assert.equal(initial.body.orders[0].lines[0].canReview, false)
		assert.equal((await request(stranger, `/customer/purchases/${purchase.purchaseId}/aftercare`)).status, 403)
		const input = {
			target: { type: 'goods_line', lineId: line.lineId },
			qualityRating: 4,
			vendorRating: 5,
			text: 'The completed Product matches its description.',
		}
		assert.equal((await request(buyer, '/reviews', 'POST', input)).status, 409)
		const fulfillment = await repo.readGoodsFulfillment(owner.session.id, purchase.orders[0].orderId)
		await repo.prepareGoodsFulfillment(owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		await repo.readyGoodsPickup(owner.session.id, randomUUID(), fulfillment.fulfillmentId)
		const ready = await repo.readGoodsFulfillment(buyer.session.id, purchase.orders[0].orderId, true)
		await repo.collectGoodsPickup(owner.session.id, randomUUID(), fulfillment.fulfillmentId, {
			proof: { method: 'code', code: ready.collectionProof.code },
		})
		assert.equal((await request(stranger, '/reviews', 'POST', input)).status, 403)
		if (process.env.AFTERCARE_BROWSER_CHECK === '1') {
			const { checkPurchaseAftercareBrowser } = await import('./check-purchase-aftercare-browser.mjs')
			await checkPurchaseAftercareBrowser({ origin, buyer, stranger, purchase, product, vendor, published: false })
		}
		const key = randomUUID(),
			created = await request(buyer, '/reviews', 'POST', input, key)
		assert.equal(created.status, 201, JSON.stringify(created.body))
		assert.match(created.cacheControl, /no-store/)
		const id = created.body.id
		assert.equal((await request(buyer, '/reviews', 'POST', input, key)).body.replayed, true)
		assert.equal((await request(stranger, `/reviews/${id}`)).status, 403)
		assert.equal((await request(undefined, `/listings/${product.id}/reviews`)).body.reputation.count, 0)
		const grant = await repository.db.trustGrant.create({
			data: {
				userId: operator.user.id,
				workspaceId: operator.workspace.id,
				vendorWorkspaceIds: [vendor.workspaceId],
				expiresAt: new Date(Date.now() + 3600000),
			},
		})
		const currentAftercare = await request(buyer, `/customer/purchases/${purchase.purchaseId}/aftercare`)
		assert.equal(currentAftercare.body.orders[0].lines[0].canReview, false)
		assert.equal(currentAftercare.body.orders[0].lines[0].reviewId, id)
		const command = { action: 'moderate', expectedVersion: 1, decision: 'publish', reason: 'Review follows the completed-component policy.' }
		assert.equal((await request(operator, `/reviews/${id}/commands`, 'POST', command)).status, 403)
		await repository.db.session.update({ where: { id: operator.session.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		const publish = await request(operator, `/reviews/${id}/commands`, 'POST', command)
		assert.equal(publish.status, 201, JSON.stringify(publish.body))
		const pub = await request(undefined, `/listings/${product.id}/reviews`)
		assert.match(pub.cacheControl, /no-store/)
		assert.equal(pub.body.reputation.count, 1)
		assert.equal(pub.body.reviews[0].verified, true)
		assert.equal('staffFeedback' in pub.body.reviews[0], false)
		if (process.env.AFTERCARE_BROWSER_CHECK === '1') {
			const { checkPurchaseAftercareBrowser } = await import('./check-purchase-aftercare-browser.mjs')
			await checkPurchaseAftercareBrowser({ origin, buyer, stranger, purchase, product, vendor, published: true })
		}
		assert.ok((await request(operator, '/reviews')).body.reviews.some((r) => r.id === id))
		await repository.db.trustGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } })
		assert.equal((await request(operator, `/reviews/${id}`)).status, 403)
		console.log(
			'Built signed-cookie verified reviews HTTP passed: exact completion, ownership, pending visibility, separate ratings, scoped actual-MFA moderation, current replay, private history and revoked grants.',
		)
	} finally {
		await repo.close()
	}
}

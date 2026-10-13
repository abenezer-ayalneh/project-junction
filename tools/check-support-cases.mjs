import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'

import { LocalMixedPaymentAdapter } from '../libs/platform-core/dist/lib/local-mixed-payment.js'
import { PostgresFoundation } from '../libs/platform-core/dist/lib/postgres-foundation.js'

export async function checkSupportCases({ repository, identity, request, owner, vendor, location, product, secret }) {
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
		const input = {
				kind: 'support',
				target: { type: 'goods_line', lineId: line.lineId, quantity: 1 },
				reason: 'Assistance with this purchased component.',
				evidence: [{ category: 'customer_statement', statement: 'Private evidence about this exact purchased component.' }],
			},
			key = randomUUID()
		assert.equal((await request(undefined, '/cases', 'POST', input)).status, 403)
		assert.equal((await request(stranger, '/cases', 'POST', input)).status, 403)
		assert.equal((await request(stranger, '/cases', 'POST', { ...input, target: { ...input.target, quantity: 999 } })).status, 403)
		assert.equal((await request(buyer, '/cases', 'POST', { ...input, evidence: [] })).status, 400)
		const opened = await request(buyer, '/cases', 'POST', input, key)
		assert.equal(opened.status, 201, JSON.stringify(opened.body))
		assert.match(opened.cacheControl, /no-store/)
		const id = opened.body.id
		assert.equal((await request(buyer, '/cases', 'POST', input, key)).body.replayed, true)
		assert.equal((await request(buyer, '/cases', 'POST', { ...input, reason: 'A changed reason must conflict on replay.' }, key)).status, 409)
		assert.equal((await request(owner, `/cases/${id}`)).status, 200)
		assert.equal((await request(stranger, `/cases/${id}`)).status, 403)
		assert.deepEqual((await request(stranger, '/cases')).body.cases, [])
		assert.equal(
			(
				await request(owner, `/cases/${id}/events`, 'POST', {
					action: 'message',
					expectedVersion: 1,
					statement: 'Scoped private Vendor response.',
					evidence: [],
				})
			).status,
			201,
		)
		const triage = { action: 'triage', expectedVersion: 2, state: 'in_review', reason: 'Review the case evidence and policy.' }
		assert.equal((await request(buyer, `/cases/${id}/events`, 'POST', triage)).status, 403)
		const env = {
			...process.env,
			JUNCTION_RUNTIME_MODE: 'local',
			LOCAL_SUPPORT_EMAIL: operator.user.email,
			LOCAL_SUPPORT_WORKSPACE_ID: operator.workspace.id,
			LOCAL_SUPPORT_VENDOR_WORKSPACE_IDS: owner.workspace.id,
			LOCAL_SUPPORT_EXPIRES_AT: new Date(Date.now() + 3600000).toISOString(),
			LOCAL_OPERATOR_LABEL: 'Disposable C01 HTTP verifier',
			LOCAL_SUPPORT_REASON: 'Scoped case verification',
		}
		const cli = (action) => {
			const r = spawnSync(process.execPath, ['tools/manage-local-support.mjs', action], { env, encoding: 'utf8' })
			assert.equal(r.status, 0, r.stderr)
		}
		cli('grant')
		assert.equal((await request(operator, `/cases/${id}/events`, 'POST', triage)).status, 403)
		await repository.db.session.update({ where: { id: operator.session.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		const result = await request(operator, `/cases/${id}/events`, 'POST', triage)
		assert.equal(result.status, 201, JSON.stringify(result.body))
		assert.equal(result.body.version, 3)
		assert.ok((await request(operator, '/cases')).body.cases.some((c) => c.id === id))
		cli('revoke')
		assert.equal((await request(operator, `/cases/${id}`)).status, 403)
		assert.equal(await repository.db.auditLog.count({ where: { workspaceId: operator.workspace.id, action: 'platform.support-granted' } }), 1)
		assert.equal(await repository.db.auditLog.count({ where: { workspaceId: operator.workspace.id, action: 'platform.support-revoked' } }), 1)
		console.log(
			'Built local case HTTP smoke passed: signed-cookie participants, private no-store evidence, intake replay, scoped lists, communication, fresh-MFA triage, audited Support grant/revocation and cross-owner denial.',
		)
	} finally {
		await repo.close()
	}
}

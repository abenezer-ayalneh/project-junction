import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'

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

export async function checkCaseOperations({ repository, identity, request, owner, vendor, location, product, secret }) {
	const buyer = await identity(),
		maker = await identity(),
		checker = await identity(),
		outsider = await identity()
	const adapter = new LocalMixedPaymentAdapter(secret)
	const repo = new PostgresFoundation(process.env.DATABASE_URL, undefined, undefined, undefined, undefined, () => new Date(), undefined, undefined, adapter)
	const grants = []
	let worker, done
	try {
		for (const actor of [maker, checker]) {
			const env = {
				...process.env,
				JUNCTION_RUNTIME_MODE: 'local',
				LOCAL_FINANCE_EMAIL: actor.user.email,
				LOCAL_FINANCE_WORKSPACE_ID: actor.workspace.id,
				LOCAL_FINANCE_SETTLEMENT_WORKSPACE_IDS: owner.workspace.id,
				LOCAL_FINANCE_EXPIRES_AT: new Date(Date.now() + 3600000).toISOString(),
				LOCAL_OPERATOR_LABEL: 'Disposable C02 HTTP verifier',
				LOCAL_FINANCE_REASON: 'Exact scoped case financial decision proof',
			}
			const r = spawnSync(process.execPath, ['tools/manage-local-finance.mjs', 'grant'], { env, encoding: 'utf8' })
			assert.equal(r.status, 0, r.stderr)
			grants.push(env)
			await repository.db.session.update({ where: { id: actor.session.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		}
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
			pay = await repo.startMixedPayment(buyer.session.id, randomUUID(), { holdId: hold.holdId }),
			p = await repo.db.mixedPaymentAttempt.findUniqueOrThrow({ where: { id: pay.paymentId } })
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
			order = purchase.orders[0],
			line = order.lines[0]
		const f = await repo.readGoodsFulfillment(owner.session.id, order.orderId)
		await repo.prepareGoodsFulfillment(owner.session.id, randomUUID(), f.fulfillmentId)
		await repo.readyGoodsPickup(owner.session.id, randomUUID(), f.fulfillmentId)
		const handoff = await repo.readGoodsFulfillment(buyer.session.id, order.orderId, true)
		await repo.collectGoodsPickup(owner.session.id, randomUUID(), f.fulfillmentId, { proof: { method: 'code', code: handoff.collectionProof.code } })
		const evidence = [{ category: 'customer_statement', statement: 'Received Product differs from the original purchased description.' }]
		const c = await request(buyer, '/cases', 'POST', {
			kind: 'dispute',
			target: { type: 'goods_line', lineId: line.lineId, quantity: 1 },
			reason: 'Review this exact purchased Product component.',
			evidence,
		})
		assert.equal(c.status, 201, JSON.stringify(c.body))
		const path = `/cases/${c.body.id}/resolution`,
			body = {
				action: 'propose',
				expectedVersion: 1,
				outcome: { kind: 'partial_refund', numerator: 1, denominator: 2 },
				basis: 'material_misdescription',
				reason: 'Original policy and participant evidence reviewed.',
				evidence,
			}
		assert.equal((await request(buyer, path, 'POST', body)).status, 403)
		assert.equal((await request(owner, path, 'POST', body)).status, 403)
		assert.equal((await request(outsider, `/cases/${c.body.id}/operations`)).status, 403)
		const proposal = await request(maker, path, 'POST', body)
		assert.equal(proposal.status, 201, JSON.stringify(proposal.body))
		assert.match(proposal.cacheControl, /no-store/)
		const op = proposal.body.operations.find((o) => o.kind === 'proposal'),
			check = {
				action: 'approve',
				expectedVersion: proposal.body.case.version,
				proposalId: op.id,
				reason: 'Independent exact half-value funding review.',
			},
			key = randomUUID()
		assert.equal((await request(maker, path, 'POST', check)).status, 403)
		const approved = await request(checker, path, 'POST', check, key)
		assert.equal(approved.status, 201, JSON.stringify(approved.body))
		assert.equal(approved.body.case.state, 'refund_pending')
		assert.equal(approved.body.refund.amountMinorUnits, 500)
		worker = spawn(process.execPath, ['apps/worker/dist/main.js'], {
			env: {
				...process.env,
				JUNCTION_RUNTIME_MODE: 'local',
				FOUNDATION_STORAGE: 'postgresql',
				JUNCTION_MIXED_PAYMENT_WEBHOOK_SECRET: secret,
				LOG_LEVEL: 'error',
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		done = once(worker, 'close')
		let closed = false
		for (let i = 0; i < 150; i++) {
			const status = await request(buyer, `/cases/${c.body.id}/operations`)
			if (status.body.case.state === 'closed') {
				closed = true
				break
			}
			if (worker.exitCode !== null) break
			await new Promise((r) => setTimeout(r, 100))
		}
		assert.ok(closed, 'Actual local worker did not verify and close the case refund.')
		const replay = await request(checker, path, 'POST', check, key)
		assert.equal(replay.body.replayed, true)
		assert.equal(replay.body.case.state, 'closed')
		assert.equal((await request(checker, path, 'POST', check)).status, 409)
		assert.equal(await repository.db.caseRefund.count({ where: { operation: { caseId: c.body.id } } }), 1)
		console.log(
			'Built local C02 case HTTP/actual worker passed: signed-cookie owner/Finance isolation, recent MFA, distinct approval, original partial funding, pending recovery, exact once-only closure and replay.',
		)
	} finally {
		if (worker && worker.exitCode === null) {
			worker.kill('SIGTERM')
			const timer = setTimeout(() => worker.kill('SIGKILL'), 5000)
			try {
				await done
			} finally {
				clearTimeout(timer)
			}
		}
		for (const env of grants) {
			const r = spawnSync(process.execPath, ['tools/manage-local-finance.mjs', 'revoke'], { env, encoding: 'utf8' })
			assert.equal(r.status, 0, r.stderr)
		}
		await repo.close()
	}
}

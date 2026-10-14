import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export async function checkTrustEnforcement({ repository, identity, request, owner, vendor, product, finance }) {
	const actors = await Promise.all(Array.from({ length: 4 }, () => identity())),
		stranger = await identity()
	const evidence = [{ category: 'policy', statement: 'Controlled evidence for restricted Vendor obligations.' }]
	const path = `/trust/vendors/${vendor.id}`,
		command = {
			action: 'enforce',
			expectedVersion: 0,
			state: 'suspended',
			risk: 'high',
			reason: 'Scoped evidence supports prospective restriction.',
			evidence,
		}
	const cli = (actor, action) => {
		const result = spawnSync(process.execPath, ['tools/manage-local-trust.mjs', action], {
			encoding: 'utf8',
			env: {
				...process.env,
				JUNCTION_RUNTIME_MODE: 'local',
				LOCAL_TRUST_EMAIL: actor.user.email,
				LOCAL_TRUST_WORKSPACE_ID: actor.workspace.id,
				LOCAL_TRUST_VENDOR_WORKSPACE_IDS: vendor.workspaceId,
				LOCAL_TRUST_EXPIRES_AT: new Date(Date.now() + 3600000).toISOString(),
				LOCAL_OPERATOR_LABEL: 'Disposable C03 HTTP verifier',
				LOCAL_TRUST_REASON: 'Restricted enforcement and independent appeal proof',
			},
		})
		assert.equal(result.status, 0, result.stderr)
	}
	try {
		for (const actor of actors) cli(actor, 'grant')
		assert.equal((await request(undefined, path)).status, 403)
		assert.equal((await request(stranger, path)).status, 403)
		assert.equal((await request(finance, path + '/commands', 'POST', command)).status, 403)
		assert.equal((await request(owner, path + '/commands', 'POST', command)).status, 403)
		assert.equal((await request(actors[0], path + '/commands', 'POST', command)).status, 403)
		for (const actor of actors)
			await repository.db.session.update({ where: { id: actor.session.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
		assert.equal((await request(actors[0], path + '/commands', 'POST', { ...command, evidence: [] })).status, 400)
		const key = randomUUID(),
			p = await request(actors[0], path + '/commands', 'POST', command, key)
		assert.equal(p.status, 201, JSON.stringify(p.body))
		assert.equal(p.body.state, null)
		const check = {
			action: 'check',
			expectedVersion: 1,
			proposalId: p.body.events[0].id,
			decision: 'approve',
			reason: 'Distinct evidence and policy approval.',
		}
		assert.equal((await request(actors[0], path + '/commands', 'POST', check)).status, 403)
		const restricted = await request(actors[1], path + '/commands', 'POST', check)
		assert.equal(restricted.status, 201, JSON.stringify(restricted.body))
		assert.equal(restricted.body.state, 'suspended')
		const read = await request(owner, path)
		assert.equal(read.status, 200)
		assert.match(read.cacheControl, /no-store/)
		assert.equal(read.body.events[0].policyId, 'POL-TRUST-001')
		const listing = await request(owner, '/listings', 'POST', {
			kind: 'product',
			category: 'goods',
			title: 'Blocked commitment',
			description: 'Blocked prospective listing.',
			priceCents: 100,
		})
		assert.equal(listing.status, 403)
		assert.equal((await repository.db.vendor.findUniqueOrThrow({ where: { id: vendor.id } })).publishedAt, null)
		assert.equal(
			(await repository.browsePublicListings({ limit: 100 })).items.some((l) => l.id === product.id),
			false,
		)
		const appeal = { action: 'appeal', expectedVersion: 2, reason: 'Affected Owner submits independent appeal evidence.', evidence }
		assert.equal((await request(stranger, path + '/commands', 'POST', appeal)).status, 403)
		assert.equal((await request(owner, path + '/commands', 'POST', appeal)).status, 201)
		const resolution = {
			action: 'resolve_appeal',
			expectedVersion: 3,
			outcome: 'reinstated',
			reason: 'Independent policy and appeal review supports reinstatement.',
			evidence,
		}
		assert.equal((await request(actors[0], path + '/commands', 'POST', resolution)).status, 403)
		const resolve = await request(actors[2], path + '/commands', 'POST', resolution)
		assert.equal(resolve.status, 201, JSON.stringify(resolve.body))
		const approval = {
			action: 'check',
			expectedVersion: 4,
			proposalId: resolve.body.events[3].id,
			decision: 'approve',
			reason: 'Independent second reviewer accepts appeal outcome.',
		}
		assert.equal((await request(actors[1], path + '/commands', 'POST', approval)).status, 403)
		const result = await request(actors[3], path + '/commands', 'POST', approval)
		assert.equal(result.status, 201, JSON.stringify(result.body))
		assert.equal(result.body.state, 'reinstated')
		assert.equal((await request(actors[0], path + '/commands', 'POST', command, key)).body.version, 5)
		cli(actors[0], 'revoke')
		assert.equal((await request(actors[0], path + '/commands', 'POST', command, key)).status, 403)
		assert.equal(await repository.db.auditLog.count({ where: { workspaceId: actors[0].workspace.id, action: 'platform.trust-granted' } }), 1)
		assert.equal(await repository.db.auditLog.count({ where: { workspaceId: actors[0].workspace.id, action: 'platform.trust-revoked' } }), 1)
		const standard = await request(actors[2], path + '/commands', 'POST', { ...command, expectedVersion: 5, risk: 'standard', state: 'restricted' })
		assert.equal(standard.status, 201, JSON.stringify(standard.body))
		assert.equal(standard.body.postActionReviewRequired, true)
		const review = { action: 'post_review', expectedVersion: 6, reason: 'Distinct post-action review checks evidence and proportionality.', evidence }
		assert.equal((await request(actors[2], path + '/commands', 'POST', review)).status, 403)
		const reviewed = await request(actors[3], path + '/commands', 'POST', review)
		assert.equal(reviewed.status, 201, JSON.stringify(reviewed.body))
		assert.equal(reviewed.body.postActionReviewRequired, false)

		assert.equal(await repository.db.trustEvent.count({ where: { vendorId: vendor.id } }), 7)
		console.log(
			'Built local Trust HTTP passed: signed cookies, private history, actual recent MFA, scoped audited CLI authority, high-risk distinct approval, independent checked appeal, distinct post-action review and revoked replay denial.',
		)
	} finally {
		for (const actor of actors) cli(actor, 'revoke')
	}
}

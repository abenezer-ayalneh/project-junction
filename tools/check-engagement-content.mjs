import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
export async function checkEngagementContent({ repository, identity, request, owner, vendor, product, service }) {
	const buyer = await identity(),
		stranger = await identity(),
		a = await identity(),
		b = await identity()
	await repository.db.session.update({ where: { id: buyer.session.id }, data: { workspaceId: vendor.workspaceId } })
	buyer.workspace = owner.workspace
	const reason = 'Evidence reviewed under scoped engagement policy.'
	const search = await request(buyer, '/customer/saved-searches', 'POST', { filters: { kind: 'service', q: 'repair', sort: 'price_asc' } })
	assert.equal(search.status, 201, JSON.stringify(search.body))
	assert.match(search.cacheControl, /no-store/)
	assert.equal((await request(stranger, `/customer/saved-searches/${search.body.id}/remove`, 'POST')).status, 403)
	assert.equal((await request(buyer, `/customer/saved-searches/${search.body.id}/remove`, 'POST')).status, 201)
	for (const id of [product.id, service.id]) assert.equal((await request(buyer, `/listings/${id}/save`, 'POST', { saved: true })).status, 201)
	assert.equal((await request(buyer, `/listings/${product.id}/save`, 'POST', { saved: 'false' })).status, 400)
	assert.equal((await request(buyer, `/vendors/${vendor.id}/follow`, 'POST', { following: true })).status, 201)
	const pending = await request(owner, `/vendors/${vendor.id}/updates`, 'POST', {
		listingId: product.id,
		text: 'The new Product collection is available at this Vendor.',
	})
	assert.equal(pending.status, 201, JSON.stringify(pending.body))
	const updateId = pending.body.id
	assert.equal((await request(undefined, `/vendors/${vendor.id}/updates`)).body.updates.length, 0)
	for (const actor of [a, b]) {
		await repository.db.trustGrant.create({
			data: {
				userId: actor.user.id,
				workspaceId: actor.workspace.id,
				vendorWorkspaceIds: [vendor.workspaceId],
				expiresAt: new Date(Date.now() + 3600000),
			},
		})
		await repository.db.session.update({ where: { id: actor.session.id }, data: { mfaVerifiedAt: new Date(), recentAuthAt: new Date() } })
	}
	const publish = await request(a, `/vendor-updates/${updateId}/commands`, 'POST', { action: 'moderate', expectedVersion: 1, decision: 'publish', reason })
	assert.equal(publish.status, 201, JSON.stringify(publish.body))
	assert.equal((await request(buyer, '/customer/followed-updates')).body.updates[0].id, updateId)
	const report = await request(buyer, `/vendor-updates/${updateId}/commands`, 'POST', { action: 'report', expectedVersion: 2, reason })
	assert.equal(report.status, 201)
	assert.equal('events' in report.body, false)
	const input = { text: 'Can the Product be collected from the listed Location?' },
		key = randomUUID(),
		opened = await request(buyer, `/listings/${product.id}/inquiries`, 'POST', input, key)
	assert.equal(opened.status, 201, JSON.stringify(opened.body))
	assert.match(opened.cacheControl, /no-store/)
	const id = opened.body.id
	assert.equal((await request(buyer, `/listings/${product.id}/inquiries`, 'POST', input, key)).body.replayed, true)
	assert.equal((await request(undefined, `/inquiries/${id}`)).status, 403)
	assert.equal((await request(stranger, `/inquiries/${id}`)).status, 403)
	assert.equal((await request(stranger, `/listings/${product.id}/inquiries`)).body.inquiries.length, 0)
	assert.equal((await request(buyer, '/inquiries')).status, 404)
	assert.equal((await request(undefined, `/listings/${product.id}/inquiries`)).status, 403)
	assert.equal(
		(
			await request(owner, `/inquiries/${id}/commands`, 'POST', {
				action: 'message',
				expectedVersion: 1,
				text: 'The Product is available for collection from this Shop.',
			})
		).status,
		201,
	)
	assert.equal((await request(buyer, `/inquiries/${id}/commands`, 'POST', { action: 'block', expectedVersion: 2, blocked: true, reason })).status, 201)
	assert.equal(
		(await request(owner, `/inquiries/${id}/commands`, 'POST', { action: 'message', expectedVersion: 3, text: 'A new message after the Customer block.' }))
			.status,
		409,
	)
	assert.equal((await request(buyer, `/inquiries/${id}/commands`, 'POST', { action: 'block', expectedVersion: 3, blocked: false, reason })).status, 201)
	assert.equal((await request(a, `/inquiries/${id}/commands`, 'POST', { action: 'moderate', expectedVersion: 4, state: 'restricted', reason })).status, 201)
	assert.equal((await request(buyer, `/inquiries/${id}/commands`, 'POST', { action: 'appeal', expectedVersion: 5, reason })).status, 201)
	assert.equal((await request(a, `/inquiries/${id}/commands`, 'POST', { action: 'resolve_appeal', expectedVersion: 6, state: 'open', reason })).status, 403)
	assert.equal((await request(b, `/inquiries/${id}/commands`, 'POST', { action: 'resolve_appeal', expectedVersion: 6, state: 'open', reason })).status, 201)
	assert.equal((await request(owner, `/listings/${product.id}/inquiries`)).body.inquiries[0].events.length, 7)
	await repository.db.trustGrant.updateMany({ where: { userId: { in: [a.user.id, b.user.id] } }, data: { revokedAt: new Date() } })
	assert.equal((await request(a, `/inquiries/${id}`)).status, 403)
	console.log(
		'Built signed-cookie C05 engagement HTTP passed: strict saves/follows, owned searches, pending/moderated followed updates, exact offering inquiries, no public Q&A/general inbox, private current-role history, blocking, independent appeal and revoked Trust denial.',
	)
}

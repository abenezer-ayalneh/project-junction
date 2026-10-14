import assert from 'node:assert/strict'
export async function checkAnalytics({ repository, identity, request, owner, vendor, product }) {
	const customer = await identity(),
		stranger = await identity()
	await repository.db.session.update({ where: { id: customer.session.id }, data: { workspaceId: owner.workspace.id } })
	assert.equal((await request(customer, '/customer/discovery')).body.personalizationOptIn, false)
	assert.equal((await request(customer, '/discovery/preference', 'POST', { personalizationOptIn: true, deviceId: 'denied' })).status, 400)
	assert.equal((await request(customer, `/listings/${product.id}/save`, 'POST', { saved: true })).status, 201)
	assert.equal((await request(customer, `/vendors/${vendor.id}/follow`, 'POST', { following: true })).status, 201)
	const before = (await request(customer, '/public/recommendations')).body
	assert.ok(before.items.every((i) => i.reason === 'Recently published in public discovery.'))
	assert.equal((await request(customer, '/discovery/preference', 'POST', { personalizationOptIn: true })).status, 201)
	assert.ok((await request(customer, '/public/recommendations')).body.items.some((i) => i.id === product.id && i.reason === 'From a Vendor you follow.'))
	assert.equal((await request(customer, '/discovery/preference', 'POST', { personalizationOptIn: false })).status, 201)
	assert.ok((await request(customer, '/public/recommendations')).body.items.every((i) => i.reason === 'Recently published in public discovery.'))
	assert.ok((await request(customer, '/customer/discovery')).body.savedListingIds.includes(product.id))
	for (let i = 0; i < 20; i++) if ((await repository.projectAnalytics()).projected < 100) break
	const summary = await request(owner, `/vendors/${vendor.id}/analytics?days=30`)
	assert.equal(summary.status, 200)
	assert.ok(summary.body.metrics.some((m) => m.kind === 'listing_saved' && m.count >= 1))
	assert.ok(summary.body.metrics.some((m) => m.kind === 'goods_purchased' && m.count >= 1))
	assert.ok(summary.body.metrics.some((m) => m.kind === 'booking_confirmed' && m.count >= 1))
	assert.ok(summary.body.metrics.some((m) => m.kind === 'goods_held' && m.count >= 1))
	assert.ok(summary.body.metrics.some((m) => m.kind === 'booking_held' && m.count >= 1))
	assert.ok(summary.body.metrics.some((m) => m.kind === 'booking_quoted' && m.count >= 1))
	assert.ok(!JSON.stringify(summary.body).includes(customer.user.id))
	assert.equal((await request(stranger, `/vendors/${vendor.id}/analytics`)).status, 403)
	assert.equal((await request(customer, `/vendors/${vendor.id}/analytics`)).status, 403)
	assert.equal((await request(owner, `/vendors/${vendor.id}/analytics?userId=${customer.user.id}`)).status, 400)
	console.log(
		'Built signed-cookie personalization/analytics HTTP and mixed Purchase/actual-worker regression passed: explicit opt-in/withdrawal, retained saves, no tracking fields, scoped daily metrics and goods/Booking funnel facts.',
	)
}

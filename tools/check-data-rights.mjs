import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
export async function checkDataRights({ repository, identity, request }) {
	const customer = await identity(),
		stranger = await identity(),
		key = randomUUID()
	assert.equal((await request(null, '/privacy/requests')).status, 403)
	const created = await request(customer, '/privacy/requests', 'POST', { kind: 'export', reason: 'Self-service HTTP export verification.' }, key)
	assert.equal(created.status, 201, JSON.stringify(created.body))
	const id = created.body.id
	assert.equal((await request(customer, '/privacy/requests', 'POST', { kind: 'export', reason: 'Self-service HTTP export verification.' }, key)).body.id, id)
	assert.equal((await request(customer, '/privacy/requests', 'POST', { kind: 'deletion', reason: 'Conflicting HTTP closure request.' })).status, 409)
	assert.equal((await request(stranger, `/privacy/requests/${id}/download`)).status, 403)
	assert.equal((await request(stranger, `/privacy/requests/${id}/commands`, 'POST', { action: 'cancel', expectedVersion: 1 })).status, 403)
	assert.equal(
		(await request(customer, '/privacy/requests', 'POST', { kind: 'deletion', reason: 'Forbidden fixture bypass request.', fixtureDeletion: true })).status,
		400,
	)
	const worker = spawn(process.execPath, ['apps/worker/dist/main.js'], {
		env: { ...process.env, JUNCTION_RUNTIME_MODE: 'local', FOUNDATION_STORAGE: 'postgresql' },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	const closed = once(worker, 'close')
	let logs = ''
	worker.stdout.on('data', (x) => {
		logs = (logs + x).slice(-8000)
	})
	worker.stderr.on('data', (x) => {
		logs = (logs + x).slice(-8000)
	})
	async function waitState(id, state) {
		for (let i = 0; i < 60; i++) {
			const row = await repository.db.rightsRequest.findUniqueOrThrow({ where: { id } })
			if (row.state === state) return row
			if (worker.exitCode !== null) throw new Error(`Local rights worker exited: ${logs}`)
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		throw new Error(`Local rights worker did not reach ${state}: ${logs}`)
	}
	try {
		const ready = await waitState(id, 'ready')
		const download = await request(customer, `/privacy/requests/${id}/download`)
		assert.equal(download.status, 200)
		assert.match(download.cacheControl ?? '', /no-store/)
		assert.equal(download.body.data.profile.email, customer.user.email)
		assert.ok(!JSON.stringify(download.body).includes(stranger.user.email))
		assert.equal(download.body.manifest.format, 'junction-self-export-v1')
		assert.equal((await request(customer, `/privacy/requests/${id}/commands`, 'POST', { action: 'cancel', expectedVersion: ready.version })).status, 201)
		assert.equal((await request(customer, `/privacy/requests/${id}/download`)).status, 403)
		const deletion = await request(customer, '/privacy/requests', 'POST', { kind: 'deletion', reason: 'Self-service HTTP deletion verification.' })
		assert.equal(deletion.status, 201)
		const blocked = await waitState(deletion.body.id, 'blocked')
		assert.ok(blocked.blockers.includes('governing_policy_not_adopted'))
		assert.equal((await repository.db.user.findUniqueOrThrow({ where: { id: customer.user.id } })).email, customer.user.email)
		assert.equal(
			(await request(customer, `/privacy/requests/${blocked.id}/commands`, 'POST', { action: 'retry', expectedVersion: blocked.version })).status,
			201,
		)
		const again = await waitState(blocked.id, 'blocked')
		assert.equal(
			(await request(customer, `/privacy/requests/${blocked.id}/commands`, 'POST', { action: 'cancel', expectedVersion: again.version })).status,
			201,
		)
		assert.match((await request(customer, '/privacy/requests')).cacheControl ?? '', /no-store/)
		process.stdout.write('Built signed-cookie data-rights HTTP and actual local worker proof passed.\n')
	} finally {
		worker.kill('SIGTERM')
		await closed
	}
}

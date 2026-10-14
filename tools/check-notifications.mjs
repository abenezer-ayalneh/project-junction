import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
export async function checkNotifications({ repository, identity, request, owner, product }) {
	const customer = await identity(),
		stranger = await identity()
	assert.equal((await request(owner, '/notifications/preference', 'PUT', { emailOptIn: true, updatesOptIn: false })).status, 200)
	const inquiry = await request(customer, `/listings/${product.id}/inquiries`, 'POST', { text: 'A private notification HTTP question.' }, randomUUID())
	assert.equal(inquiry.status, 201)
	await repository.projectNotifications()
	const history = await request(owner, '/notifications')
	assert.equal(history.status, 200)
	const notice = history.body.notifications.find((n) => n.resourceId === inquiry.body.id)
	assert.ok(notice)
	assert.equal((await request(stranger, `/notifications/${notice.id}/commands`, 'POST', { action: 'seen' })).status, 403)
	assert.equal((await request(null, '/notifications')).status, 403)
	assert.ok(!JSON.stringify(history.body).includes('private notification HTTP question'))
	// Force one uncertain/unconfigured channel attempt through the real repository.
	await repository.deliverNotification()
	assert.equal((await request(owner, '/notifications')).body.notifications.find((n) => n.id === notice.id).state, 'failed')
	assert.equal((await request(owner, `/notifications/${notice.id}/commands`, 'POST', { action: 'retry' })).status, 201)
	const worker = spawn(process.execPath, ['apps/worker/dist/main.js'], {
		env: { ...process.env, JUNCTION_RUNTIME_MODE: 'local', FOUNDATION_STORAGE: 'postgresql' },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	const closed = once(worker, 'close')
	let logs = ''
	worker.stdout.on('data', (x) => {
		logs += x
	})
	worker.stderr.on('data', (x) => {
		logs += x
	})
	try {
		let accepted = false
		for (let i = 0; i < 30; i++) {
			const n = (await request(owner, '/notifications')).body.notifications.find((n) => n.id === notice.id)
			if (n.state === 'accepted') {
				assert.equal(n.deliveryTarget, 'local_sink')
				assert.equal(n.seenAt, null)
				accepted = true
				break
			}
			await new Promise((resolve) => setTimeout(resolve, 500))
		}
		assert.ok(accepted, `Actual worker did not accept local notification: ${logs.slice(-2000)}`)
	} finally {
		worker.kill('SIGTERM')
		const timer = setTimeout(() => worker.kill('SIGKILL'), 5000)
		try {
			await closed
		} finally {
			clearTimeout(timer)
		}
	}
	assert.equal((await repository.readInquiry(customer.session.id, inquiry.body.id)).events.length, 1)
	assert.equal((await request(owner, `/notifications/${notice.id}/commands`, 'POST', { action: 'seen' })).status, 201)
	assert.equal((await request(owner, '/notifications/preference', 'PUT', { emailOptIn: false, updatesOptIn: false })).status, 200)
	console.log(
		'Built notification signed-cookie HTTP and actual loopback worker passed: private history, owner/anonymous denial, failed/retry/local-sink acceptance, seen, withdrawal and unchanged inquiry.',
	)
}

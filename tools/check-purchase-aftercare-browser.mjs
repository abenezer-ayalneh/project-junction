import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'

export async function checkPurchaseAftercareBrowser({ origin, buyer, stranger, purchase, product, vendor, published }) {
	const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH)
	const server = createServer()
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const port = server.address().port
	await new Promise((resolve) => server.close(resolve))
	const webUrl = `http://localhost:${port}`
	const nxState = await mkdtemp(join(tmpdir(), 'junction-aftercare-nx-'))
	const web = spawn('pnpm', ['nx', 'run', 'web:preview-services'], {
		env: {
			...process.env,
			NX_DAEMON: 'false',
			NX_WORKSPACE_DATA_DIRECTORY: nxState,
			PORT: String(port),
			NEXT_PUBLIC_JUNCTION_RUNTIME_MODE: 'local',
			JUNCTION_API_URL: origin,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: true,
	})
	const closed = once(web, 'close')
	let logs = ''
	web.stdout.on('data', (v) => {
		logs = (logs + v).slice(-10000)
	})
	web.stderr.on('data', (v) => {
		logs = (logs + v).slice(-10000)
	})
	let browser
	const evidence = process.env.AFTERCARE_EVIDENCE_DIR ?? 'docs/quality/evidence/phase-05-c10-2026-10-14/browser'
	try {
		let ready = false
		for (let i = 0; i < 120; i++) {
			try {
				ready = (await fetch(`${webUrl}/purchases/${purchase.purchaseId}`)).ok
			} catch {}
			if (ready) break
			await new Promise((r) => setTimeout(r, 250))
		}
		assert.ok(ready, logs)
		browser = await chromium.launch({ channel: 'msedge', headless: true })
		await mkdir(evidence, { recursive: true })
		for (const [name, width, height] of [
			['desktop', 1440, 1000],
			['mobile', 390, 844],
		]) {
			const context = await browser.newContext({ viewport: { width, height } })
			let identity = buyer,
				loseCase = true
			const caseKeys = []
			await context.route('**/v1/**', async (route) => {
				const req = route.request(),
					path = new URL(req.url()).pathname
				const response = await route.fetch({ url: origin + path.slice(3), headers: { ...req.headers(), cookie: identity.cookie } })
				if (path === '/v1/cases' && req.method() === 'POST') {
					caseKeys.push(req.headers()['idempotency-key'])
					if (loseCase) {
						loseCase = false
						await route.abort('failed')
						return
					}
				}
				await route.fulfill({ response })
			})
			const page = await context.newPage()
			await page.goto(`${webUrl}/purchases/${purchase.purchaseId}`)
			await page.getByRole('button', { name: 'View Order' }).first().waitFor()
			assert.equal(await page.getByRole('button', { name: 'Cancel Booking' }).count(), 0)
			assert.equal(await page.getByRole('button', { name: 'Leave a review' }).count(), published ? 0 : 1)
			if (!published) {
				await page.getByRole('button', { name: 'Leave a review' }).click()
				await page.getByLabel('Offering quality').waitFor()
				assert.equal(await page.getByLabel('Private Staff feedback (optional)').count(), 0)
				await page.getByRole('button', { name: 'Close form' }).click()
			}

			if (!published) {
				await page.getByRole('button', { name: 'Request return' }).click()
				await page.getByLabel('Return reason').selectOption('change_of_mind')
				await page.getByLabel('Private evidence').fill('Used goods requested under change-of-mind policy.')
				await page.getByRole('button', { name: 'Submit', exact: true }).click()
				await page.getByText('This component changed or the action is no longer eligible. Refresh the Purchase before trying again.').waitFor()
				await page.getByRole('button', { name: 'Close form' }).click()
			}
			if (published) {
				await page.getByRole('button', { name: 'View review' }).click()
				await page.getByText('Review: published · Appeal: none').waitFor()
			}
			await page.getByRole('button', { name: 'Get help' }).click()
			await page.getByLabel('Reason', { exact: true }).fill(`Exact component ${name} aftercare question.`)
			await page.getByLabel('Private evidence').fill('Private evidence belongs only to this purchased Product.')
			await page.getByRole('button', { name: 'Submit', exact: true }).click()
			await page.getByText('The result could not be confirmed. Refresh the Purchase before retrying.').waitFor()
			await page.getByRole('button', { name: 'Submit', exact: true }).click()
			await page.getByText(/Case .*: open/).waitFor()
			assert.equal(caseKeys.length, 2)
			assert.equal(new Set(caseKeys).size, 1)
			await page.reload()
			await page.getByRole('button', { name: 'Load component cases' }).click()
			await page.getByRole('button', { name: 'View support case: open' }).first().waitFor()
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
			await page.screenshot({ path: `${evidence}/${published ? 'published' : 'eligible'}-${name}.png`, fullPage: true })
			await context.setOffline(true)
			await page.getByRole('button', { name: 'Refresh Purchase' }).click()
			await page.getByText('You are offline. Reconnect and refresh the Purchase before trying again.').waitFor()
			await context.setOffline(false)
			identity = stranger
			await page.getByRole('button', { name: 'Refresh Purchase' }).click()
			await page.getByText('Sign in with the Customer account that owns this Purchase.').waitFor()
			assert.equal(await page.getByRole('button', { name: 'Get help' }).count(), 0)
			if (published) {
				identity = buyer
				await page.goto(`${webUrl}/listings/${product.id}`)
				await page.getByText(/1 verified reviews/).waitFor()
				assert.equal(await page.getByText(/Private Staff feedback/).count(), 0)
				await page.screenshot({ path: `${evidence}/reputation-${name}.png`, fullPage: true })
				await page.goto(`${webUrl}/vendors/${vendor.publicSlug}`)
				await page.getByText(/1 verified reviews/).waitFor()
				await page.goto(webUrl)
				await page.getByRole('button', { name: 'Load saved state' }).click()
				const consent = page.getByRole('checkbox', { name: 'Use saved listings and followed Vendors for recommendations' })
				await consent.waitFor()
				assert.equal(await consent.isChecked(), false)
				await consent.click()
				await page.getByText('Personalization enabled.').waitFor()
				assert.equal(await consent.isChecked(), true)
				await consent.click()
				await page.getByText('Personalization disabled.').waitFor()
				assert.equal(await consent.isChecked(), false)
			}
			await context.unrouteAll({ behavior: 'wait' })
			await context.close()
		}
		await writeFile(
			`${evidence}/${published ? 'published' : 'eligible'}.json`,
			JSON.stringify(
				{
					browser: 'Microsoft Edge',
					widths: [1440, 390],
					served: true,
					signedCookieActualApi: true,
					componentSupport: true,
					reviewEligibility: true,
					offlineRecovery: true,
					crossOwnerRecovery: true,
					publishedReputation: published,
					lostResponseReplay: true,
					invalidActionRecovery: true,
					personalizationOptInAndWithdrawal: published,
				},
				null,
				2,
			),
		)
		console.log(`Served aftercare ${published ? 'published' : 'eligible'} desktop/mobile Edge checks passed.`)
	} finally {
		if (browser) await browser.close()
		try {
			process.kill(-web.pid, 'SIGTERM')
		} catch {}
		await closed
		await rm(nxState, { recursive: true, force: true })
	}
}

import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { globSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../libs/platform-core/package.json', import.meta.url))
const { Pool } = require('pg')
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to a local PostgreSQL database.')
const base = new URL(process.env.DATABASE_URL)
if (!['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('Integration tests require a loopback database.')
const schema = `phase00_${randomUUID().replaceAll('-', '')}`
const pool = new Pool({ connectionString: base.toString() })
base.searchParams.set('schema', schema)
const env = {
	...process.env,
	DATABASE_URL: base.toString(),
	FOUNDATION_INTEGRATION: '1',
	// This runner always owns a disposable loopback schema. Its fixture keys must
	// be stable for this run and must never depend on or reuse operator secrets.
	JUNCTION_GOODS_HANDOFF_SECRET: randomBytes(32).toString('hex'),
	JUNCTION_BOOKING_ATTENDANCE_SECRET: randomBytes(32).toString('hex'),
	TS_NODE_COMPILER_OPTIONS: '{"moduleResolution":"node10","module":"commonjs","customConditions":null}',
}
const httpOnly = process.env.FOUNDATION_HTTP_ONLY === '1'
const focusedTestName = process.env.FOUNDATION_TEST_NAME
if (httpOnly && (focusedTestName || process.env.FOUNDATION_TEST_FILE || process.env.FOUNDATION_TEST_FILES || process.env.FOUNDATION_AUTH_PROBE))
	throw new Error('HTTP-only regression requires the complete unfocused HTTP matrix.')
const authProbe = process.env.FOUNDATION_AUTH_PROBE
if (authProbe && (authProbe !== 'google-linking' || focusedTestName)) throw new Error('Use FOUNDATION_AUTH_PROBE=google-linking without FOUNDATION_TEST_NAME.')
function run(args, overrides = {}) {
	const result = spawnSync('pnpm', args, { env: { ...env, ...overrides }, stdio: 'inherit' })
	if (result.status !== 0) throw new Error('Integration command failed.')
}
async function cleanSchema() {
	try {
		// Auth uses its fixed schema; remove only identities owned by this run's
		// isolated domain fixtures before dropping their membership records.
		const tables = await pool.query('SELECT to_regclass($1) AS domain_users, to_regclass($2) AS auth_users', [`${schema}.users`, 'junction_auth."user"'])
		if (tables.rows[0].domain_users && tables.rows[0].auth_users) {
			await pool.query(`DELETE FROM junction_auth."user" WHERE id IN (SELECT id::text FROM "${schema}".users)`)
		}
	} finally {
		await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
	}
}

try {
	run(['exec', 'prisma', 'migrate', 'deploy'])
	run(['exec', 'prisma', 'migrate', 'deploy']) // restart/replay must be a no-op
	run(['db:auth:migrate'])
	if (!focusedTestName || authProbe) run(['exec', 'node', 'tools/check-google-account-linking.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!focusedTestName && !authProbe) {
		run(['exec', 'node', 'tools/check-better-auth-mfa.mjs'], { JUNCTION_RUNTIME_MODE: 'staging' })
		run(['db:compat:check'])
		run(['db:upgrade:check'])
		run(['db:restore:check'])
		run(['db:lock:measure'])
	}
	// Generic fixtures use local policy; strict-policy cases explicitly select their runtime.
	if (!authProbe && !httpOnly) {
		const jestArgs = ['exec', 'jest', '--config', 'libs/platform-core/jest.config.cts', '--testMatch', '**/*.integration.ts', '--runInBand']
		{
			// Public discovery, media ownership and commerce suites intentionally
			// retain domain fixtures. Isolate files so test order cannot alter pages
			// or make a temporary object store appear incomplete.
			const selectedFiles = process.env.FOUNDATION_TEST_FILES?.split(',').map((file) => file.trim())
			const files = globSync('libs/platform-core/src/**/*.integration.ts')
				.sort()
				.filter((file) => !process.env.FOUNDATION_TEST_FILE || file === process.env.FOUNDATION_TEST_FILE)
				.filter((file) => !selectedFiles || selectedFiles.includes(file))
			if (!files.length) throw new Error('No integration suites found.')
			for (const file of files) {
				await cleanSchema()
				run(['exec', 'prisma', 'migrate', 'deploy'])
				run([...jestArgs, '--runTestsByPath', file, ...(focusedTestName ? ['--testNamePattern', focusedTestName, '--passWithNoTests'] : [])], {
					JUNCTION_RUNTIME_MODE: 'local',
				})
			}
			console.log(`${focusedTestName ? 'Focused' : 'Full'} local integration run passed: ${files.length} isolated files.`)
			await cleanSchema()
			run(['exec', 'prisma', 'migrate', 'deploy'])
		}
	}
	if (
		!authProbe &&
		(!focusedTestName ||
			/atomic Booking holds|paid Booking confirmation|Booking cancellation|atomic Booking amendments|substitution and waitlists|meeting provisioning|attendance and contest/i.test(
				focusedTestName,
			))
	)
		run(['exec', 'node', 'tools/check-booking-holds.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!authProbe && focusedTestName && /Phase 05 personalization analytics/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], {
			JUNCTION_RUNTIME_MODE: 'local',
			ANALYTICS_HTTP_CHECK: '1',
			MIXED_HOLD_HTTP_CHECK: '1',
			MIXED_PAYMENT_HTTP_CHECK: '1',
			MIXED_PURCHASE_HTTP_CHECK: '1',
		})
	if (!authProbe && focusedTestName && /Phase 05 data rights/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', RIGHTS_HTTP_CHECK: '1' })
	if (!authProbe && focusedTestName && /Phase 05 notifications/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', NOTIFICATION_HTTP_CHECK: '1' })
	if (!authProbe && focusedTestName && /Phase 05 engagement content/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', ENGAGEMENT_HTTP_CHECK: '1' })
	if (!authProbe && focusedTestName && /Phase 05 verified reviews/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', REVIEW_HTTP_CHECK: '1' })
	if (!authProbe && focusedTestName && /Phase 05 restricted suspension and appeal/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', TRUST_HTTP_CHECK: '1' })

	if (!authProbe && focusedTestName && /Phase 05 return and dispute operations/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', CASE_OPERATIONS_HTTP_CHECK: '1' })

	if (!authProbe && focusedTestName && /Phase 05 scoped support cases/i.test(focusedTestName))
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local', CASE_HTTP_CHECK: '1' })

	if (
		!authProbe &&
		(!focusedTestName || /atomic mixed hold|mixed payment inbox|mixed Purchase split|component earnings|reconciliation and payouts/i.test(focusedTestName))
	)
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], {
			JUNCTION_RUNTIME_MODE: 'local',
			RIGHTS_HTTP_CHECK: !focusedTestName ? '1' : '0',
			NOTIFICATION_HTTP_CHECK: !focusedTestName ? '1' : '0',
			ANALYTICS_HTTP_CHECK: !focusedTestName ? '1' : '0',
			TRUST_HTTP_CHECK: !focusedTestName ? '1' : '0',
			REVIEW_HTTP_CHECK: !focusedTestName ? '1' : '0',
			ENGAGEMENT_HTTP_CHECK: !focusedTestName ? '1' : '0',
			CASE_HTTP_CHECK: !focusedTestName ? '1' : '0',
			CASE_OPERATIONS_HTTP_CHECK: !focusedTestName ? '1' : '0',
			MIXED_HOLD_HTTP_CHECK: '1',
			EARNING_HTTP_CHECK: !focusedTestName || /component earnings|reconciliation and payouts/i.test(focusedTestName) ? '1' : '0',
			FINANCE_HTTP_CHECK: !focusedTestName || /reconciliation and payouts/i.test(focusedTestName) ? '1' : '0',
			MIXED_PAYMENT_HTTP_CHECK: !focusedTestName || /mixed payment inbox/i.test(focusedTestName) ? '1' : '0',
			MIXED_PURCHASE_HTTP_CHECK: !focusedTestName || /mixed Purchase split/i.test(focusedTestName) ? '1' : '0',
		})
	if (
		!authProbe &&
		focusedTestName &&
		/promotions and commission/i.test(focusedTestName) &&
		!/atomic mixed hold|mixed payment inbox|mixed Purchase split|component earnings|reconciliation and payouts/i.test(focusedTestName)
	)
		run(['exec', 'node', 'tools/check-promotions-commission.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!authProbe && (!focusedTestName || /mixed Cart and quote/i.test(focusedTestName)))
		run(['exec', 'node', 'tools/check-mixed-cart-quotes.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!authProbe && (!focusedTestName || /authoritative scheduling/i.test(focusedTestName)))
		run(['exec', 'node', 'tools/check-service-scheduling.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!authProbe && (!focusedTestName || /Service definitions/i.test(focusedTestName)))
		run(['exec', 'node', 'tools/check-service-definitions.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
	if (!authProbe && (!focusedTestName || /inventory/i.test(focusedTestName)))
		run(['exec', 'node', 'tools/check-inventory-transfers.mjs'], { JUNCTION_RUNTIME_MODE: 'local' })
} finally {
	try {
		await cleanSchema()
	} finally {
		await pool.end()
	}
}

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../libs/platform-core/package.json', import.meta.url))
const { Pool } = require('pg')
const url = new URL(process.env.DATABASE_URL)
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'Local state inspection requires loopback PostgreSQL.')
const schema = url.searchParams.get('schema') ?? 'public'
assert.match(schema, /^[a-zA-Z_][a-zA-Z0-9_]*$/)
const pool = new Pool({ connectionString: url.toString() })
try {
	const migrations = await pool.query(
		`SELECT migration_name,checksum FROM "${schema}"._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
	)
	const source = (await readdir('prisma/migrations', { withFileTypes: true }))
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort()
	assert.deepEqual(
		migrations.rows.map((m) => m.migration_name),
		source,
	)
	for (const m of migrations.rows)
		assert.equal(
			m.checksum,
			createHash('sha256')
				.update(await readFile(`prisma/migrations/${m.migration_name}/migration.sql`))
				.digest('hex'),
		)
	const records = {}
	for (const table of ['support_cases', 'case_operations', 'trust_records', 'verified_reviews', 'rights_requests', 'finance_records']) {
		const exists = await pool.query('SELECT to_regclass($1) AS value', [`${schema}.${table}`])
		if (exists.rows[0].value) records[table] = Number((await pool.query(`SELECT count(*) AS count FROM "${schema}"."${table}"`)).rows[0].count)
	}
	const activeGrants = {}
	for (const table of ['support_grants', 'trust_grants', 'platform_finance_grants'])
		activeGrants[table] = Number(
			(await pool.query(`SELECT count(*) AS count FROM "${schema}"."${table}" WHERE revoked_at IS NULL AND expires_at>now()`)).rows[0].count,
		)
	console.log(
		JSON.stringify({ date: '2026-10-14', local: true, migrations: source.length, checksumMatches: true, newMigrations: 0, records, activeGrants }, null, 2),
	)
} finally {
	await pool.end()
}

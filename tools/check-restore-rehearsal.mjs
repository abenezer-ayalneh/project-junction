import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../libs/platform-core/package.json', import.meta.url))
const { Pool } = require('pg')

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to the local PostgreSQL database.')

const databaseUrl = new URL(process.env.DATABASE_URL)
if (!['localhost', '127.0.0.1'].includes(databaseUrl.hostname)) throw new Error('Restore rehearsal requires a loopback database.')
if (!databaseUrl.port) throw new Error('Restore rehearsal requires an explicit loopback database port.')

const schema = `phase00_restore_${randomUUID().replaceAll('-', '')}`
const dumpPath = `/tmp/${schema}.dump`
const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1))
const databaseUser = decodeURIComponent(databaseUrl.username)
if (!databaseName || !databaseUser) throw new Error('Restore rehearsal requires a database name and user.')

const schemaUrl = new URL(databaseUrl)
schemaUrl.searchParams.set('schema', schema)
const pool = new Pool({ connectionString: databaseUrl.toString(), options: `-c search_path=${schema},public` })

function run(command, args, env = process.env) {
	const result = spawnSync(command, args, { env, stdio: 'inherit' })
	if (result.status !== 0) throw new Error(`${command} failed during the restore rehearsal.`)
}

function composePort() {
	const result = spawnSync('docker', ['compose', 'port', 'postgres', '5432'], { encoding: 'utf8' })
	if (result.status !== 0) throw new Error('Local Compose PostgreSQL must be running for the restore rehearsal.')
	const match = result.stdout.trim().match(/^(?:127\.0\.0\.1|localhost):(\d+)$/)
	if (!match || match[1] !== databaseUrl.port) throw new Error('DATABASE_URL must target the configured local Compose PostgreSQL port.')
}

async function fixtureCounts() {
	const result = await pool.query(`
		SELECT
 (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM finance_records f) AS "financeHistory",
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM ledger_transactions t) AS "ledgerHistory",
 (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM ledger_postings p) AS "ledgerPostings",
			(SELECT count(*)::int FROM "workspaces") AS "workspaceCount",
			(SELECT count(*)::int FROM "sessions") AS "sessionCount",
			(SELECT count(*)::int FROM "provider_inbox_events") AS "inboxCount",
			(SELECT count(*)::int FROM "outbox_events") AS "outboxCount",
			(SELECT count(*)::int FROM "audit_logs") AS "auditCount",
   (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.vendor_id) FROM trust_records r) AS "trustRecords",
   (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.vendor_id,e.version) FROM trust_events e) AS "trustHistory",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM verified_reviews r) AS "reviews",
 (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.review_id,e.version) FROM review_events e) AS "reviewHistory",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM vendor_updates r) AS "vendorUpdates",
 (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.update_id,e.version) FROM vendor_update_events e) AS "updateHistory",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM offering_inquiries r) AS "inquiries",
 (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.inquiry_id,e.version) FROM inquiry_events e) AS "inquiryHistory",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM media_assets r WHERE kind='inquiry_image') AS "inquiryMedia",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM saved_searches r) AS "savedSearches",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM notifications r) AS "notifications",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM notification_deliveries r) AS "notificationDeliveries",
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.user_id,r.workspace_id) FROM notification_preferences r) AS "notificationPreferences",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.user_id,r.workspace_id) FROM discovery_preferences r) AS "discoveryPreferences",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.event_id,r.vendor_id,r.kind) FROM analytics_events r) AS "analyticsEvents",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.event_id) FROM analytics_projections r) AS "analyticsProjections",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM rights_requests r) AS "rightsRequests",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.request_id,r.version) FROM rights_events r) AS "rightsEvents",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM privacy_holds r) AS "privacyHolds",
(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM users r WHERE closed_at IS NOT NULL) AS "closedIdentities"
	`)
	return result.rows[0]
}

let mediaFixture
try {
	composePort()
	run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { ...process.env, DATABASE_URL: schemaUrl.toString() })

	const ids = {
		event: randomUUID(),
		location: randomUUID(),
		session: randomUUID(),
		user: randomUUID(),
		vendor: randomUUID(),
		workspace: randomUUID(),
	}
	await pool.query('INSERT INTO "workspaces" (id, kind) VALUES ($1::uuid, $2)', [ids.workspace, 'real'])
	await pool.query('INSERT INTO "users" (id, email, "adult_verification_state", "verified_at") VALUES ($1::uuid, $2, $3, now())', [
		ids.user,
		`${ids.user}@example.invalid`,
		'verified',
	])
	const rightsId = randomUUID(),
		holdId = randomUUID(),
		closedUser = randomUUID()
	await pool.query('INSERT INTO users(id,email,closed_at) VALUES($1,$2,now())', [closedUser, `closed-${closedUser}@example.invalid`])
	await pool.query(
		`WITH request AS (INSERT INTO rights_requests(id,user_id,workspace_id,kind,reason,state,version,evidence) VALUES($1,$2,$3,'deletion','Restore fixture preservation','blocked',1,'{"policyAdopted":false}') RETURNING id) INSERT INTO rights_events(request_id,version,action,evidence) SELECT id,1,'blocked','{}' FROM request`,
		[rightsId, ids.user, ids.workspace],
	)
	await pool.query(
		`INSERT INTO privacy_holds(id,user_id,workspace_id,purpose,authority,reference,next_review_at,record_classes) VALUES($1,$2,$3,$4,$5,'restore-case',now()+interval '1 hour',ARRAY['case'])`,
		[holdId, ids.user, ids.workspace, 'Restore fixture scoped hold', 'Local fixture operator'],
	)
	await pool.query('INSERT INTO "vendors" (id, "workspace_id") VALUES ($1::uuid, $2::uuid)', [ids.vendor, ids.workspace])
	await pool.query('INSERT INTO "locations" (id, "vendor_id") VALUES ($1::uuid, $2::uuid)', [ids.location, ids.vendor])
	await pool.query(
		'INSERT INTO "sessions" (id, "user_id", "workspace_id", "expires_at", "active_vendor_id", "active_role") VALUES ($1::uuid, $2::uuid, $3::uuid, now() + interval \'1 hour\', $4::uuid, $5)',
		[ids.session, ids.user, ids.workspace, ids.vendor, 'vendor_owner'],
	)
	await pool.query(
		'INSERT INTO "provider_inbox_events" ("workspace_id", provider, "provider_event_id", "payload_hash", payload) VALUES ($1::uuid, $2, $3, $4, $5::jsonb)',
		[ids.workspace, 'didit', `restore-${ids.event}`, 'fixture-hash', JSON.stringify({ fixture: true })],
	)
	await pool.query(
		'INSERT INTO "outbox_events" ("event_id", "workspace_id", type, payload, "occurred_at") VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, now())',
		[ids.event, ids.workspace, 'FoundationCommandAccepted', JSON.stringify({ fixture: true })],
	)
	await pool.query(
		'INSERT INTO "audit_logs" ("workspace_id", "actor_id", action, "correlation_id", metadata) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb)',
		[ids.workspace, ids.user, 'restore.fixture', ids.event, JSON.stringify({ fixture: true })],
	)

	await pool.query('INSERT INTO notification_preferences(user_id,workspace_id,email_opt_in) VALUES($1,$2,true)', [ids.user, ids.workspace])
	const notification = randomUUID()
	await pool.query(
		"INSERT INTO notifications(id,event_id,user_id,workspace_id,kind,resource_id,state,attempts) VALUES($1,$2,$3,$4,'InquiryRecorded',$5,'failed',1)",
		[notification, ids.event, ids.user, ids.workspace, ids.vendor],
	)
	await pool.query("INSERT INTO notification_deliveries(notification_id,attempt,outcome) VALUES($1,1,'failed')", [notification])
	await pool.query('INSERT INTO discovery_preferences(user_id,workspace_id,personalization_opt_in,updated_at) VALUES($1,$2,true,now()),($1,$3,false,now())', [
		ids.user,
		ids.workspace,
		randomUUID(),
	])
	await pool.query("INSERT INTO analytics_events(fact_key,event_id,vendor_id,kind,day) VALUES($1,$2,$3,'stock_moved',current_date)", [
		ids.event,
		ids.event,
		ids.vendor,
	])
	await pool.query('INSERT INTO analytics_projections(event_id) VALUES($1)', [ids.event])

	// Restore a populated immutable Trust history, not only empty new tables.
	await pool.query('BEGIN')
	try {
		await pool.query("INSERT INTO trust_records(vendor_id,state,risk,version,appeal_deadline) VALUES($1,'warning','standard',1,now()+interval '30 days')", [
			ids.vendor,
		])
		await pool.query(
			"INSERT INTO trust_events(vendor_id,version,action,actor_id,actor_role,payload,occurred_at) VALUES($1,1,'enforcement',$2,'trust',$3::jsonb,now())",
			[
				ids.vendor,
				ids.user,
				JSON.stringify({
					action: 'enforce',
					expectedVersion: 0,
					state: 'warning',
					risk: 'standard',
					reason: 'Disposable restoration evidence for immutable Trust history.',
					evidence: [{ category: 'policy', statement: 'Disposable private restoration evidence only.' }],
				}),
			],
		)
		await pool.query('COMMIT')
	} catch (error) {
		await pool.query('ROLLBACK')
		throw error
	}

	const { createReviewRestoreFixture } = await import('./review-restore-fixture.mjs')
	await createReviewRestoreFixture(schemaUrl.toString(), ids)
	const { createEngagementRestoreFixture } = await import('./engagement-restore-fixture.mjs')
	await createEngagementRestoreFixture(schemaUrl.toString(), ids)
	if (process.env.MEDIA_RESTORE_REHEARSAL === '1') {
		const { createMediaRestoreFixture } = await import('./media-restore-fixture.mjs')
		mediaFixture = await createMediaRestoreFixture(pool, schemaUrl.toString(), ids)
	}
	const financeUser = randomUUID(),
		proposalId = randomUUID(),
		exceptionId = randomUUID()
	await pool.query('INSERT INTO users(id,email) VALUES($1,$2)', [financeUser, `${financeUser}@example.invalid`])
	await pool.query(
		`INSERT INTO finance_records(id,workspace_id,kind,operation_key,actor_id,payload,created_at)
  VALUES($1::uuid,$2::uuid,'policy_proposal',($1::uuid)::text,$3::uuid,jsonb_build_object('minimumMinorUnits',1,'riskTier','high','sessionId',$4::text,'expiresAt',now()+interval '15 minutes'),now())`,
		[proposalId, ids.workspace, ids.user, ids.session],
	)
	await pool.query(
		`INSERT INTO finance_records(workspace_id,kind,operation_key,source_id,actor_id,payload,created_at)
  VALUES($1::uuid,'denial','deny:'||($2::uuid)::text,$2::uuid,$3::uuid,'{"reason":"Preserved checked denial"}',now())`,
		[ids.workspace, proposalId, financeUser],
	)
	await pool.query(
		`INSERT INTO finance_records(id,workspace_id,kind,operation_key,actor_id,payload,created_at)
  VALUES($1::uuid,$2::uuid,'exception',($1::uuid)::text,$3::uuid,'{"code":"restore_investigation"}',now())`,
		[exceptionId, ids.workspace, ids.user],
	)
	await pool.query(
		`INSERT INTO finance_records(workspace_id,kind,operation_key,source_id,actor_id,payload,created_at)
  VALUES($1::uuid,'exception_investigation','investigation:'||($2::uuid)::text,$2::uuid,$3::uuid,'{"classification":"financial_discrepancy","evidence":"Retain original findings"}',now())`,
		[ids.workspace, exceptionId, financeUser],
	)

	const { createFinanceRestoreFixture } = await import('./finance-restore-fixture.mjs')
	await createFinanceRestoreFixture(schemaUrl.toString(), ids.workspace)
	const expected = await fixtureCounts()
	run('docker', [
		'compose',
		'exec',
		'-T',
		'postgres',
		'pg_dump',
		'--username',
		databaseUser,
		'--dbname',
		databaseName,
		'--schema',
		schema,
		'--format',
		'custom',
		'--file',
		dumpPath,
	])
	await mediaFixture?.deleteAfterBackup()
	await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
	run('docker', [
		'compose',
		'exec',
		'-T',
		'postgres',
		'pg_restore',
		'--username',
		databaseUser,
		'--dbname',
		databaseName,
		'--exit-on-error',
		'--no-owner',
		'--no-privileges',
		dumpPath,
	])
	assert.deepEqual(await fixtureCounts(), expected)
	await assert.rejects(pool.query("UPDATE finance_records SET payload='{}'::jsonb"), /immutable/)
	await assert.rejects(pool.query('DELETE FROM ledger_postings'), /immutable/)
	await assert.rejects(pool.query('DELETE FROM rights_events'), /immutable/)
	await assert.rejects(pool.query('UPDATE users SET closed_at=NULL WHERE closed_at IS NOT NULL'), /cannot be restored/)
	await assert.rejects(pool.query('DELETE FROM privacy_holds'), /retained/)
	await assert.rejects(pool.query("UPDATE notification_deliveries SET outcome='accepted'"), /immutable/)
	await assert.rejects(pool.query('UPDATE notifications SET user_id=$1', [randomUUID()]), /immutable/)
	await assert.rejects(pool.query("UPDATE vendor_updates SET text='Forged restored Vendor update'"), /immutable/)
	await assert.rejects(pool.query('DELETE FROM inquiry_events'), /immutable/)
	await assert.rejects(pool.query('UPDATE offering_inquiries SET version=version+1'), /complete/)
	await assert.rejects(pool.query("UPDATE verified_reviews SET text='Forged restored review'"), /immutable/)
	await assert.rejects(pool.query('DELETE FROM review_events'), /immutable/)
	await assert.rejects(pool.query("UPDATE trust_events SET payload='{}'::jsonb WHERE vendor_id=$1", [ids.vendor]), /immutable/)
	await assert.rejects(pool.query('UPDATE trust_records SET version=version+1 WHERE vendor_id=$1', [ids.vendor]), /complete/)
	assert.deepEqual(await fixtureCounts(), expected)
	await mediaFixture?.reconcileAfterRestore()
	process.stdout.write('Disposable PostgreSQL restore rehearsal passed, including populated immutable Trust history.\n')
} finally {
	try {
		await mediaFixture?.dispose()
	} finally {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
		} finally {
			await pool.end()
			spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'rm', '-f', dumpPath], { stdio: 'ignore' })
		}
	}
}

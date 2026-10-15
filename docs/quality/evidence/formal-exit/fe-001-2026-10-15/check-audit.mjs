import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = dirname(fileURLToPath(import.meta.url))
const root = resolve(directory, '../../../../..')
const read = (path) => readFile(resolve(root, path), 'utf8')
const matrix = JSON.parse(await readFile(resolve(directory, 'coverage-matrix.json'), 'utf8'))
const catalog = await read('docs/quality/PHASE-ACCEPTANCE-CATALOG.md')
const requirementFiles = (await readdir(resolve(root, 'docs/requirements')))
	.filter((name) => /^PHASE-0[0-5]-.*\.md$/.test(name))
	.map((name) => `docs/requirements/${name}`)
requirementFiles.push('docs/requirements/CROSS-PHASE-NONFUNCTIONAL-REQUIREMENTS.md')
const definitions = new Map()
for (const path of requirementFiles) {
	for (const line of (await read(path)).split('\n')) {
		const match = line.match(/^(?:- )?`(REQ-P0[0-5]-[A-Z]+-\d{3})`: (.+)/) ?? line.match(/^\| `(REQ-P00-NFR-\d{3})`\s*\|\s*(.+?)\s*\|/)
		if (match) {
			assert(!definitions.has(match[1]), `Duplicate definition: ${match[1]}`)
			definitions.set(match[1], { source: path, wording: match[2] })
		}
	}
}
const associations = new Map(
	[...catalog.matchAll(/^\| `(REQ-P0[0-5]-[A-Z]+-\d{3})`\s*\|([^\n]+)/gm)].map((match) => [match[1], match[2].match(/TST-P\d{2}-\d{3}/g) ?? []]),
)
assert.deepEqual([...definitions.keys()].sort(), [...associations.keys()].sort())
assert.deepEqual(matrix.requirements.map((row) => row.id).sort(), [...definitions.keys()].sort())
assert.equal(new Set(matrix.requirements.map((row) => row.id)).size, matrix.requirements.length)
const controls = (
	await Promise.all(
		[
			'docs/domain/POLICY-CATALOG-AND-SNAPSHOTS.md',
			'docs/domain/CROSS-CONTEXT-INVARIANTS.md',
			'docs/state-machines/STATE-MACHINE-INDEX.md',
			'docs/interfaces/API-CAPABILITY-CATALOG.md',
			'docs/interfaces/EVENT-CATALOG.md',
		].map(read),
	)
).join('\n')
const tracker = await read('docs/quality/PHASE-00-05-REMAINING-FORMAL-EXIT-EVIDENCE.md')
const tasks = new Set([...tracker.matchAll(/^\| (FE-\d{3})\s*\|/gm)].map((match) => match[1]))
const scenarios = new Set([...catalog.matchAll(/^\| `(TST-P\d{2}-\d{3})`\s*\|/gm)].map((match) => match[1]))
const digestPaths = new Set(matrix.sources.map((source) => source.path))
for (const row of matrix.requirements) {
	assert.deepEqual({ source: row.source, wording: row.wording }, definitions.get(row.id))
	assert.deepEqual(row.scenarios, associations.get(row.id))
	assert(row.scenarios.length > 0)
	for (const scenario of row.scenarios) assert(scenarios.has(scenario), scenario)
	for (const task of row.remaining_tasks) assert(tasks.has(task), task)
	for (const control of row.controls) {
		const range = control.match(/^(API-\d{3})\.\.(\d{3})$/)
		assert(range ? controls.includes(`\`${range[1]}\`–\`${range[2]}\``) : controls.includes(`\`${control}\``), control)
	}
	const profile = matrix.profiles[row.profile]
	assert(profile?.recorded_scope)
	for (const dimension of ['adverse', 'retry', 'concurrency', 'offline']) assert(profile.dimensions[dimension])
	for (const path of [row.source, ...row.evidence]) assert(digestPaths.has(path), `Missing digest: ${path}`)
	assert(row.remaining_scope && row.formal_status.startsWith('Open'))
}
for (const source of matrix.sources) {
	assert.equal(
		createHash('sha256')
			.update(await readFile(resolve(root, source.path)))
			.digest('hex'),
		source.sha256,
		`Source drift: ${source.path}`,
	)
}
let links = 0
for (const name of ['README.md', 'coverage-matrix.md']) {
	const content = await readFile(resolve(directory, name), 'utf8')
	for (const match of content.matchAll(/\]\(([^)]+)\)/g)) {
		const target = match[1].split('#')[0]
		if (!target || /^https?:/.test(target)) continue
		await readFile(resolve(directory, target))
		links += 1
	}
}
assert.equal(matrix.owner_review, 'Pending; no signature or approval inferred')
process.stdout.write(
	`FE-001 audit passed: ${matrix.requirements.length} requirements, ${new Set(matrix.requirements.flatMap((row) => row.scenarios)).size} associated scenarios, ${matrix.sources.length} source hashes, ${links} artifact links; owner review pending.\n`,
)

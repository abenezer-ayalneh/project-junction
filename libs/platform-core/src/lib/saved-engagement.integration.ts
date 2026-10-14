/* eslint-disable @typescript-eslint/no-non-null-assertion -- integration requires a disposable loopback schema */
import { randomUUID } from 'node:crypto'

import { AccessDeniedError } from './access.js'
import { PostgresFoundation } from './postgres-foundation.js'
const suite = process.env['FOUNDATION_INTEGRATION'] === '1' ? describe : describe.skip
suite('Phase 05 saved engagement PostgreSQL', () => {
	let repository: PostgresFoundation
	beforeEach(() => {
		repository = new PostgresFoundation(process.env['DATABASE_URL']!)
	})
	afterEach(async () => {
		await repository.close()
	})
	async function customer() {
		const workspace = await repository.db.workspace.create({ data: { kind: 'real' } }),
			user = await repository.db.user.create({
				data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() },
			}),
			session = await repository.db.session.create({ data: { userId: user.id, workspaceId: workspace.id, expiresAt: new Date(Date.now() + 3600000) } })
		return { workspace, user, session }
	}
	test('preserves all supported discovery filters and existing legacy saved-search rows', async () => {
		const c = await customer(),
			filters = {
				kind: 'service',
				category: 'repair',
				q: 'repair desk',
				vendor: 'local-repair',
				minPriceCents: 100,
				maxPriceCents: 10000,
				sort: 'price_asc',
			}
		const r = await repository.createSavedSearch(c.session.id, randomUUID(), { filters })
		await repository.db.savedSearch.create({ data: { userId: c.user.id, workspaceId: c.workspace.id, kind: 'product', query: 'chair' } })
		const read = await repository.listSavedSearches(c.session.id)
		expect(read.searches).toHaveLength(2)
		expect(read.searches.find((s) => s.id === r.id)?.filters).toEqual(filters)
		expect(read.searches.find((s) => s.id !== r.id)?.filters).toEqual({ kind: 'product', q: 'chair', sort: 'newest' })
	})
	test('same-key replay is once only and a removed search never reappears through replay', async () => {
		const c = await customer(),
			key = randomUUID(),
			input = { filters: { kind: 'product', q: 'desk' } },
			r = await repository.createSavedSearch(c.session.id, key, input)
		expect(await repository.createSavedSearch(c.session.id, key, input)).toMatchObject({ id: r.id, saved: true, replayed: true })
		const removal = randomUUID()
		await repository.removeSavedSearch(c.session.id, removal, r.id)
		expect(await repository.removeSavedSearch(c.session.id, removal, r.id)).toMatchObject({ saved: false, replayed: true })
		expect(await repository.createSavedSearch(c.session.id, key, input)).toMatchObject({ saved: false, replayed: true })
		expect((await repository.listSavedSearches(c.session.id)).searches).toHaveLength(0)
	})
	test('another Customer or workspace cannot read or remove owned saved searches', async () => {
		const c = await customer(),
			other = await customer(),
			r = await repository.createSavedSearch(c.session.id, randomUUID(), { filters: { q: 'desk' } })
		expect((await repository.listSavedSearches(other.session.id)).searches).toHaveLength(0)
		await expect(repository.removeSavedSearch(other.session.id, randomUUID(), r.id)).rejects.toThrow(AccessDeniedError)
		await repository.db.session.update({ where: { id: c.session.id }, data: { workspaceId: other.workspace.id } })
		expect((await repository.listSavedSearches(c.session.id)).searches).toHaveLength(0)
		await expect(repository.removeSavedSearch(c.session.id, randomUUID(), r.id)).rejects.toThrow(AccessDeniedError)
	})
	test('rejects unknown filters, reversed price range and caller-supplied ownership', async () => {
		const c = await customer()
		for (const input of [
			{ filters: { kind: 'unknown' } },
			{ filters: { q: 'desk', cursor: randomUUID() } },
			{ filters: { minPriceCents: 100, maxPriceCents: 50 } },
			{ filters: { q: 'desk' }, userId: randomUUID() },
		])
			await expect(repository.createSavedSearch(c.session.id, randomUUID(), input)).rejects.toThrow()
		expect((await repository.listSavedSearches(c.session.id)).searches).toHaveLength(0)
	})
})

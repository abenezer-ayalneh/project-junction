import {
	type AccessContext,
	IdempotencyKeySchema,
	SavedSearchCommandSchema,
	SavedSearchFiltersSchema,
	SavedSearchListSchema,
	SavedSearchResultSchema,
} from 'contracts'
import { z } from 'zod'

import { AccessDeniedError } from './access.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsJson } from './goods-support.js'
export class SavedEngagement {
	constructor(private readonly deps: GoodsDependencies) {}
	private customer(c: AccessContext) {
		if (c.activeVendorId) throw new AccessDeniedError('Select Customer access to manage saved searches.')
		return c.actor.userId
	}
	async list(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s),
				userId = this.customer(c)
			const rows = await tx.savedSearch.findMany({
				where: { userId, workspaceId: c.workspaceId },
				orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
				take: 100,
			})
			return SavedSearchListSchema.parse({
				searches: rows.map((r) => ({
					id: r.id,
					filters: SavedSearchFiltersSchema.parse(
						r.filters ?? {
							...(r.kind ? { kind: r.kind } : {}),
							...(r.category ? { category: r.category } : {}),
							...(r.query ? { q: r.query } : {}),
						},
					),
					createdAt: r.createdAt.toISOString(),
				})),
			})
		})
	}
	async create(s: string | undefined, k: string | undefined, input: unknown) {
		const command = SavedSearchCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s),
				userId = this.customer(c)
			await this.deps.lockWorkspace(tx, c.workspaceId)
			const result = await this.deps.replay(tx, c, key, 'POST /v1/customer/saved-searches', command, async () => {
				if ((await tx.savedSearch.count({ where: { userId, workspaceId: c.workspaceId } })) >= 100)
					throw new GoodsCheckoutConflictError('Remove a saved search before adding another.')
				const row = await tx.savedSearch.create({
					data: {
						userId,
						workspaceId: c.workspaceId,
						kind: command.filters.kind,
						category: command.filters.category,
						query: command.filters.q,
						filters: goodsJson(command.filters),
						createdAt: this.deps.now(),
					},
				})
				await goodsAudit(tx, c.workspaceId, userId, 'engagement.search-saved', { searchId: row.id })
				return { id: row.id }
			})
			const row = await tx.savedSearch.findFirst({ where: { id: result.outcome.id, userId, workspaceId: c.workspaceId } })
			return SavedSearchResultSchema.parse({ id: result.outcome.id, saved: !!row, replayed: result.replayed })
		})
	}
	async remove(s: string | undefined, k: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s),
				userId = this.customer(c)
			await this.deps.lockWorkspace(tx, c.workspaceId)
			// A gone record can be recovered only through its own scoped idempotency receipt.
			const result = await this.deps.replay(tx, c, key, 'POST /v1/customer/saved-searches/:id/remove', { id }, async () => {
				const row = await tx.savedSearch.findFirst({ where: { id, userId, workspaceId: c.workspaceId } })
				if (!row) throw new AccessDeniedError()
				await tx.savedSearch.delete({ where: { id } })
				await goodsAudit(tx, c.workspaceId, userId, 'engagement.search-removed', { searchId: id })
				return { id }
			})
			return SavedSearchResultSchema.parse({ id: result.outcome.id, saved: false, replayed: result.replayed })
		})
	}
}

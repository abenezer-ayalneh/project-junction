import {
	type AccessContext,
	ContentDecisionSchema,
	IdempotencyKeySchema,
	VendorUpdateListSchema,
	VendorUpdateReadSchema,
	VendorUpdateResultSchema,
	VendorUpdateSubmitSchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma, type VendorUpdate } from '../../generated/prisma/index.js'
import { AccessDeniedError } from './access.js'
import { engagementLock, engagementMfa, engagementOwner, engagementTrust } from './engagement-authority.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit } from './goods-support.js'
type Tx = Prisma.TransactionClient
export class VendorUpdates {
	constructor(private readonly deps: GoodsDependencies) {}
	private async vendor(tx: Tx, id: string, published = false) {
		const v = await tx.vendor.findFirst({
			where: { id, workspace: { kind: 'real' }, ...(published ? { applicationState: 'approved', publishedAt: { not: null } } : {}) },
		})
		if (!v) throw new AccessDeniedError()
		return v
	}
	private async view(tx: Tx, r: VendorUpdate, privileged = false) {
		const events = await tx.vendorUpdateEvent.findMany({ where: { updateId: r.id }, orderBy: { version: 'asc' } })
		return VendorUpdateReadSchema.parse({
			...r,
			createdAt: r.createdAt.toISOString(),
			events: events.map((e) => ({
				...e,
				reason: e.action === 'report' && !privileged ? 'A private report was submitted.' : e.reason,
				occurredAt: e.occurredAt.toISOString(),
			})),
		})
	}
	private async event(
		tx: Tx,
		c: AccessContext,
		r: VendorUpdate,
		role: 'vendor' | 'customer' | 'trust',
		action: string,
		reason: string,
		key: string,
		decision?: string,
	) {
		await tx.vendorUpdateEvent.create({
			data: { updateId: r.id, version: r.version, actorId: c.actor.userId, actorRole: role, action, reason, decision, occurredAt: this.deps.now() },
		})
		const v = await this.vendor(tx, r.vendorId)
		await goodsAudit(tx, v.workspaceId, c.actor.userId, 'vendor-update.' + action, { updateId: r.id, version: r.version, policyId: 'POL-TRUST-001' })
		await goodsEmit(tx, () => this.deps.now(), v.workspaceId, 'VendorUpdateRecorded', r.id, r.version, key, { updateId: r.id, action })
	}
	async submit(s: string | undefined, k: string | undefined, idInput: string, input: unknown) {
		const vendorId = z.string().uuid().parse(idInput),
			cmd = VendorUpdateSubmitSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s),
				v = await this.vendor(tx, vendorId, true)
			if (!engagementOwner(c, v.id, v.workspaceId)) throw new AccessDeniedError()
			if (cmd.listingId && !(await tx.listing.findFirst({ where: { id: cmd.listingId, vendorId, state: 'published' } }))) throw new AccessDeniedError()
			const result = await this.deps.replay(tx, c, key, 'POST /v1/vendors/:vendorId/updates', { vendorId, cmd }, async () => {
				const r = await tx.vendorUpdate.create({
					data: { vendorId, listingId: cmd.listingId ?? null, authorId: c.actor.userId, text: cmd.text, createdAt: this.deps.now() },
				})
				await this.event(tx, c, r, 'vendor', 'submit', 'Vendor update submitted for human moderation.', key)
				return { id: r.id }
			})
			return VendorUpdateResultSchema.parse({
				...(await this.view(tx, await tx.vendorUpdate.findUniqueOrThrow({ where: { id: result.outcome.id } }))),
				replayed: result.replayed,
			})
		})
	}
	async read(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await tx.vendorUpdate.findUnique({ where: { id } })
			if (!r) throw new AccessDeniedError()
			const v = await this.vendor(tx, r.vendorId)
			if (!engagementOwner(c, v.id, v.workspaceId)) await engagementTrust(tx, c, v.workspaceId, this.deps)
			return this.view(tx, r, !engagementOwner(c, v.id, v.workspaceId))
		})
	}
	async privateList(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				v = await this.vendor(tx, id)
			if (!engagementOwner(c, v.id, v.workspaceId)) await engagementTrust(tx, c, v.workspaceId, this.deps)
			const rows = await tx.vendorUpdate.findMany({ where: { vendorId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
			const updates = []
			for (const r of rows) updates.push(await this.view(tx, r, !engagementOwner(c, v.id, v.workspaceId)))
			return { updates }
		})
	}
	async command(s: string | undefined, k: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			cmd = ContentDecisionSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await tx.vendorUpdate.findUnique({ where: { id } })
			if (!r) throw new AccessDeniedError()
			const v = await this.vendor(tx, r.vendorId)
			let role: 'customer' | 'vendor' | 'trust'
			if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
				await engagementTrust(tx, c, v.workspaceId, this.deps, r.authorId)
				engagementMfa(c, this.deps)
				role = 'trust'
			} else if (cmd.action === 'appeal') {
				if (!engagementOwner(c, v.id, v.workspaceId)) throw new AccessDeniedError()
				role = 'vendor'
			} else {
				if (engagementOwner(c, v.id, v.workspaceId)) role = 'vendor'
				else {
					if (c.activeVendorId) throw new AccessDeniedError()
					await this.vendor(tx, v.id, true)
					if (r.state !== 'published') throw new AccessDeniedError()
					role = 'customer'
				}
			}
			const result = await this.deps.replay(tx, c, key, 'POST /v1/vendor-updates/:id/commands', { id, cmd }, async () => {
				if (r.version !== cmd.expectedVersion) throw new GoodsCheckoutConflictError('Vendor update changed. Reload before retrying.')
				let state = r.state,
					appealState = r.appealState
				if (cmd.action === 'appeal') {
					if (!['hidden', 'rejected'].includes(state) || appealState !== 'none') throw new GoodsCheckoutConflictError('Update is not appealable.')
					appealState = 'open'
				} else if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
					if ((cmd.action === 'resolve_appeal') !== (appealState === 'open')) throw new GoodsCheckoutConflictError('Use the current appeal workflow.')
					if (cmd.action === 'resolve_appeal') {
						const original = await tx.vendorUpdateEvent.findFirst({ where: { updateId: id, action: 'moderate' }, orderBy: { version: 'desc' } })
						if (!original || original.actorId === c.actor.userId) throw new AccessDeniedError('Appeal requires an independent reviewer.')
						appealState = 'closed'
					}
					state = cmd.decision === 'publish' ? 'published' : cmd.decision === 'hide' ? 'hidden' : 'rejected'
				} else if (state !== 'published') throw new GoodsCheckoutConflictError('Only published updates may be reported.')
				const row = await tx.vendorUpdate.update({ where: { id }, data: { state, appealState, version: { increment: 1 } } })
				await this.event(tx, c, row, role, cmd.action, cmd.reason, key, 'decision' in cmd ? cmd.decision : undefined)
				return { id }
			})
			const row = await tx.vendorUpdate.findUniqueOrThrow({ where: { id } })
			// Reporters receive no other participants' private moderation history.
			if (role === 'customer') return { id, version: row.version, replayed: result.replayed }
			return VendorUpdateResultSchema.parse({ ...(await this.view(tx, row, role === 'trust')), replayed: result.replayed })
		})
	}
	async publicList(idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			await this.vendor(tx, id, true)
			return VendorUpdateListSchema.parse({
				updates: (
					await tx.vendorUpdate.findMany({
						where: { vendorId: id, state: 'published', OR: [{ listingId: null }, { listing: { state: 'published' } }] },
						orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
						take: 100,
					})
				).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
			})
		})
	}
	async followed(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s)
			if (c.activeVendorId) throw new AccessDeniedError()
			const ids = (
				await tx.vendorFollow.findMany({
					where: {
						userId: c.actor.userId,
						vendor: { workspaceId: c.workspaceId, applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: 'real' } },
					},
					select: { vendorId: true },
				})
			).map((r) => r.vendorId)
			return VendorUpdateListSchema.parse({
				updates: (
					await tx.vendorUpdate.findMany({
						where: { vendorId: { in: ids }, state: 'published', OR: [{ listingId: null }, { listing: { state: 'published' } }] },
						orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
						take: 100,
					})
				).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
			})
		})
	}
}

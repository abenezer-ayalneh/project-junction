import {
	type AccessContext,
	IdempotencyKeySchema,
	InquiryCommandSchema,
	InquiryListSchema,
	InquiryOpenSchema,
	InquiryReadSchema,
	InquiryResultSchema,
} from 'contracts'
import { z } from 'zod'

import { type OfferingInquiry, type Prisma } from '../../generated/prisma/index.js'
import { AccessDeniedError } from './access.js'
import { engagementLock, engagementMfa, engagementOwner, engagementTrust } from './engagement-authority.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit, goodsJson } from './goods-support.js'
type Tx = Prisma.TransactionClient
export class OfferingInquiries {
	constructor(private readonly deps: GoodsDependencies) {}
	private async target(tx: Tx, id: string, published = false) {
		const l = await tx.listing.findFirst({
			where: {
				id,
				vendor: { workspace: { kind: 'real' }, ...(published ? { applicationState: 'approved', publishedAt: { not: null } } : {}) },
				...(published ? { state: 'published' } : {}),
			},
			include: { vendor: true },
		})
		if (!l) throw new AccessDeniedError()
		return l
	}
	private async role(tx: Tx, c: AccessContext, r: OfferingInquiry) {
		if (!c.activeVendorId && c.actor.userId === r.customerId && c.workspaceId === r.customerWorkspaceId) return 'customer' as const
		const l = await this.target(tx, r.listingId)
		if (engagementOwner(c, r.vendorId, l.vendor.workspaceId)) return 'vendor' as const
		await engagementTrust(tx, c, l.vendor.workspaceId, this.deps, r.customerId)
		return 'trust' as const
	}
	private async view(tx: Tx, r: OfferingInquiry, role: 'customer' | 'vendor' | 'trust', actorId: string) {
		const events = await tx.inquiryEvent.findMany({ where: { inquiryId: r.id }, orderBy: { version: 'asc' } })
		return InquiryReadSchema.parse({
			...r,
			events: events.map((e) => {
				const protectedReport = e.action === 'report' && role !== 'trust' && e.actorId !== actorId
				const hidden = r.state === 'restricted' && role !== 'trust' && e.actorId !== actorId
				return {
					id: e.id,
					version: e.version,
					action: protectedReport ? 'reported' : e.action,
					actorRole: e.actorRole,
					text: hidden ? null : e.text,
					mediaIds: hidden ? [] : e.mediaIds,
					reason: protectedReport ? 'A private report was submitted.' : e.reason,
					occurredAt: e.occurredAt.toISOString(),
				}
			}),
		})
	}
	private async row(tx: Tx, id: string) {
		const r = await tx.offeringInquiry.findUnique({ where: { id } })
		if (!r) throw new AccessDeniedError()
		return r
	}
	private async writable(tx: Tx, r: OfferingInquiry) {
		await this.target(tx, r.listingId, true)
		if (r.state !== 'open' || r.customerBlocked || r.vendorBlocked) throw new GoodsCheckoutConflictError('This inquiry cannot receive messages.')
	}
	private async event(
		tx: Tx,
		c: AccessContext,
		r: OfferingInquiry,
		role: 'customer' | 'vendor' | 'trust',
		action: string,
		key: string,
		input: { text?: string; mediaIds?: string[]; reason?: string; outcome?: unknown },
	) {
		await tx.inquiryEvent.create({
			data: {
				inquiryId: r.id,
				version: r.version,
				actorId: c.actor.userId,
				actorRole: role,
				action,
				text: input.text,
				mediaIds: input.mediaIds ?? [],
				reason: input.reason,
				outcome: input.outcome === undefined ? undefined : goodsJson(input.outcome),
				occurredAt: this.deps.now(),
			},
		})
		await goodsAudit(tx, r.customerWorkspaceId, c.actor.userId, 'inquiry.' + action, { inquiryId: r.id, version: r.version, policyId: 'POL-TRUST-001' })
		// Scoped private content is fetched through REST, never copied into notifications.
		await goodsEmit(tx, () => this.deps.now(), r.customerWorkspaceId, 'InquiryRecorded', r.id, r.version, key, { inquiryId: r.id, action })
	}
	async open(s: string | undefined, k: string | undefined, idInput: string, input: unknown) {
		const listingId = z.string().uuid().parse(idInput),
			cmd = InquiryOpenSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s),
				l = await this.target(tx, listingId, true)
			if (c.activeVendorId || (await tx.vendorMembership.findFirst({ where: { userId: c.actor.userId, vendorId: l.vendorId, revokedAt: null } })))
				throw new AccessDeniedError()
			const result = await this.deps.replay(tx, c, key, 'POST /v1/listings/:listingId/inquiries', { listingId, cmd }, async () => {
				if (
					await tx.offeringInquiry.findUnique({
						where: { customerId_customerWorkspaceId_listingId: { customerId: c.actor.userId, customerWorkspaceId: c.workspaceId, listingId } },
					})
				)
					throw new GoodsCheckoutConflictError('This offering already has your inquiry. Open its current history.')
				const r = await tx.offeringInquiry.create({
					data: {
						listingId,
						vendorId: l.vendorId,
						customerId: c.actor.userId,
						customerWorkspaceId: c.workspaceId,
						offeringSnapshot: { kind: l.kind, title: l.title, version: l.version },
						createdAt: this.deps.now(),
					},
				})
				await this.event(tx, c, r, 'customer', 'open', key, { text: cmd.text })
				return { id: r.id }
			})
			return InquiryResultSchema.parse({
				...(await this.view(tx, await this.row(tx, result.outcome.id), 'customer', c.actor.userId)),
				replayed: result.replayed,
			})
		})
	}
	async read(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await this.row(tx, id)
			return this.view(tx, r, await this.role(tx, c, r), c.actor.userId)
		})
	}
	async list(s: string | undefined, idInput: string) {
		const listingId = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				l = await this.target(tx, listingId)
			let where: Prisma.OfferingInquiryWhereInput = { listingId, customerId: c.actor.userId, customerWorkspaceId: c.workspaceId }
			if (engagementOwner(c, l.vendorId, l.vendor.workspaceId)) where = { listingId, vendorId: l.vendorId }
			else {
				const g = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
				if (g && !g.revokedAt && g.expiresAt > this.deps.now()) {
					await engagementTrust(tx, c, l.vendor.workspaceId, this.deps)
					where = { listingId, customerId: { not: c.actor.userId } }
				} else if (c.activeVendorId) throw new AccessDeniedError()
			}
			const rows = await tx.offeringInquiry.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
			const inquiries = []
			for (const r of rows) inquiries.push(await this.view(tx, r, await this.role(tx, c, r), c.actor.userId))
			return InquiryListSchema.parse({ inquiries })
		})
	}
	async authorizeUpload(tx: Tx, c: AccessContext, idInput: string) {
		const id = z.string().uuid().parse(idInput),
			r = await this.row(tx, id),
			role = await this.role(tx, c, r)
		if (role === 'trust') throw new AccessDeniedError()
		await this.writable(tx, r)
		return r
	}
	async authorizeMediaReview(tx: Tx, c: AccessContext, id: string) {
		const r = await this.row(tx, id),
			l = await this.target(tx, r.listingId)
		await engagementTrust(tx, c, l.vendor.workspaceId, this.deps, r.customerId)
		engagementMfa(c, this.deps)
		return r
	}
	private async attachments(tx: Tx, c: AccessContext, r: OfferingInquiry, ids: string[]) {
		if (new Set(ids).size !== ids.length) throw new GoodsCheckoutConflictError('Duplicate attachment.')
		if (
			(await tx.mediaAsset.count({
				where: {
					id: { in: ids },
					kind: 'inquiry_image',
					inquiryId: r.id,
					listingId: r.listingId,
					uploaderId: c.actor.userId,
					state: 'ready',
					scanVerdict: 'clean',
					retentionDeletedAt: null,
				},
			})) !== ids.length
		)
			throw new AccessDeniedError('Only your scanned and moderated inquiry attachments may be sent.')
	}
	async mediaQueue(s: string | undefined, idInput: string) {
		const listingId = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s),
				l = await this.target(tx, listingId)
			await engagementTrust(tx, c, l.vendor.workspaceId, this.deps)
			engagementMfa(c, this.deps)
			const rows = await tx.mediaAsset.findMany({
				where: {
					listingId,
					kind: 'inquiry_image',
					state: 'needs_moderation',
					uploaderId: { not: c.actor.userId },
					inquiry: { customerId: { not: c.actor.userId } },
				},
				orderBy: { id: 'asc' },
				take: 100,
			})
			return { items: rows.map((r) => ({ id: r.id, inquiryId: r.inquiryId, kind: r.kind, version: r.version, state: r.state })) }
		})
	}
	async mediaAccess(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				m = await tx.mediaAsset.findFirst({ where: { id, kind: 'inquiry_image', state: 'ready', scanVerdict: 'clean', retentionDeletedAt: null } })
			if (!m?.inquiryId || !m.renditionKey) throw new AccessDeniedError()
			const r = await this.row(tx, m.inquiryId),
				role = await this.role(tx, c, r)
			if (role !== 'trust' && m.uploaderId !== c.actor.userId) {
				if (r.state === 'restricted' || !(await tx.inquiryEvent.findFirst({ where: { inquiryId: r.id, mediaIds: { has: id } } })))
					throw new AccessDeniedError()
			}
			return { renditionKey: m.renditionKey }
		})
	}
	async command(s: string | undefined, k: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			cmd = InquiryCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await this.row(tx, id),
				role = await this.role(tx, c, r)
			if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
				if (role !== 'trust') throw new AccessDeniedError()
				engagementMfa(c, this.deps)
			} else if (role === 'trust') throw new AccessDeniedError()
			const result = await this.deps.replay(tx, c, key, 'POST /v1/inquiries/:id/commands', { id, cmd }, async () => {
				if (r.version !== cmd.expectedVersion) throw new GoodsCheckoutConflictError('Inquiry changed. Reload before retrying.')
				let state = r.state,
					appealState = r.appealState,
					customerBlocked = r.customerBlocked,
					vendorBlocked = r.vendorBlocked
				if (cmd.action === 'message') {
					await this.writable(tx, r)
					await this.attachments(tx, c, r, cmd.mediaIds)
				} else if (cmd.action === 'block') {
					if (role === 'customer') customerBlocked = cmd.blocked
					else if (role === 'vendor') vendorBlocked = cmd.blocked
				} else if (cmd.action === 'appeal') {
					if (state !== 'restricted' || appealState !== 'none') throw new GoodsCheckoutConflictError('Inquiry is not appealable.')
					appealState = 'open'
				} else if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
					if ((cmd.action === 'resolve_appeal') !== (appealState === 'open')) throw new GoodsCheckoutConflictError('Use the current appeal workflow.')
					if (cmd.action === 'resolve_appeal') {
						const original = await tx.inquiryEvent.findFirst({ where: { inquiryId: id, action: 'moderate' }, orderBy: { version: 'desc' } })
						if (!original || original.actorId === c.actor.userId) throw new AccessDeniedError('Appeal requires an independent reviewer.')
						appealState = 'closed'
					}
					state = cmd.state
				}
				const updated = await tx.offeringInquiry.update({
					where: { id },
					data: { state, appealState, customerBlocked, vendorBlocked, version: { increment: 1 } },
				})
				await this.event(tx, c, updated, role, cmd.action, key, {
					...('text' in cmd ? { text: cmd.text, mediaIds: cmd.mediaIds } : {}),
					...('reason' in cmd ? { reason: cmd.reason } : {}),
					...('state' in cmd ? { outcome: { state: cmd.state } } : {}),
					...('blocked' in cmd ? { outcome: { blocked: cmd.blocked } } : {}),
				})
				return { id }
			})
			return InquiryResultSchema.parse({ ...(await this.view(tx, await this.row(tx, id), role, c.actor.userId)), replayed: result.replayed })
		})
	}
}

import {
	type AccessContext,
	BookingSnapshotSchema,
	GoodsQuoteSnapshotSchema,
	IdempotencyKeySchema,
	ReviewCommandSchema,
	ReviewPublicListSchema,
	ReviewReadSchema,
	ReviewResultSchema,
	ReviewSubmitSchema,
	ReviewTargetSchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma, type VerifiedReview } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa, assertScope } from './access.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit } from './goods-support.js'
type Tx = Prisma.TransactionClient
export class VerifiedReviews {
	constructor(private readonly deps: GoodsDependencies) {}
	private async lock(tx: Tx) {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0))`
	}
	private async target(tx: Tx, target: z.infer<typeof ReviewTargetSchema>) {
		if (target.type === 'goods_line') {
			const line = await tx.goodsOrderLine.findUnique({
				where: { id: target.lineId },
				include: { order: { include: { purchase: true, fulfillment: { include: { delivery: true } } } } },
			})
			if (!line) throw new AccessDeniedError()
			const snapshot = GoodsQuoteSnapshotSchema.shape.groups.element.shape.lines.element.parse(line.snapshot),
				f = line.order.fulfillment
			const quantities = z
				.array(z.object({ lineId: z.string().uuid(), quantity: z.number().int().positive() }))
				.safeParse(f?.delivery?.quantitySnapshot ?? f?.quantitySnapshot)
			return {
				componentType: target.type,
				componentId: line.id,
				listingId: snapshot.listingId,
				customerId: line.order.purchase.customerId,
				customerWorkspaceId: line.order.purchase.workspaceId,
				vendorId: line.order.vendorId,
				vendorWorkspaceId: line.order.vendorWorkspaceId,
				eligible:
					!!f?.handoffAt &&
					(f.state === 'collected' || f.delivery?.state === 'delivered') &&
					quantities.success &&
					quantities.data.some((q) => q.lineId === line.id),
				staff: false,
			}
		}
		const b = await tx.booking.findUnique({ where: { id: target.bookingId }, include: { hold: true, attendance: true } })
		if (!b) throw new AccessDeniedError()
		const snapshot = BookingSnapshotSchema.parse(b.snapshot),
			vendor = await tx.vendor.findUniqueOrThrow({ where: { id: b.hold.vendorId } })
		return {
			componentType: target.type,
			componentId: b.id,
			listingId: snapshot.listingId,
			customerId: b.hold.customerId,
			customerWorkspaceId: b.hold.workspaceId,
			vendorId: vendor.id,
			vendorWorkspaceId: vendor.workspaceId,
			eligible: b.state === 'completed' && !!b.attendance?.completedAt,
			staff: true,
		}
	}
	private customer(c: AccessContext, r: Pick<VerifiedReview, 'customerId' | 'customerWorkspaceId'>) {
		return !c.activeVendorId && c.actor.userId === r.customerId && c.workspaceId === r.customerWorkspaceId
	}
	private async operator(tx: Tx, c: AccessContext, r: { vendorWorkspaceId: string; customerId: string | null }) {
		if (
			c.activeVendorId ||
			c.actor.userId === r.customerId ||
			(await tx.vendorMembership.findFirst({ where: { userId: c.actor.userId, revokedAt: null } }))
		)
			throw new AccessDeniedError()
		await tx.$queryRaw`SELECT id FROM trust_grants WHERE user_id=${c.actor.userId}::uuid AND workspace_id=${c.workspaceId}::uuid FOR SHARE`
		const g = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
		if (
			!g ||
			g.revokedAt ||
			g.expiresAt <= this.deps.now() ||
			!g.vendorWorkspaceIds.includes(r.vendorWorkspaceId) ||
			!(await tx.workspace.findFirst({ where: { id: c.workspaceId, kind: 'real' } }))
		)
			throw new AccessDeniedError()
		return 'trust' as const
	}
	private async role(tx: Tx, c: AccessContext, r: VerifiedReview) {
		if (this.customer(c, r)) return 'customer' as const
		if (c.activeVendorId === r.vendorId && c.memberships.some((m) => m.active && m.vendorId === r.vendorId && m.role === 'vendor_owner')) {
			assertScope(c, { workspaceId: r.vendorWorkspaceId, vendorId: r.vendorId })
			return 'vendor' as const
		}
		return this.operator(tx, c, r)
	}
	private async view(tx: Tx, r: VerifiedReview, role: string) {
		const events = await tx.reviewEvent.findMany({ where: { reviewId: r.id }, orderBy: { version: 'asc' } })
		return ReviewReadSchema.parse({
			...r,
			target: r.componentType === 'goods_line' ? { type: 'goods_line', lineId: r.componentId } : { type: 'booking', bookingId: r.componentId },
			staffFeedback: role === 'customer' || role === 'trust' ? r.staffFeedback : null,
			events: events.map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() })),
		})
	}
	private async media(tx: Tx, r: Pick<VerifiedReview, 'mediaIds' | 'customerId' | 'listingId'>) {
		if (new Set(r.mediaIds).size !== r.mediaIds.length) throw new GoodsCheckoutConflictError('Duplicate media.')
		if (
			(await tx.mediaAsset.count({
				where: {
					id: { in: r.mediaIds },
					listingId: r.listingId,
					uploaderId: r.customerId,
					kind: 'review_image',
					state: 'ready',
					scanVerdict: 'clean',
					retentionDeletedAt: null,
				},
			})) !== r.mediaIds.length
		)
			throw new AccessDeniedError('Only owned scanned and moderated offering media can be attached.')
	}
	private async event(
		tx: Tx,
		c: AccessContext,
		r: VerifiedReview,
		role: 'customer' | 'vendor' | 'trust',
		action: string,
		reason: string,
		key: string,
		decision?: string,
	) {
		await tx.reviewEvent.create({
			data: { reviewId: r.id, version: r.version, actorId: c.actor.userId, actorRole: role, action, reason, decision, occurredAt: this.deps.now() },
		})
		// Public/realtime notifications carry no review text, Staff feedback or evidence.
		await goodsAudit(tx, r.vendorWorkspaceId, c.actor.userId, 'review.' + action, { reviewId: r.id, version: r.version, policyId: 'POL-TRUST-001' })
		await goodsEmit(tx, () => this.deps.now(), r.customerWorkspaceId, 'ReviewRecorded', r.id, r.version, key, { reviewId: r.id, action })
	}
	async authorizeMediaReview(tx: Tx, c: AccessContext, listingId: string) {
		const vendor = await tx.vendor.findFirstOrThrow({ where: { listings: { some: { id: listingId } } } })
		await this.operator(tx, c, { vendorWorkspaceId: vendor.workspaceId, customerId: null })
		assertRecentMfa(c, this.deps.now())
	}
	async authorizeMedia(tx: Tx, c: AccessContext, targetInput: unknown) {
		const t = await this.target(tx, ReviewTargetSchema.parse(targetInput))
		if (!this.customer(c, t) || !t.eligible) throw new AccessDeniedError()
		return t.listingId
	}
	async submit(s: string | undefined, k: string | undefined, input: unknown) {
		const cmd = ReviewSubmitSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				t = await this.target(tx, cmd.target)
			if (!this.customer(c, t)) throw new AccessDeniedError()
			if (!t.eligible) throw new GoodsCheckoutConflictError('Complete this component before reviewing it.')
			if (cmd.staffFeedback && !t.staff) throw new GoodsCheckoutConflictError('Staff feedback requires a completed Booking.')
			await this.media(tx, { ...t, mediaIds: cmd.mediaIds })
			const result = await this.deps.replay(tx, c, key, 'POST /v1/reviews', cmd, async () => {
				if (await tx.verifiedReview.findUnique({ where: { componentId: t.componentId } }))
					throw new GoodsCheckoutConflictError('This component already has a review.')
				const scope = {
					componentType: t.componentType,
					componentId: t.componentId,
					listingId: t.listingId,
					customerId: t.customerId,
					customerWorkspaceId: t.customerWorkspaceId,
					vendorId: t.vendorId,
					vendorWorkspaceId: t.vendorWorkspaceId,
				}
				const r = await tx.verifiedReview.create({
					data: {
						...scope,
						qualityRating: cmd.qualityRating,
						vendorRating: cmd.vendorRating,
						text: cmd.text,
						mediaIds: cmd.mediaIds,
						staffFeedback: cmd.staffFeedback ?? null,
						createdAt: this.deps.now(),
					},
				})
				await this.event(tx, c, r, 'customer', 'submit', 'Completed component review submitted.', key)
				return { id: r.id }
			})
			const r = await tx.verifiedReview.findUniqueOrThrow({ where: { id: result.outcome.id } })
			return ReviewResultSchema.parse({ ...(await this.view(tx, r, 'customer')), replayed: result.replayed })
		})
	}
	async list(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true })
			const grant = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
			let where: Prisma.VerifiedReviewWhereInput = { customerId: c.actor.userId, customerWorkspaceId: c.workspaceId }
			if (c.activeVendorId) {
				if (!c.memberships.some((m) => m.active && m.vendorId === c.activeVendorId && m.role === 'vendor_owner')) throw new AccessDeniedError()
				where = { vendorId: c.activeVendorId, vendorWorkspaceId: c.workspaceId }
			} else if (grant && !grant.revokedAt && grant.expiresAt > this.deps.now())
				where = { vendorWorkspaceId: { in: grant.vendorWorkspaceIds }, customerId: { not: c.actor.userId } }
			const rows = await tx.verifiedReview.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
			const reviews = []
			for (const r of rows) reviews.push(await this.view(tx, r, await this.role(tx, c, r)))
			return { reviews }
		})
	}
	async mediaQueue(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s),
				grant = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
			if (!grant || grant.revokedAt || grant.expiresAt <= this.deps.now()) throw new AccessDeniedError()
			const rows = await tx.mediaAsset.findMany({
				where: { kind: 'review_image', state: 'needs_moderation', listing: { vendor: { workspaceId: { in: grant.vendorWorkspaceIds } } } },
				orderBy: { id: 'asc' },
				take: 100,
			})
			for (const r of rows) await this.authorizeMediaReview(tx, c, r.listingId)
			return { items: rows.map((r) => ({ id: r.id, listingId: r.listingId, version: r.version, kind: r.kind, state: r.state })) }
		})
	}
	async read(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await tx.verifiedReview.findUnique({ where: { id } })
			if (!r) throw new AccessDeniedError()
			return this.view(tx, r, await this.role(tx, c, r))
		})
	}
	async command(s: string | undefined, k: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			cmd = ReviewCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				r = await tx.verifiedReview.findUnique({ where: { id } })
			if (!r) throw new AccessDeniedError()
			let role: 'customer' | 'vendor' | 'trust'
			if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
				role = await this.operator(tx, c, r)
				assertRecentMfa(c, this.deps.now())
			} else if (cmd.action === 'appeal') {
				if (!this.customer(c, r)) throw new AccessDeniedError()
				role = 'customer'
			} else {
				role = await this.role(tx, c, r)
			}
			const result = await this.deps.replay(tx, c, key, 'POST /v1/reviews/:id/commands', { id, cmd }, async () => {
				if (r.version !== cmd.expectedVersion) throw new GoodsCheckoutConflictError('Review changed. Reload before retrying.')
				let state = r.state,
					appealState = r.appealState
				if (cmd.action === 'appeal') {
					if (!['hidden', 'rejected'].includes(r.state) || r.appealState !== 'none') throw new GoodsCheckoutConflictError('Review is not appealable.')
					appealState = 'open'
				} else if (cmd.action === 'moderate' || cmd.action === 'resolve_appeal') {
					if ((cmd.action === 'resolve_appeal') !== (r.appealState === 'open'))
						throw new GoodsCheckoutConflictError('Use the current appeal workflow.')
					if (cmd.action === 'resolve_appeal') {
						const original = await tx.reviewEvent.findFirst({ where: { reviewId: id, action: 'moderate' }, orderBy: { version: 'desc' } })
						if (!original || original.actorId === c.actor.userId) throw new AccessDeniedError('Appeal requires an independent reviewer.')
						appealState = 'closed'
					}
					if (cmd.decision === 'publish') await this.media(tx, r)
					state = cmd.decision === 'publish' ? 'published' : cmd.decision === 'hide' ? 'hidden' : 'rejected'
				} else if (r.state !== 'published') throw new GoodsCheckoutConflictError('Only a published review can be reported.')
				const updated = await tx.verifiedReview.update({ where: { id }, data: { state, appealState, version: { increment: 1 } } })
				await this.event(tx, c, updated, role, cmd.action, cmd.reason, key, 'decision' in cmd ? cmd.decision : undefined)
				return { id }
			})
			return ReviewResultSchema.parse({
				...(await this.view(tx, await tx.verifiedReview.findUniqueOrThrow({ where: { id } }), role)),
				replayed: result.replayed,
			})
		})
	}

	async publicList(idInput: string, scope: 'listing' | 'vendor' = 'listing') {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const vendor =
				scope === 'vendor'
					? await tx.vendor.findFirst({ where: { id, applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: 'real' } } })
					: null
			const listing =
				scope === 'listing'
					? await tx.listing.findFirst({
							where: {
								id,
								state: 'published',
								vendor: { applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: 'real' } },
							},
						})
					: null
			if (!listing && !vendor) throw new AccessDeniedError()
			const publicListings =
				scope === 'vendor' ? (await tx.listing.findMany({ where: { vendorId: id, state: 'published' }, select: { id: true } })).map((l) => l.id) : [id]
			const rows = await tx.verifiedReview.findMany({
				where: { listingId: { in: publicListings }, state: 'published' },
				orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
				take: 100,
			})
			const reviews = []
			for (const r of rows) {
				try {
					await this.media(tx, r)
				} catch (error) {
					if (error instanceof AccessDeniedError) continue
					throw error
				}
				reviews.push({
					id: r.id,
					listingId: r.listingId,
					vendorId: r.vendorId,
					qualityRating: r.qualityRating,
					vendorRating: r.vendorRating,
					text: r.text,
					mediaIds: r.mediaIds,
					verified: true as const,
				})
			}
			const [aggregate] = await tx.$queryRaw<Array<{ count: bigint; quality: number | null; vendor: number | null }>>`
 SELECT count(*) AS count,avg(r.quality_rating)::double precision AS quality,avg(r.vendor_rating)::double precision AS vendor
 FROM verified_reviews r JOIN listings l ON l.id=r.listing_id WHERE r.state='published' AND l.state='published'
 AND ((${scope}='listing' AND r.listing_id=${id}::uuid) OR (${scope}='vendor' AND r.vendor_id=${id}::uuid))
 AND NOT EXISTS(SELECT 1 FROM unnest(r.media_ids) AS m(id) WHERE NOT EXISTS(SELECT 1 FROM media_assets a WHERE a.id=m.id AND a.kind='review_image' AND a.uploader_id=r.customer_id AND a.listing_id=r.listing_id AND a.state='ready' AND a.scan_verdict='clean' AND a.retention_deleted_at IS NULL))`
			return ReviewPublicListSchema.parse({
				reviews,
				reputation: { count: Number(aggregate.count), qualityRating: aggregate.quality, vendorRating: aggregate.vendor },
			})
		})
	}
}

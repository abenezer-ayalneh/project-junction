import {
	type AccessContext,
	BookingSnapshotSchema,
	GoodsQuoteSnapshotSchema,
	IdempotencyKeySchema,
	MixedQuoteSnapshotSchema,
	PrivacyHoldCommandSchema,
	PrivacyHoldResultSchema,
	RightsCommandSchema,
	RightsExportSchema,
	RightsHistorySchema,
	RightsRequestCommandSchema,
	RightsRequestSchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma, type RightsRequest } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa } from './access.js'
import { engagementLock, engagementMfa, engagementTrust } from './engagement-authority.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsJson } from './goods-support.js'

const policy = 'junction-retention-v1-draft'
const exclusions = [
	'Credentials and authentication secrets',
	'Provider references and security logic',
	'Other people’s private data',
	'Unrestricted Vendor records and private Staff feedback about others',
]
/** A transport TTL is not a governing business-record retention period. */
const exportLifetimeMs = 15 * 60 * 1000
export class DataRights {
	constructor(
		private readonly deps: GoodsDependencies,
		private readonly databaseUrl: string,
	) {}
	private async recent(tx: Prisma.TransactionClient, c: AccessContext) {
		const auth = await tx.$queryRaw<
			Array<{ createdAt: Date }>
		>`SELECT "createdAt" FROM junction_auth.session WHERE id=${c.session.id} AND "userId"=${c.actor.userId} AND "expiresAt">clock_timestamp()`
		const at = c.session.recentAuthAt ? new Date(c.session.recentAuthAt) : auth[0]?.createdAt
		if (!at || at.getTime() > this.deps.now().getTime() || at.getTime() < this.deps.now().getTime() - exportLifetimeMs)
			throw new AccessDeniedError('Sign in again before managing data requests.')
		if (process.env['JUNCTION_RUNTIME_MODE'] !== 'local') assertRecentMfa(c, this.deps.now())
	}
	private view(r: RightsRequest) {
		return RightsRequestSchema.parse({ ...r, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt?.toISOString() ?? null })
	}
	private async event(tx: Prisma.TransactionClient, r: RightsRequest, action: string) {
		await tx.rightsEvent.create({
			data: {
				requestId: r.id,
				version: r.version,
				action,
				evidence: goodsJson({ state: r.state, blockers: r.blockers, evidence: r.evidence }),
				occurredAt: this.deps.now(),
			},
		})
		await goodsAudit(tx, r.workspaceId, r.userId, `privacy.${action}`, { requestId: r.id, kind: r.kind, state: r.state, version: r.version })
	}
	async hold(s: string | undefined, k: string | undefined, input: unknown) {
		const cmd = PrivacyHoldCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s)
			engagementMfa(c, this.deps)
			if (cmd.action === 'place' && new Date(cmd.nextReviewAt) <= this.deps.now())
				throw new GoodsCheckoutConflictError('Choose a future hold review time.')
			const existing = cmd.action === 'release' ? await tx.privacyHold.findUnique({ where: { id: cmd.holdId } }) : null
			if (cmd.action === 'release' && !existing) throw new AccessDeniedError()
			const target = cmd.action === 'place' ? { userId: cmd.userId, workspaceId: cmd.workspaceId } : existing
			if (!target) throw new AccessDeniedError()
			const { userId, workspaceId } = target
			await engagementTrust(tx, c, workspaceId, this.deps, userId)
			if (!(await tx.session.findFirst({ where: { userId, workspaceId } }))) throw new AccessDeniedError()
			const result = await this.deps.replay(tx, c, key, 'POST /v1/privacy/holds', cmd, async () => {
				if (existing?.releasedAt) throw new GoodsCheckoutConflictError('This hold is already released.')
				const hold =
					cmd.action === 'place'
						? await tx.privacyHold.create({
								data: {
									userId,
									workspaceId,
									purpose: cmd.reason,
									authority: c.actor.userId,
									reference: cmd.reference,
									nextReviewAt: new Date(cmd.nextReviewAt),
									recordClasses: cmd.recordClasses,
									createdAt: this.deps.now(),
								},
							})
						: await tx.privacyHold.update({ where: { id: cmd.holdId }, data: { releasedAt: this.deps.now() } })
				await goodsAudit(tx, workspaceId, c.actor.userId, 'privacy.hold-' + cmd.action, { holdId: hold.id, userId, reason: cmd.reason })
				return { id: hold.id }
			})
			const row = await tx.privacyHold.findUniqueOrThrow({ where: { id: result.outcome.id } })
			return PrivacyHoldResultSchema.parse({ id: row.id, active: !row.releasedAt, replayed: result.replayed })
		})
	}
	async history(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true })
			return RightsHistorySchema.parse({
				requests: (
					await tx.rightsRequest.findMany({
						where: { userId: c.actor.userId, workspaceId: c.workspaceId },
						orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
						take: 100,
					})
				).map((r) => this.view(r)),
				policy,
				policyAdopted: false,
				accountRequestPendingElsewhere: !!(await tx.rightsRequest.findFirst({
					where: { userId: c.actor.userId, workspaceId: { not: c.workspaceId }, state: { in: ['pending', 'blocked', 'ready'] } },
				})),
			})
		})
	}
	async request(s: string | undefined, k: string | undefined, input: unknown) {
		const cmd = RightsRequestCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(k)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true })
			await this.recent(tx, c)
			const result = await this.deps.replay(tx, c, key, 'POST /v1/privacy/requests', cmd, async () => {
				await this.expire(tx)
				if (await tx.rightsRequest.findFirst({ where: { userId: c.actor.userId, state: { in: ['pending', 'blocked', 'ready'] } } }))
					throw new GoodsCheckoutConflictError('Finish or cancel the active data request first.')
				const r = await tx.rightsRequest.create({
					data: {
						userId: c.actor.userId,
						workspaceId: c.workspaceId,
						kind: cmd.kind,
						reason: cmd.reason,
						evidence: goodsJson({ policy, policyAdopted: false }),
						createdAt: this.deps.now(),
					},
				})
				await this.event(tx, r, 'requested')
				return { id: r.id }
			})
			return this.view(await tx.rightsRequest.findUniqueOrThrow({ where: { id: result.outcome.id } }))
		})
	}
	async command(s: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			cmd = RightsCommandSchema.parse(input)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true })
			await this.recent(tx, c)
			const r = await tx.rightsRequest.findFirst({ where: { id, userId: c.actor.userId, workspaceId: c.workspaceId } })
			if (!r) throw new AccessDeniedError()
			if (r.version !== cmd.expectedVersion || !['pending', 'blocked', 'ready'].includes(r.state))
				throw new GoodsCheckoutConflictError('Refresh the data request before trying again.')
			if (cmd.action === 'retry' && r.state !== 'blocked') throw new GoodsCheckoutConflictError('Only blocked requests can be retried.')
			const next = await tx.rightsRequest.update({
				where: { id },
				data: { state: cmd.action === 'cancel' ? 'cancelled' : 'pending', artifact: PrismaNull(), expiresAt: null, version: { increment: 1 } },
			})
			await this.event(tx, next, cmd.action)
			return this.view(next)
		})
	}
	async download(s: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true })
			await this.recent(tx, c)
			const r = await tx.rightsRequest.findFirst({
				where: { id, userId: c.actor.userId, workspaceId: c.workspaceId, kind: 'export', state: 'ready', expiresAt: { gt: this.deps.now() } },
			})
			if (!r?.artifact) throw new AccessDeniedError('This export is unavailable or has expired.')
			await goodsAudit(tx, c.workspaceId, c.actor.userId, 'privacy.export-downloaded', { requestId: id })
			return RightsExportSchema.parse(r.artifact)
		})
	}
	private async expire(tx: Prisma.TransactionClient) {
		for (const r of await tx.rightsRequest.findMany({ where: { state: 'ready', expiresAt: { lte: this.deps.now() } }, take: 100 })) {
			const next = await tx.rightsRequest.update({ where: { id: r.id }, data: { state: 'expired', artifact: PrismaNull(), version: { increment: 1 } } })
			await this.event(tx, next, 'export-expired')
		}
	}
	private async buildExport(tx: Prisma.TransactionClient, r: RightsRequest) {
		const userId = r.userId,
			workspaceId = r.workspaceId
		const authProfile = await tx.$queryRaw<Array<{ name: string; image: string | null }>>`SELECT name,image FROM junction_auth."user" WHERE id=${userId}`
		const profile = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, createdAt: true } })
		const memberships = await tx.vendorMembership.findMany({
			where: { userId, vendor: { workspaceId } },
			select: { vendorId: true, role: true, revokedAt: true, locationIds: true },
		})
		const staff = await tx.staff.findMany({
			where: { userId, vendor: { workspaceId } },
			select: { id: true, vendorId: true, displayName: true, publicConsentAt: true },
		})
		const preferences = await tx.discoveryPreference.findMany({ where: { userId, workspaceId }, select: { personalizationOptIn: true, updatedAt: true } })
		const notificationPreferences = await tx.notificationPreference.findMany({
			where: { userId, workspaceId },
			select: { emailOptIn: true, updatesOptIn: true, updatedAt: true },
		})
		const saves = await tx.savedListing.findMany({ where: { userId, listing: { vendor: { workspaceId } } }, select: { listingId: true, createdAt: true } })
		const follows = await tx.vendorFollow.findMany({ where: { userId, vendor: { workspaceId } }, select: { vendorId: true, createdAt: true } })
		const searches = await tx.savedSearch.findMany({
			where: { userId, workspaceId },
			select: { id: true, filters: true, query: true, kind: true, category: true, createdAt: true },
		})
		const goods = await tx.goodsPurchase.findMany({
			where: { customerId: userId, workspaceId },
			select: { id: true, paidAt: true, snapshot: true, orders: { select: { id: true, vendorId: true, state: true } } },
		})
		const purchases = await tx.mixedPurchase.findMany({ where: { customerId: userId, workspaceId }, select: { id: true, paidAt: true, snapshot: true } })
		const bookings = await tx.booking.findMany({
			where: { hold: { customerId: userId, workspaceId } },
			select: { id: true, state: true, confirmedAt: true, snapshot: true, currentSnapshot: true },
		})
		const reviews = await tx.verifiedReview.findMany({
			where: { customerId: userId, customerWorkspaceId: workspaceId },
			select: { id: true, componentId: true, qualityRating: true, vendorRating: true, text: true, staffFeedback: true, state: true, createdAt: true },
		})
		const inquiries = await tx.offeringInquiry.findMany({
			where: { customerId: userId, customerWorkspaceId: workspaceId },
			select: {
				id: true,
				listingId: true,
				state: true,
				createdAt: true,
				events: {
					where: { actorId: userId, actorRole: { in: ['customer', 'vendor'] } },
					select: { action: true, text: true, reason: true, occurredAt: true },
				},
			},
		})
		const cases = await tx.supportCase.findMany({
			where: { customerId: userId, customerWorkspaceId: workspaceId },
			select: {
				id: true,
				kind: true,
				state: true,
				createdAt: true,
				events: { where: { actorId: userId, actorRole: { in: ['customer', 'vendor'] } }, select: { action: true, occurredAt: true } },
			},
		})
		const notifications = await tx.notification.findMany({
			where: { userId, workspaceId },
			select: { id: true, kind: true, state: true, createdAt: true, seenAt: true },
		})
		// Audit payloads are intentionally excluded: actor attribution does not confer entitlement to security logic or other parties' data.
		const authoredMessages = await tx.inquiryEvent.findMany({
			where: {
				actorId: userId,
				actorRole: { in: ['customer', 'vendor'] },
				inquiry: { OR: [{ customerWorkspaceId: workspaceId }, { vendor: { workspaceId } }] },
			},
			select: { inquiryId: true, action: true, text: true, reason: true, occurredAt: true },
		})
		const authoredCaseEvents = await tx.supportCaseEvent.findMany({
			where: {
				actorId: userId,
				actorRole: { in: ['customer', 'vendor'] },
				case: { OR: [{ customerWorkspaceId: workspaceId }, { vendorWorkspaceId: workspaceId }] },
			},
			select: { caseId: true, action: true, payload: true, occurredAt: true },
		})
		const updates = await tx.vendorUpdate.findMany({
			where: { authorId: userId, vendor: { workspaceId } },
			select: { id: true, text: true, state: true, createdAt: true },
		})
		const audit = await tx.auditLog.findMany({ where: { actorId: userId, workspaceId }, select: { action: true, createdAt: true } })
		const commercial = goods.map((g) => ({
			...g,
			snapshot: GoodsQuoteSnapshotSchema.safeParse(g.snapshot).success
				? GoodsQuoteSnapshotSchema.parse(g.snapshot)
				: { omitted: 'Legacy or unsupported snapshot; scoped review required' },
		}))
		const mixed = purchases.map((p) => ({
			...p,
			snapshot: MixedQuoteSnapshotSchema.safeParse(p.snapshot).success
				? MixedQuoteSnapshotSchema.parse(p.snapshot)
				: { omitted: 'Legacy or unsupported snapshot; scoped review required' },
		}))
		const appointments = bookings.map((b) => ({
			...b,
			snapshot: BookingSnapshotSchema.safeParse(b.snapshot).success
				? BookingSnapshotSchema.parse(b.snapshot)
				: { omitted: 'Legacy or unsupported snapshot; scoped review required' },
			currentSnapshot: BookingSnapshotSchema.safeParse(b.currentSnapshot).success ? BookingSnapshotSchema.parse(b.currentSnapshot) : null,
		}))
		return RightsExportSchema.parse(
			goodsJson({
				manifest: { format: 'junction-self-export-v1', generatedAt: this.deps.now().toISOString(), workspaceId, exclusions },
				data: {
					authProfile: authProfile[0] ?? null,
					profile,
					memberships,
					staff,
					preferences,
					notificationPreferences,
					saves,
					follows,
					searches,
					goods: commercial,
					purchases: mixed,
					bookings: appointments,
					reviews,
					inquiries,
					cases,
					notifications,
					authoredMessages,
					authoredCaseEvents,
					updates,
					audit,
				},
			}),
		)
	}
	private async deletionBlockers(tx: Prisma.TransactionClient, r: RightsRequest, fixture: boolean) {
		const blockers: string[] = []
		if (!fixture) blockers.push('governing_policy_not_adopted')
		if (await tx.privacyHold.findFirst({ where: { userId: r.userId, releasedAt: null } })) blockers.push('preservation_hold')
		if (await tx.vendorMembership.findFirst({ where: { userId: r.userId, revokedAt: null } })) blockers.push('active_vendor_relationship')
		if (await tx.staff.findFirst({ where: { userId: r.userId } })) blockers.push('staff_relationship_requires_review')
		if (await tx.supportCase.findFirst({ where: { customerId: r.userId, state: { notIn: ['closed', 'resolved'] } } })) blockers.push('open_case')
		if (await tx.booking.findFirst({ where: { hold: { customerId: r.userId }, state: { in: ['confirmed', 'contested'] } } })) blockers.push('open_booking')
		if (
			await tx.goodsVendorOrder.findFirst({
				where: {
					purchase: { customerId: r.userId },
					state: { notIn: ['cancelled', 'completed'] },
					fulfillment: { is: { state: { notIn: ['collected', 'delivered', 'inspection_completed'] } } },
				},
			})
		)
			blockers.push('open_order')
		if (
			await tx.goodsVendorOrder.findFirst({
				where: { purchase: { customerId: r.userId }, state: { notIn: ['cancelled', 'completed'] }, fulfillment: { is: null } },
			})
		)
			blockers.push('open_order')
		if (await tx.mixedCheckoutHold.findFirst({ where: { customerId: r.userId, state: 'holding' } })) blockers.push('active_mixed_hold')
		if (await tx.mixedPaymentAttempt.findFirst({ where: { customerId: r.userId, state: { in: ['pending_provider', 'unknown', 'refund_pending'] } } }))
			blockers.push('pending_payment_or_refund')
		if (await tx.bookingHold.findFirst({ where: { customerId: r.userId, state: { in: ['holding', 'payment_pending'] } } }))
			blockers.push('active_booking_hold')
		if (await tx.goodsHold.findFirst({ where: { quote: { customerId: r.userId }, state: { in: ['holding', 'payment_pending'] } } }))
			blockers.push('active_goods_hold')
		if (
			(await tx.verifiedReview.findFirst({ where: { customerId: r.userId } })) ||
			(await tx.vendorUpdate.findFirst({ where: { authorId: r.userId } })) ||
			(await tx.inquiryEvent.findFirst({ where: { actorId: r.userId } }))
		)
			blockers.push('retained_content_requires_review')
		// Unapproved retained content, private media and provider/backup propagation cannot be silently marked erased.
		if (await tx.mediaAsset.findFirst({ where: { uploaderId: r.userId } })) blockers.push('media_disposal_requires_policy')
		return [...new Set(blockers)]
	}
	private async closeFixture(tx: Prisma.TransactionClient, r: RightsRequest) {
		const userId = r.userId,
			now = this.deps.now()
		await tx.savedListing.deleteMany({ where: { userId } })
		await tx.vendorFollow.deleteMany({ where: { userId } })
		await tx.savedSearch.deleteMany({ where: { userId } })
		await tx.discoveryPreference.deleteMany({ where: { userId } })
		await tx.notificationPreference.deleteMany({ where: { userId } })
		await tx.notification.updateMany({ where: { userId, state: { in: ['pending', 'failed'] } }, data: { state: 'suppressed' } })
		await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } })
		await tx.platformReviewerGrant.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } })
		// Better Auth cascades remove sessions, provider links/passwords and MFA material. Domain tombstone keeps transaction FKs stable.
		const identity = await tx.user.findUniqueOrThrow({ where: { id: userId } })
		await tx.$executeRaw`DELETE FROM junction_auth.verification WHERE value=${userId} OR identifier=${identity.email} OR identifier=${userId} OR identifier=${'reset-password:' + userId}`
		await tx.$executeRaw`DELETE FROM junction_auth."user" WHERE id=${userId}`
		await tx.user.update({
			where: { id: userId },
			data: { email: `closed-${userId}@example.invalid`, closedAt: now, verifiedAt: null, adultVerificationState: 'unverified' },
		})
		return {
			policy: 'local-disposable-fixture-v1',
			deleted: ['authentication', 'saves', 'follows', 'searches', 'preferences'],
			pseudonymized: ['account_identity'],
			revoked: ['sessions', 'reviewer_grants'],
			retained: ['transaction_and_ledger_history', 'case_and_security_evidence', 'notification_delivery_receipts'],
			scope: 'disposable loopback PostgreSQL only',
			archives: 'not erased; restore reconciliation required',
			processors: 'no external processor erasure claimed',
		}
	}
	/** Fixture disposal is deliberately inaccessible from HTTP and normal workers; no unadopted production schedule is enabled. */
	async process(options: { fixtureDeletion?: boolean } = {}) {
		if (options.fixtureDeletion) {
			const url = new URL(this.databaseUrl)
			if (
				process.env['JUNCTION_RUNTIME_MODE'] !== 'local' ||
				!['localhost', '127.0.0.1'].includes(url.hostname) ||
				!/^phase00_[a-z0-9_]+$/.test(url.searchParams.get('schema') ?? '')
			)
				throw new AccessDeniedError('Fixture disposal requires a disposable local test schema.')
		}
		let claimedId: string | undefined
		return this.deps.db
			.$transaction(
				async (tx) => {
					await engagementLock(tx)
					await this.expire(tx)
					const r = await tx.rightsRequest.findFirst({ where: { state: 'pending' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
					if (!r) return { processed: 0 }
					claimedId = r.id
					let next: RightsRequest
					if (r.kind === 'export') {
						const artifact = await this.buildExport(tx, r)
						next = await tx.rightsRequest.update({
							where: { id: r.id },
							data: {
								state: 'ready',
								artifact: goodsJson(artifact),
								expiresAt: new Date(this.deps.now().getTime() + exportLifetimeMs),
								version: { increment: 1 },
								evidence: goodsJson({
									format: 'junction-self-export-v1',
									sections: Object.keys(artifact.data),
									exclusions,
									scope: 'requesting User and workspace',
								}),
							},
						})
					} else {
						const blockers = await this.deletionBlockers(tx, r, !!options.fixtureDeletion)
						const evidence = blockers.length
							? { policy, policyAdopted: false, deleted: [], retained: ['all records while blocked'] }
							: await this.closeFixture(tx, r)
						next = await tx.rightsRequest.update({
							where: { id: r.id },
							data: { state: blockers.length ? 'blocked' : 'completed', blockers, evidence: goodsJson(evidence), version: { increment: 1 } },
						})
					}
					await this.event(tx, next, next.state)
					return { processed: 1 }
				},
				{ timeout: 30000 },
			)
			.catch(async () => {
				if (!claimedId) throw new Error('Data request processing unavailable.')
				return this.deps.db.$transaction(async (tx) => {
					await engagementLock(tx)
					const current = await tx.rightsRequest.findUnique({ where: { id: claimedId } })
					if (!current || current.state !== 'pending') return { processed: 0 }
					const next = await tx.rightsRequest.update({
						where: { id: current.id },
						data: {
							state: 'blocked',
							blockers: ['processing_failed'],
							version: { increment: 1 },
							evidence: goodsJson({ deleted: [], reason: 'Processing failed; no partial transaction committed.' }),
						},
					})
					await this.event(tx, next, 'processing-failed')
					return { processed: 1 }
				})
			})
	}
}
// SQL NULL, rather than JSON null, is needed for the artifact constraint.
import { Prisma as PrismaValues } from '../../generated/prisma/index.js'
function PrismaNull() {
	return PrismaValues.DbNull
}

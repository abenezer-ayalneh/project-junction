import { type AccessContext, IdempotencyKeySchema, type TrustCommand, TrustCommandSchema, TrustReadSchema, TrustResultSchema } from 'contracts'
import { z } from 'zod'

import { type Prisma, type TrustRecord, type Vendor } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa } from './access.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit, goodsJson } from './goods-support.js'
type Tx = Prisma.TransactionClient
const proposalSchema = z.object({
	command: TrustCommandSchema,
	expiresAt: z.string().datetime(),
	makerGrantId: z.string().uuid(),
	makerSessionId: z.string().uuid(),
})
/** Enforcement changes prospective Vendor commitments, never paid component or ledger history. */
export class TrustEnforcement {
	constructor(private readonly deps: GoodsDependencies) {}
	private async lock(tx: Tx) {
		// Shared by holds, payment reconciliation and commitment. Always precedes workspace locks.
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0))`
	}
	private async operator(tx: Tx, c: AccessContext, vendor: Vendor, userId = c.actor.userId, workspaceId = c.workspaceId) {
		if (c.activeVendorId || userId === null || (await tx.vendorMembership.findFirst({ where: { userId, revokedAt: null } }))) throw new AccessDeniedError()
		await tx.$queryRaw`SELECT id FROM trust_grants WHERE user_id=${userId}::uuid AND workspace_id=${workspaceId}::uuid FOR SHARE`
		const grant = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId, workspaceId } } })
		if (
			!grant ||
			grant.revokedAt ||
			grant.expiresAt <= this.deps.now() ||
			!grant.vendorWorkspaceIds.includes(vendor.workspaceId) ||
			!(await tx.workspace.findFirst({ where: { id: workspaceId, kind: 'real' } }))
		)
			throw new AccessDeniedError()
		return grant
	}
	private participant(c: AccessContext, vendor: Vendor) {
		return (
			c.activeVendorId === vendor.id &&
			c.workspaceId === vendor.workspaceId &&
			c.memberships.some((m) => m.active && m.vendorId === vendor.id && m.role === 'vendor_owner')
		)
	}
	private async target(tx: Tx, id: string) {
		const vendor = await tx.vendor.findUnique({ where: { id }, include: { workspace: true } })
		if (!vendor || vendor.workspace.kind !== 'real') throw new AccessDeniedError()
		await this.deps.lockWorkspace(tx, vendor.workspaceId)
		await tx.$queryRaw`SELECT id FROM vendors WHERE id=${id}::uuid FOR UPDATE`
		return tx.vendor.findUniqueOrThrow({ where: { id } })
	}
	private async view(tx: Tx, vendorId: string) {
		const r = await tx.trustRecord.findUnique({ where: { vendorId }, include: { events: { orderBy: { version: 'asc' } } } })
		const applied = [...(r?.events ?? [])].reverse().find((e) => ['enforcement', 'approval'].includes(e.action))
		const postActionReviewRequired =
			applied?.action === 'enforcement' &&
			r?.state === 'restricted' &&
			r.risk === 'standard' &&
			!r.events.some((e) => e.action === 'post_review' && e.version > applied.version)
		return TrustReadSchema.parse({
			vendorId,
			postActionReviewRequired: postActionReviewRequired ?? false,
			version: r?.version ?? 0,
			state: r?.state ?? null,
			risk: r?.risk ?? null,
			appealState: r?.appealState ?? 'none',
			appealDeadline: r?.appealDeadline?.toISOString() ?? null,
			events:
				r?.events.map((e) => ({
					...e,
					payload: e.action === 'proposal' ? this.publicProposal(e.payload) : e.payload,
					occurredAt: e.occurredAt.toISOString(),
				})) ?? [],
		})
	}
	private publicProposal(payload: unknown) {
		const p = proposalSchema.parse(payload)
		return { command: p.command, expiresAt: p.expiresAt }
	}
	async read(sessionId: string | undefined, idInput: string) {
		const vendorId = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
				vendor = await this.target(tx, vendorId)
			if (!this.participant(c, vendor)) await this.operator(tx, c, vendor)
			return this.view(tx, vendorId)
		})
	}
	private async event(tx: Tx, c: AccessContext, vendor: Vendor, r: TrustRecord, action: string, payload: unknown, key: string, at: Date) {
		const e = await tx.trustEvent.create({
			data: {
				vendorId: vendor.id,
				version: r.version,
				action,
				actorId: c.actor.userId,
				actorRole: action === 'appeal' ? 'vendor' : 'trust',
				payload: goodsJson(payload),
				occurredAt: at,
			},
		})
		// The affected Owner sees the decision/evidence in the private history. Delivery carries IDs only.
		for (const workspaceId of new Set([vendor.workspaceId, c.workspaceId])) {
			await goodsAudit(tx, workspaceId, c.actor.userId, 'trust.' + action, { vendorId: vendor.id, eventId: e.id, version: r.version })
			await goodsEmit(tx, () => this.deps.now(), workspaceId, 'TrustDecisionRecorded', vendor.id, r.version, key, {
				vendorId: vendor.id,
				eventId: e.id,
				action,
			})
		}
		return e
	}
	private async publicationSnapshot(tx: Tx, vendor: Vendor, r: TrustRecord) {
		if (vendor.applicationState !== 'restricted') return vendor.publishedAt?.toISOString() ?? null
		const events = await tx.trustEvent.findMany({
			where: { vendorId: vendor.id, action: { in: ['enforcement', 'approval'] } },
			orderBy: { version: 'desc' },
		})
		// An escalation retains the preceding restriction's restoration point. Each
		// fresh applied restriction snapshots current publication, including voluntary unpublication.
		for (const e of events) {
			const payload = e.payload as { action?: string; approvedCommand?: { action?: string }; publicationSnapshot?: string | null }
			if ((e.action === 'enforcement' || payload.approvedCommand?.action === 'enforce') && payload.publicationSnapshot !== undefined)
				return payload.publicationSnapshot
		}
		return r.originalPublishedAt?.toISOString() ?? null
	}

	private async apply(tx: Tx, vendor: Vendor, r: TrustRecord, command: TrustCommand, at: Date, publicationSnapshot: string | null) {
		let state: string,
			risk = r.risk ?? 'standard',
			appealState = 'none',
			appealDeadline = r.appealDeadline
		if (command.action === 'enforce') {
			state = command.state
			risk = command.risk
			appealDeadline = new Date(at.getTime() + 30 * 86400000)
		} else if (command.action === 'resolve_appeal') {
			state =
				command.outcome === 'reinstated' ? 'reinstated' : command.outcome === 'modified' ? (command.state ?? 'restricted') : (r.state ?? 'restricted')
			appealState = 'closed'
		} else throw new GoodsCheckoutConflictError('Invalid enforcement proposal.')
		const restricted = ['restricted', 'suspended'].includes(state)
		await tx.vendor.update({
			where: { id: vendor.id },
			data: {
				applicationState: restricted ? 'restricted' : 'approved',
				publishedAt: restricted ? null : publicationSnapshot ? new Date(publicationSnapshot) : null,
			},
		})
		return tx.trustRecord.update({ where: { vendorId: vendor.id }, data: { state, risk, appealState, appealDeadline, version: { increment: 1 } } })
	}
	async command(sessionId: string | undefined, keyInput: string | undefined, idInput: string, input: unknown) {
		const vendorId = z.string().uuid().parse(idInput),
			command = TrustCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(keyInput)
		return this.deps.db.$transaction(
			async (tx) => {
				await this.lock(tx)
				const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
					vendor = await this.target(tx, vendorId)
				let grantId: string | null = null
				if (command.action === 'appeal') {
					if (!this.participant(c, vendor)) throw new AccessDeniedError()
				} else {
					grantId = (await this.operator(tx, c, vendor)).id
					assertRecentMfa(c, this.deps.now())
				}
				const result = await this.deps.replay(tx, c, key, 'POST /v1/trust/vendors/:vendorId/commands', { vendorId, command }, async () => {
					const at = this.deps.now()
					let r = await tx.trustRecord.findUnique({ where: { vendorId } })
					if ((r?.version ?? 0) !== command.expectedVersion) throw new GoodsCheckoutConflictError('Trust history changed. Reload before retrying.')
					if (!r) {
						if (command.action !== 'enforce' || !['approved', 'restricted'].includes(vendor.applicationState))
							throw new GoodsCheckoutConflictError('Vendor is not eligible for enforcement.')
						r = await tx.trustRecord.create({ data: { vendorId, originalPublishedAt: vendor.publishedAt } })
					}
					const publicationSnapshot = await this.publicationSnapshot(tx, vendor, r)
					if (command.action === 'appeal') {
						if (!r.state || r.state === 'reinstated' || r.appealState !== 'none' || !r.appealDeadline || this.deps.now() >= r.appealDeadline)
							throw new GoodsCheckoutConflictError('Appeal is not eligible or its window has ended.')
						r = await tx.trustRecord.update({ where: { vendorId }, data: { appealState: 'open', version: { increment: 1 } } })
						await this.event(tx, c, vendor, r, 'appeal', command, key, at)
					} else if (command.action === 'post_review') {
						const applied = await tx.trustEvent.findFirst({
							where: { vendorId, action: { in: ['enforcement', 'approval'] } },
							orderBy: { version: 'desc' },
						})
						if (
							!applied ||
							applied.action !== 'enforcement' ||
							r.state !== 'restricted' ||
							r.risk !== 'standard' ||
							(await tx.trustEvent.findFirst({ where: { vendorId, action: 'post_review', version: { gt: applied.version } } }))
						)
							throw new GoodsCheckoutConflictError('No pending post-action restriction review.')
						if (applied.actorId === c.actor.userId) throw new AccessDeniedError('Post-action review requires a distinct reviewer.')
						r = await tx.trustRecord.update({ where: { vendorId }, data: { version: { increment: 1 } } })
						await this.event(tx, c, vendor, r, 'post_review', command, key, at)
					} else if (command.action === 'check') {
						const e = await tx.trustEvent.findFirst({ where: { id: command.proposalId, vendorId, action: 'proposal' } })
						if (!e || e.version !== r.version || e.actorId === c.actor.userId)
							throw new AccessDeniedError('A current proposal needs a distinct checker.')
						const p = proposalSchema.parse(e.payload)
						if (this.deps.now() >= new Date(p.expiresAt)) throw new GoodsCheckoutConflictError('Proposal expired. Make a fresh proposal.')
						await tx.$queryRaw`SELECT id FROM sessions WHERE id=${p.makerSessionId}::uuid FOR SHARE`
						const makerSession = await tx.session.findUnique({ where: { id: p.makerSessionId } })
						if (
							!makerSession ||
							makerSession.revokedAt ||
							makerSession.expiresAt <= at ||
							makerSession.userId !== e.actorId ||
							makerSession.activeVendorId
						)
							throw new AccessDeniedError('Proposal maker session is no longer active.')
						const makerGrant = await tx.trustGrant.findUnique({ where: { id: p.makerGrantId } })
						if (!makerGrant || makerGrant.userId !== e.actorId || makerGrant.workspaceId !== makerSession.workspaceId) throw new AccessDeniedError()
						const live = await this.operator(tx, c, vendor, makerGrant.userId, makerGrant.workspaceId)
						if (live.id !== makerGrant.id) throw new AccessDeniedError()
						if (p.command.action === 'resolve_appeal') await this.independent(tx, vendorId, c.actor.userId)
						r =
							command.decision === 'approve'
								? await this.apply(tx, vendor, r, p.command, at, publicationSnapshot)
								: await tx.trustRecord.update({ where: { vendorId }, data: { version: { increment: 1 } } })
						await this.event(
							tx,
							c,
							vendor,
							r,
							command.decision === 'approve' ? 'approval' : 'rejection',
							{ ...command, approvedCommand: p.command, publicationSnapshot },
							key,
							at,
						)
					} else {
						if (command.action === 'enforce' && r.appealState === 'open') throw new GoodsCheckoutConflictError('Resolve the open appeal first.')
						if (command.action === 'resolve_appeal') {
							if (r.appealState !== 'open') throw new GoodsCheckoutConflictError('No open appeal.')
							await this.independent(tx, vendorId, c.actor.userId)
						}
						// No one-step reduction of an existing high-risk restriction. All appeal outcomes require two independent reviewers.
						if (
							command.action === 'enforce' &&
							(r.risk === 'high' || r.state === 'suspended') &&
							['restricted', 'suspended'].includes(r.state ?? '') &&
							(command.risk !== 'high' || command.state === 'warning')
						)
							throw new GoodsCheckoutConflictError('High-risk reinstatement requires a checked appeal.')
						const checked =
							command.action === 'resolve_appeal' ||
							command.risk === 'high' ||
							command.state === 'suspended' ||
							(vendor.applicationState === 'restricted' && command.state === 'warning')
						if (checked) {
							r = await tx.trustRecord.update({ where: { vendorId }, data: { version: { increment: 1 } } })
							await this.event(
								tx,
								c,
								vendor,
								r,
								'proposal',
								{ command, makerGrantId: grantId, makerSessionId: c.session.id, expiresAt: new Date(at.getTime() + 15 * 60000).toISOString() },
								key,
								at,
							)
						} else {
							r = await this.apply(tx, vendor, r, command, at, publicationSnapshot)
							await this.event(tx, c, vendor, r, 'enforcement', { ...command, publicationSnapshot }, key, at)
						}
					}
					return { vendorId }
				})
				return TrustResultSchema.parse({ ...(await this.view(tx, vendorId)), replayed: result.replayed })
			},
			{ timeout: 30000 },
		)
	}
	private async independent(tx: Tx, vendorId: string, actorId: string) {
		const events = await tx.trustEvent.findMany({ where: { vendorId }, orderBy: { version: 'desc' } })
		// Reviewers who made or checked the currently appealed enforcement cannot resolve it.
		const appeal = events.find((e) => e.action === 'appeal')
		const enforcement = events.find((e) => e.version < (appeal?.version ?? Infinity) && ['enforcement', 'approval'].includes(e.action))
		if (!enforcement) throw new GoodsCheckoutConflictError('Appeal lacks an enforcement record.')
		const payload = enforcement.payload as { proposalId?: string }
		const maker = payload.proposalId ? events.find((e) => e.id === payload.proposalId) : null
		if (enforcement.actorId === actorId || maker?.actorId === actorId) throw new AccessDeniedError('Appeal requires an independent reviewer.')
	}
}

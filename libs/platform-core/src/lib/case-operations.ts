import { randomUUID } from 'node:crypto'

import { type AccessContext, CaseOperationsReadSchema, CaseOperationsResultSchema, CaseResolutionCommandSchema, IdempotencyKeySchema } from 'contracts'
import { z } from 'zod'

import { type Prisma, type SupportCase } from '../../generated/prisma/index.js'
import { AccessDeniedError } from './access.js'
import { assertCaseFinance, assertCaseMaker } from './case-authority.js'
import { type CaseReservations } from './case-reservations.js'
import { refreshEarnings } from './earnings.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit, goodsJson } from './goods-support.js'
import { stableHash } from './idempotency.js'
import { type ScopedSupportCases } from './support-cases.js'
type Tx = Prisma.TransactionClient
type Proposal = z.infer<typeof CaseResolutionCommandSchema> & { action: 'propose' }
export interface CaseEconomicSource {
	/** Validates policy/physical evidence and returns current original funding/version bindings. */
	snapshot(tx: Tx, row: SupportCase, command: Proposal): Promise<unknown>
	/** Executes only the persisted approval. Returns true while verified refund completion is outstanding. */
	stage(tx: Tx, row: SupportCase, approvalId: string, source: unknown, context: AccessContext, key: string): Promise<boolean>
}
const proposalPayload = z.object({
	command: CaseResolutionCommandSchema,
	source: z.unknown(),
	grantWorkspaceId: z.string().uuid(),
	caseVersion: z.number().int().positive(),
	expiresAt: z.string().datetime(),
})
/** Maker/checker orchestration is separate from the owning commerce compensation writer. */
export class CaseOperations {
	constructor(
		private readonly deps: GoodsDependencies,
		private readonly cases: ScopedSupportCases,
		private readonly reservations: CaseReservations,
		private readonly source: CaseEconomicSource,
	) {}
	private async lock(tx: Tx) {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0))`
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:support-cases',0))`
	}
	async view(tx: Tx, id: string) {
		const operations = await tx.caseOperation.findMany({
			where: { caseId: id },
			orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
			include: { refund: { include: { goodsRefund: true, bookingRefund: true } } },
		})
		const refund = operations.map((o) => o.refund?.goodsRefund ?? o.refund?.bookingRefund).find(Boolean)
		return CaseOperationsReadSchema.parse({
			currency: 'ETB',
			case: await this.cases.readInTransaction(tx, id),
			operations: operations.map((o) => ({ ...o, createdAt: o.createdAt.toISOString() })),
			refund: refund ? { id: refund.id, amountMinorUnits: refund.amountCents, state: refund.state } : null,
		})
	}
	async read(sessionId: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
				row = await tx.supportCase.findUnique({ where: { id } })
			if (!row) throw new AccessDeniedError()
			try {
				await this.cases.authorizeParticipant(tx, c, row)
			} catch (error) {
				if (!(error instanceof AccessDeniedError)) throw error
				await assertCaseFinance(tx, c, row, this.deps.now())
			}
			return this.view(tx, id)
		})
	}
	async command(sessionId: string | undefined, keyInput: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			key = IdempotencyKeySchema.parse(keyInput),
			command = CaseResolutionCommandSchema.parse(input)
		return this.deps.db.$transaction(
			async (tx) => {
				await this.lock(tx)
				const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
					row = await tx.supportCase.findUnique({ where: { id } })
				if (!row) throw new AccessDeniedError()
				await assertCaseFinance(tx, c, row, this.deps.now())
				if (row.kind === 'support')
					throw new GoodsCheckoutConflictError('Assistance does not authorize a financial outcome. Open a scoped return or dispute.')
				const result = await this.deps.replay(tx, c, key, 'POST /v1/cases/:caseId/resolution', { id, command }, async () => {
					if (row.version !== command.expectedVersion || ['closed', 'refund_pending'].includes(row.state))
						throw new GoodsCheckoutConflictError('Read the current financial case before continuing.')
					await this.reservations.reserve(tx, row)
					const now = this.deps.now()
					let payload: unknown,
						sourceId: string | null = null
					if (command.action === 'propose') {
						payload = {
							command,
							source: await this.source.snapshot(tx, row, command),
							grantWorkspaceId: c.workspaceId,
							caseVersion: row.version + 1,
							expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
						}
					} else {
						const proposal = await tx.caseOperation.findFirst({ where: { id: command.proposalId, caseId: id, kind: 'proposal' } })
						if (!proposal || proposal.actorId === c.actor.userId) throw new AccessDeniedError('A distinct scoped Finance checker is required.')
						const original = proposalPayload.parse(proposal.payload)
						if (original.caseVersion !== row.version || new Date(original.expiresAt) <= now || original.command.action !== 'propose')
							throw new GoodsCheckoutConflictError('Proposal expired or case evidence changed. Propose a current outcome.')
						if (await tx.caseOperation.findFirst({ where: { sourceId: proposal.id, kind: { in: ['approval', 'denial'] } } }))
							throw new GoodsCheckoutConflictError('This proposal already has a terminal checker decision.')
						await assertCaseMaker(tx, proposal.actorId, original.grantWorkspaceId, row.vendorWorkspaceId, now)
						if (command.action === 'approve' && stableHash(await this.source.snapshot(tx, row, original.command)) !== stableHash(original.source))
							throw new GoodsCheckoutConflictError('Original refundable funding or fulfillment changed. Propose a current outcome.')
						payload = { command, proposal: original, grantWorkspaceId: c.workspaceId }
						sourceId = proposal.id
					}
					const kind = command.action === 'propose' ? 'proposal' : command.action === 'approve' ? 'approval' : 'denial'
					const operation = await tx.caseOperation.create({
						data: {
							id: randomUUID(),
							caseId: id,
							kind,
							operationKey: key,
							actorId: c.actor.userId,
							sourceId,
							payload: goodsJson(payload),
							createdAt: now,
						},
					})
					let state = command.action === 'propose' ? 'decision_pending' : 'in_review'
					if (command.action === 'approve')
						state = (await this.source.stage(tx, row, operation.id, (payload as { proposal: { source: unknown } }).proposal.source, c, key))
							? 'refund_pending'
							: 'closed'
					const changed = await tx.supportCase.update({ where: { id }, data: { state, version: { increment: 1 } } })
					await this.cases.economicEvent(tx, c, changed, kind, operation.id, key)
					await refreshEarnings(tx, now, row.vendorWorkspaceId)
					await goodsAudit(tx, row.vendorWorkspaceId, c.actor.userId, 'case.financial-' + kind, { caseId: id, operationId: operation.id, sourceId })
					return { id }
				})
				return CaseOperationsResultSchema.parse({ ...(await this.view(tx, id)), replayed: result.replayed })
			},
			{ timeout: 30000 },
		)
	}
	async complete() {
		return this.deps.db.$transaction(
			async (tx) => {
				await this.lock(tx)
				const due = await tx.caseRefund.findMany({
					where: { operation: { case: { state: 'refund_pending' } } },
					include: { operation: { include: { case: true } }, goodsRefund: true, bookingRefund: true },
					take: 100,
				})
				let completed = 0
				for (const link of due) {
					const refund = link.goodsRefund ?? link.bookingRefund
					if (!refund || refund.state !== 'succeeded') continue
					const original = link.operation,
						row = original.case,
						now = this.deps.now()
					const operation = await tx.caseOperation.create({
						data: {
							caseId: row.id,
							kind: 'refund_completed',
							operationKey: 'completion:' + link.id,
							actorId: original.actorId,
							sourceId: original.id,
							payload: goodsJson({ refundId: refund.id, verifiedState: refund.state, systemCompletion: true, approvalActorId: original.actorId }),
							createdAt: now,
						},
					})
					const changed = await tx.supportCase.update({ where: { id: row.id }, data: { state: 'closed', version: { increment: 1 } } })
					await tx.supportCaseEvent.create({
						data: {
							caseId: row.id,
							version: changed.version,
							action: 'refund_completed',
							actorId: original.actorId,
							actorRole: 'finance',
							payload: goodsJson({ operationId: operation.id, systemCompletion: true }),
							occurredAt: now,
						},
					})
					for (const workspaceId of new Set([row.customerWorkspaceId, row.vendorWorkspaceId])) {
						await goodsAudit(tx, workspaceId, null, 'case.refund-completed', { caseId: row.id, refundId: refund.id, approvalId: original.id })
						await goodsEmit(tx, () => now, workspaceId, 'SupportCaseRecorded', row.id, changed.version, null, {
							caseId: row.id,
							action: 'refund_completed',
						})
					}
					await refreshEarnings(tx, now, row.vendorWorkspaceId)
					completed++
				}
				return completed
			},
			{ timeout: 30000 },
		)
	}
}

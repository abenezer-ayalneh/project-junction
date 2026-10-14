import { randomUUID } from 'node:crypto'

import {
	type AccessContext,
	BookingSnapshotSchema,
	CaseCommandSchema,
	CaseIntakeSchema,
	CaseReadSchema,
	CaseResultSchema,
	type CaseTarget,
	GoodsQuoteSnapshotSchema,
	IdempotencyKeySchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma, type SupportCase } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa, assertScope } from './access.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit, goodsJson } from './goods-support.js'
type Tx = Prisma.TransactionClient
/** Case communication cannot invoke financial or enforcement commands. */
export class ScopedSupportCases {
	constructor(
		private readonly deps: GoodsDependencies,
		private readonly onIntake?: (tx: Tx, row: SupportCase) => Promise<void>,
	) {}
	private async lock(tx: Tx) {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0))`
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:support-cases',0))`
	}
	private async target(tx: Tx, target: CaseTarget) {
		if (target.type === 'goods_line') {
			const line = await tx.goodsOrderLine.findUnique({ where: { id: target.lineId }, include: { order: { include: { purchase: true } } } })
			if (!line) throw new AccessDeniedError()
			const snapshot = GoodsQuoteSnapshotSchema.shape.groups.element.shape.lines.element.parse(line.snapshot)
			return {
				maximumQuantity: snapshot.quantity,
				customerId: line.order.purchase.customerId,
				customerWorkspaceId: line.order.purchase.workspaceId,
				vendorId: line.order.vendorId,
				vendorWorkspaceId: line.order.vendorWorkspaceId,
				locationId: line.order.locationId,
				policySnapshot: snapshot.policy,
			}
		}
		const booking = await tx.booking.findUnique({ where: { id: target.bookingId }, include: { hold: true } })
		if (!booking) throw new AccessDeniedError()
		const vendor = await tx.vendor.findUniqueOrThrow({ where: { id: booking.hold.vendorId } })
		const snapshot = BookingSnapshotSchema.parse(booking.snapshot)
		return {
			maximumQuantity: 1,
			customerId: booking.hold.customerId,
			customerWorkspaceId: booking.hold.workspaceId,
			vendorId: vendor.id,
			vendorWorkspaceId: vendor.workspaceId,
			locationId: snapshot.locationId,
			policySnapshot: snapshot.policy,
		}
	}
	private async role(
		tx: Tx,
		c: AccessContext,
		row: Pick<SupportCase, 'customerId' | 'customerWorkspaceId' | 'vendorId' | 'vendorWorkspaceId' | 'locationId'>,
	) {
		if (!c.activeVendorId && c.actor.userId === row.customerId && c.workspaceId === row.customerWorkspaceId) return 'customer' as const
		if (c.activeVendorId === row.vendorId && c.memberships.some((m) => m.active && m.vendorId === row.vendorId && m.role === 'vendor_owner')) {
			assertScope(c, { workspaceId: row.vendorWorkspaceId, vendorId: row.vendorId, ...(row.locationId ? { locationId: row.locationId } : {}) })
			return 'vendor' as const
		}
		if (
			c.activeVendorId ||
			c.actor.userId === row.customerId ||
			(await tx.vendorMembership.findFirst({ where: { userId: c.actor.userId, revokedAt: null } }))
		)
			throw new AccessDeniedError()
		await tx.$queryRaw`SELECT id FROM support_grants WHERE user_id=${c.actor.userId}::uuid AND workspace_id=${c.workspaceId}::uuid FOR SHARE`
		const grant = await tx.supportGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
		if (
			!grant ||
			grant.revokedAt ||
			grant.expiresAt <= this.deps.now() ||
			!grant.vendorWorkspaceIds.includes(row.vendorWorkspaceId) ||
			!(await tx.workspace.findFirst({ where: { id: c.workspaceId, kind: 'real' } }))
		)
			throw new AccessDeniedError()
		return 'support' as const
	}
	private async view(tx: Tx, id: string) {
		const row = await tx.supportCase.findUniqueOrThrow({ where: { id }, include: { events: { orderBy: { version: 'asc' } } } })
		return CaseReadSchema.parse({ ...row, events: row.events.map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() })) })
	}
	private async event(
		tx: Tx,
		c: AccessContext,
		row: SupportCase,
		role: 'customer' | 'vendor' | 'support' | 'finance',
		action: 'intake' | 'message' | 'triage' | 'proposal' | 'approval' | 'denial' | 'refund_completed',
		payload: unknown,
		key: string,
	) {
		await tx.supportCaseEvent.create({
			data: {
				caseId: row.id,
				version: row.version,
				actorId: c.actor.userId,
				actorRole: role,
				action,
				payload: goodsJson(payload),
				occurredAt: this.deps.now(),
			},
		})
		for (const workspaceId of new Set([row.customerWorkspaceId, row.vendorWorkspaceId, c.workspaceId])) {
			await goodsAudit(tx, workspaceId, c.actor.userId, 'case.' + action, { caseId: row.id, version: row.version, actorRole: role })
			await goodsEmit(tx, () => this.deps.now(), workspaceId, 'SupportCaseRecorded', row.id, row.version, key, { caseId: row.id, action })
		}
	}
	async economicEvent(
		tx: Tx,
		c: AccessContext,
		row: SupportCase,
		action: 'proposal' | 'approval' | 'denial' | 'refund_completed',
		operationId: string,
		key: string,
	) {
		return this.event(tx, c, row, 'finance', action, { operationId }, key)
	}
	async readInTransaction(tx: Tx, id: string) {
		return this.view(tx, id)
	}
	async authorizeParticipant(tx: Tx, c: AccessContext, row: SupportCase) {
		return this.role(tx, c, row)
	}

	async intake(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const command = CaseIntakeSchema.parse(input),
			key = IdempotencyKeySchema.parse(keyInput)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
				{ maximumQuantity, ...scope } = await this.target(tx, command.target)
			const role = await this.role(tx, c, scope)
			if (role === 'support') throw new AccessDeniedError('Case intake requires a component participant.')
			if (command.target.type === 'goods_line' && command.target.quantity > maximumQuantity)
				throw new GoodsCheckoutConflictError('Case quantity exceeds purchased quantity.')
			if (command.kind === 'return' && (command.target.type !== 'goods_line' || !command.returnId))
				throw new GoodsCheckoutConflictError('Return intake requires an existing goods ReturnCase.')
			if (command.returnId) {
				const r = await tx.goodsReturnCase.findUnique({ where: { id: command.returnId } })
				if (
					!r ||
					command.target.type !== 'goods_line' ||
					r.orderLineId !== command.target.lineId ||
					r.quantity !== command.target.quantity ||
					r.customerId !== scope.customerId ||
					!['return', 'dispute'].includes(command.kind)
				)
					throw new AccessDeniedError()
			}
			const result = await this.deps.replay(tx, c, key, 'POST /v1/cases', command, async () => {
				const row = await tx.supportCase.create({
					data: {
						id: randomUUID(),
						kind: command.kind,
						...scope,
						policySnapshot: goodsJson(scope.policySnapshot),
						target: goodsJson(command.target),
						returnId: command.returnId ?? null,
						createdAt: this.deps.now(),
					},
				})
				await this.onIntake?.(tx, row)
				await this.event(tx, c, row, role, 'intake', command, key)
				return { id: row.id }
			})
			return CaseResultSchema.parse({ ...(await this.view(tx, result.outcome.id)), replayed: result.replayed })
		})
	}
	async list(sessionId: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true })
			let where: Prisma.SupportCaseWhereInput = { customerId: c.actor.userId, customerWorkspaceId: c.workspaceId }
			if (c.activeVendorId) {
				if (!c.memberships.some((m) => m.active && m.role === 'vendor_owner' && m.vendorId === c.activeVendorId)) throw new AccessDeniedError()
				where = { vendorId: c.activeVendorId, vendorWorkspaceId: c.workspaceId, OR: [{ locationId: null }, { locationId: { in: c.locationIds } }] }
			} else {
				await tx.$queryRaw`SELECT id FROM support_grants WHERE user_id=${c.actor.userId}::uuid AND workspace_id=${c.workspaceId}::uuid FOR SHARE`
				const grant = await tx.supportGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
				if (grant && !grant.revokedAt && grant.expiresAt > this.deps.now())
					where = { vendorWorkspaceId: { in: grant.vendorWorkspaceIds }, customerId: { not: c.actor.userId } }
			}
			const rows = await tx.supportCase.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
			const cases = []
			for (const row of rows) {
				await this.role(tx, c, row)
				cases.push(await this.view(tx, row.id))
			}
			return { cases }
		})
	}

	async read(sessionId: string | undefined, idInput: string) {
		const id = z.string().uuid().parse(idInput)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
				row = await tx.supportCase.findUnique({ where: { id } })
			if (!row) throw new AccessDeniedError()
			await this.role(tx, c, row)
			return this.view(tx, id)
		})
	}
	async command(sessionId: string | undefined, keyInput: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			command = CaseCommandSchema.parse(input),
			key = IdempotencyKeySchema.parse(keyInput)
		return this.deps.db.$transaction(async (tx) => {
			await this.lock(tx)
			const c = await this.deps.derive(tx, sessionId, { allowRestrictedVendor: true }),
				row = await tx.supportCase.findUnique({ where: { id } })
			if (!row) throw new AccessDeniedError()
			const role = await this.role(tx, c, row)
			if (command.action === 'triage' && role !== 'support') throw new AccessDeniedError()
			if (command.action === 'triage' && (await tx.caseOperation.findFirst({ where: { caseId: id, kind: 'approval' } })))
				throw new AccessDeniedError('Support triage cannot change an approved financial outcome.')
			if (role === 'support') assertRecentMfa(c, this.deps.now())
			const result = await this.deps.replay(tx, c, key, 'POST /v1/cases/:caseId/events', { id, command }, async () => {
				if (row.version !== command.expectedVersion || row.state === 'closed')
					throw new GoodsCheckoutConflictError('Reload the current case before continuing.')
				if (command.action === 'triage' && row.kind !== 'support' && command.state === 'closed')
					throw new GoodsCheckoutConflictError('Return and dispute closure requires the operational decision workflow.')
				const updated = await tx.supportCase.update({
					where: { id },
					data: { version: { increment: 1 }, ...(command.action === 'triage' ? { state: command.state } : {}) },
				})
				await this.event(tx, c, updated, role, command.action, command, key)
				return { id }
			})
			return CaseResultSchema.parse({ ...(await this.view(tx, id)), replayed: result.replayed })
		})
	}
}

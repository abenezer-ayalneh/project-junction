import { type AccessContext } from 'contracts'

import { type Prisma } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa } from './access.js'

type Tx = Prisma.TransactionClient
/** Support/catalog authority is deliberately absent from financial case decisions. */
export async function assertCaseFinance(tx: Tx, context: AccessContext, scope: { customerId: string; vendorWorkspaceId: string }, now: Date) {
	if (context.activeVendorId || context.actor.userId === scope.customerId || !context.capabilities.includes('platform:finance:configure'))
		throw new AccessDeniedError()
	assertRecentMfa(context, now)
	await assertCaseMaker(tx, context.actor.userId, context.workspaceId, scope.vendorWorkspaceId, now)
}
/** Rechecked under a shared grant lock at approval; a proposal is not durable authority. */
export async function assertCaseMaker(tx: Tx, actorId: string, workspaceId: string, vendorWorkspaceId: string, now: Date) {
	await tx.$queryRaw`SELECT id FROM platform_finance_grants WHERE user_id=${actorId}::uuid AND workspace_id=${workspaceId}::uuid FOR SHARE`
	const grant = await tx.platformFinanceGrant.findUnique({ where: { userId_workspaceId: { userId: actorId, workspaceId } } })
	if (
		!grant ||
		grant.revokedAt ||
		grant.expiresAt <= now ||
		!grant.settlementWorkspaceIds.includes(vendorWorkspaceId) ||
		!(await tx.workspace.findFirst({ where: { id: workspaceId, kind: 'real' } })) ||
		(await tx.vendorMembership.findFirst({ where: { userId: actorId, revokedAt: null } }))
	)
		throw new AccessDeniedError('Current scoped Finance authority is required for this case.')
}

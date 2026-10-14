import { type AccessContext } from 'contracts'

import { type Prisma } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertRecentMfa, assertScope } from './access.js'
import { type GoodsDependencies } from './goods-support.js'
export async function engagementLock(tx: Prisma.TransactionClient) {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0))`
}
export function engagementOwner(c: AccessContext, vendorId: string, workspaceId: string) {
	if (c.activeVendorId !== vendorId || !c.memberships.some((m) => m.active && m.vendorId === vendorId && m.role === 'vendor_owner')) return false
	assertScope(c, { vendorId, workspaceId })
	return true
}
export async function engagementTrust(tx: Prisma.TransactionClient, c: AccessContext, workspaceId: string, deps: GoodsDependencies, conflictedUserId?: string) {
	if (
		c.activeVendorId ||
		c.actor.userId === conflictedUserId ||
		(await tx.vendorMembership.findFirst({ where: { userId: c.actor.userId, revokedAt: null } }))
	)
		throw new AccessDeniedError()
	await tx.$queryRaw`SELECT id FROM trust_grants WHERE user_id=${c.actor.userId}::uuid AND workspace_id=${c.workspaceId}::uuid FOR SHARE`
	const g = await tx.trustGrant.findUnique({ where: { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } } })
	if (
		!g ||
		g.revokedAt ||
		g.expiresAt <= deps.now() ||
		!g.vendorWorkspaceIds.includes(workspaceId) ||
		!(await tx.workspace.findFirst({ where: { id: c.workspaceId, kind: 'real' } }))
	)
		throw new AccessDeniedError()
	return g
}
export function engagementMfa(c: AccessContext, deps: GoodsDependencies) {
	assertRecentMfa(c, deps.now())
}

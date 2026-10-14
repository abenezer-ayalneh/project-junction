import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PostgresFoundation } from '../libs/platform-core/dist/lib/postgres-foundation.js'

/** Populate only the disposable loopback restore schema with actual checked fee history. */
export async function createFinanceRestoreFixture(databaseUrl, targetWorkspaceId) {
	const url = new URL(databaseUrl)
	if (!['localhost', '127.0.0.1'].includes(url.hostname) || !url.searchParams.get('schema')?.startsWith('phase00_restore_'))
		throw new Error('Finance restore fixtures require the owned loopback restore schema.')
	const previousMode = process.env.JUNCTION_RUNTIME_MODE
	process.env.JUNCTION_RUNTIME_MODE = 'local'
	const repository = new PostgresFoundation(databaseUrl)
	try {
		const actors = []
		for (let index = 0; index < 2; index++) {
			const workspace = await repository.db.workspace.create({ data: { kind: 'real' } })
			const user = await repository.db.user.create({
				data: { email: `${randomUUID()}@example.invalid`, adultVerificationState: 'verified', verifiedAt: new Date() },
			})
			const session = await repository.db.session.create({
				data: {
					workspaceId: workspace.id,
					userId: user.id,
					expiresAt: new Date(Date.now() + 3600000),
					mfaVerifiedAt: new Date(),
					recentAuthAt: new Date(),
				},
			})
			await repository.db.platformFinanceGrant.create({
				data: {
					workspaceId: workspace.id,
					userId: user.id,
					expiresAt: new Date(Date.now() + 3600000),
					settlementWorkspaceIds: [targetWorkspaceId],
					grantedBy: 'Local restore fixture',
					reason: 'Disposable checked history',
				},
			})
			actors.push(session.id)
		}
		const operation = (actor, input) =>
			repository.financeCommand(actor, randomUUID(), { workspaceId: targetWorkspaceId, reason: 'Disposable finance restore proof', ...input })
		const fee = await operation(actors[0], {
			action: 'propose_fee',
			feeKind: 'processor',
			amountMinorUnits: 25,
			reference: randomUUID(),
			evidence: 'Controlled original fee statement',
		})
		await operation(actors[1], { action: 'approve', proposalId: fee.records[0].id })
		const ledger = await repository.db.ledgerTransaction.findFirstOrThrow({ where: { workspaceId: targetWorkspaceId, sourceId: fee.records[0].id } })
		const exception = await operation(actors[0], {
			action: 'open_exception',
			sourceId: ledger.id,
			code: 'incorrect_fee',
			evidence: 'Controlled corrected statement',
		})
		await operation(actors[0], {
			action: 'investigate_exception',
			exceptionId: exception.records[0].id,
			classification: 'financial_discrepancy',
			evidence: 'Preserve original fee and exact correction',
		})
		const correction = await operation(actors[0], {
			action: 'propose_correction',
			exceptionId: exception.records[0].id,
			transactionId: ledger.id,
			evidence: 'Exact once-only fee reversal',
		})
		await operation(actors[1], { action: 'approve', proposalId: correction.records[0].id })
		assert.equal(await repository.db.ledgerTransaction.count({ where: { reversalOf: ledger.id } }), 1)
		assert.equal(await repository.db.financeRecord.count({ where: { kind: 'exception_resolution', sourceId: exception.records[0].id } }), 1)
	} finally {
		await repository.db.$disconnect()
		if (previousMode === undefined) delete process.env.JUNCTION_RUNTIME_MODE
		else process.env.JUNCTION_RUNTIME_MODE = previousMode
	}
}

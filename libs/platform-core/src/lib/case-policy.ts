import { type CaseOutcome, CaseOutcomeSchema, GoodsQuoteSnapshotSchema } from 'contracts'

import { GoodsCheckoutConflictError } from './goods-support.js'

export function caseOutcomeFraction(input: unknown) {
	const outcome: CaseOutcome = CaseOutcomeSchema.parse(input)
	return outcome.kind === 'partial_refund'
		? { numerator: outcome.numerator, denominator: outcome.denominator }
		: { numerator: outcome.kind === 'full_refund' ? 1 : 0, denominator: 1 }
}
/** Eligibility uses the purchased policy and verified handoff, never the current Vendor template. */
export function goodsCaseEligibility(input: {
	policy: unknown
	handoffAt: Date | null
	claimedAt: Date
	basis: string
	unused: boolean
	lateFaultException?: string
}) {
	const policy = GoodsQuoteSnapshotSchema.shape.groups.element.shape.lines.element.shape.policy.parse(input.policy)
	if (!input.handoffAt || input.claimedAt < input.handoffAt) throw new GoodsCheckoutConflictError('Verified goods handoff is required before a claim.')
	const change = input.basis === 'change_of_mind'
	if (!change && !['fault', 'wrong_item', 'material_misdescription'].includes(input.basis))
		throw new GoodsCheckoutConflictError('The decision basis does not match the goods component.')
	if (change && !input.unused) throw new GoodsCheckoutConflictError('Change-of-mind claims require unused goods.')
	const deadline = new Date(input.handoffAt)
	deadline.setUTCDate(deadline.getUTCDate() + (change ? policy.changeOfMindDays : policy.faultProtectionDays))
	const late = input.claimedAt >= deadline
	if (late && (change || !input.lateFaultException || input.lateFaultException.trim().length < 10))
		throw new GoodsCheckoutConflictError('The purchased claim window has ended. Later fault acceptance requires an explicit approved exception.')
	if (!late && input.lateFaultException) throw new GoodsCheckoutConflictError('A late-fault exception requires a claim after the original window.')
	return { deadline, lateFault: late, logisticsPayer: change ? ('customer' as const) : ('vendor' as const), policy }
}

import { z } from 'zod'

import { CaseEvidenceSchema, CaseReadSchema } from './support-cases.js'

const id = z.string().uuid()
const reason = z.string().trim().min(10).max(2000)
/** Money is derived from original component funding, never supplied by a caller. */
export const CaseOutcomeSchema = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('full_refund') }),
	z
		.strictObject({
			kind: z.literal('partial_refund'),
			numerator: z.number().int().positive().max(10000),
			denominator: z.number().int().positive().max(10000),
		})
		.refine((v) => v.numerator < v.denominator, 'Partial refund requires a strict fraction'),
	z.strictObject({ kind: z.literal('no_refund') }),
])
export const CaseResolutionCommandSchema = z.discriminatedUnion('action', [
	z.strictObject({
		action: z.literal('propose'),
		expectedVersion: z.number().int().positive(),
		outcome: CaseOutcomeSchema,
		basis: z.enum(['change_of_mind', 'fault', 'wrong_item', 'material_misdescription', 'booking_contest', 'provider_failure']),
		reason,
		evidence: z.array(CaseEvidenceSchema).min(1).max(20),
		lateFaultException: reason.optional(),
	}),
	z.strictObject({ action: z.literal('approve'), expectedVersion: z.number().int().positive(), proposalId: id, reason }),
	z.strictObject({ action: z.literal('deny'), expectedVersion: z.number().int().positive(), proposalId: id, reason }),
])
export const CaseOperationReadSchema = z.object({
	id,
	caseId: id,
	kind: z.enum(['proposal', 'approval', 'denial', 'refund_completed']),
	actorId: id,
	sourceId: id.nullable(),
	payload: z.record(z.string(), z.unknown()),
	createdAt: z.string().datetime(),
})
export const CaseOperationsReadSchema = z.object({
	currency: z.literal('ETB'),
	case: CaseReadSchema,
	operations: z.array(CaseOperationReadSchema),
	refund: z.object({ id, amountMinorUnits: z.number().int().safe().min(0), state: z.enum(['pending', 'succeeded']) }).nullable(),
})
export const CaseOperationsResultSchema = CaseOperationsReadSchema.extend({ replayed: z.boolean() })
export type CaseOutcome = z.infer<typeof CaseOutcomeSchema>

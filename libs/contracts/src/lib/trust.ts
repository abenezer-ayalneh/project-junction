import { z } from 'zod'

import { CaseEvidenceSchema } from './support-cases.js'
const id = z.string().uuid()
const reason = CaseEvidenceSchema.shape.statement
const version = z.number().int().nonnegative()
const evidence = z.array(CaseEvidenceSchema).min(1).max(20)
export const TrustStateSchema = z.enum(['warning', 'restricted', 'suspended', 'reinstated'])
export const TrustCommandSchema = z.discriminatedUnion('action', [
	z
		.object({
			action: z.literal('enforce'),
			expectedVersion: version,
			state: z.enum(['warning', 'restricted', 'suspended']),
			risk: z.enum(['standard', 'high']),
			reason,
			evidence,
		})
		.strict(),
	z.object({ action: z.literal('post_review'), expectedVersion: version, reason, evidence }).strict(),
	z.object({ action: z.literal('appeal'), expectedVersion: version, reason, evidence }).strict(),
	z
		.object({
			action: z.literal('resolve_appeal'),
			expectedVersion: version,
			outcome: z.enum(['upheld', 'modified', 'reinstated']),
			state: z.enum(['warning', 'restricted']).optional(),
			reason,
			evidence,
		})
		.strict()
		.refine((c) => (c.outcome === 'modified') === (c.state !== undefined), 'Only modified appeals require a prospective state.'),
	z.object({ action: z.literal('check'), expectedVersion: version, proposalId: id, decision: z.enum(['approve', 'reject']), reason }).strict(),
])
export const TrustEventSchema = z.object({
	policyId: z.literal('POL-TRUST-001'),
	id,
	version: z.number().int().positive(),
	action: z.enum(['enforcement', 'proposal', 'approval', 'rejection', 'appeal', 'post_review']),
	actorRole: z.enum(['trust', 'vendor']),
	payload: z.unknown(),
	occurredAt: z.string().datetime(),
})
export const TrustReadSchema = z.object({
	vendorId: id,
	version,
	state: TrustStateSchema.nullable(),
	risk: z.enum(['standard', 'high']).nullable(),
	appealState: z.enum(['none', 'open', 'closed']),
	appealDeadline: z.string().datetime().nullable(),
	postActionReviewRequired: z.boolean(),
	events: z.array(TrustEventSchema),
})
export const TrustResultSchema = TrustReadSchema.extend({ replayed: z.boolean() })
export type TrustCommand = z.infer<typeof TrustCommandSchema>

import { z } from 'zod'

const id = z.string().uuid()
const text = z
	.string()
	.trim()
	.min(10)
	.max(4000)
	.refine((value) => [...value].every((char) => char.charCodeAt(0) >= 32 || [9, 10, 13].includes(char.charCodeAt(0))), 'Invalid control character')
/** Evidence is structured private text. Attachments require the separate scanned-media boundary. */
export const CaseEvidenceSchema = z
	.object({ category: z.enum(['customer_statement', 'vendor_statement', 'fulfillment', 'policy', 'communication']), statement: text })
	.strict()
export const CaseTargetSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('goods_line'), lineId: id, quantity: z.number().int().positive() }).strict(),
	z.object({ type: z.literal('booking'), bookingId: id }).strict(),
])
export const CaseIntakeSchema = z
	.object({
		kind: z.enum(['support', 'return', 'dispute']),
		target: CaseTargetSchema,
		reason: text,
		evidence: z.array(CaseEvidenceSchema).min(1).max(20),
		returnId: id.optional(),
	})
	.strict()
export const CaseCommandSchema = z.discriminatedUnion('action', [
	z
		.object({ action: z.literal('message'), expectedVersion: z.number().int().positive(), statement: text, evidence: z.array(CaseEvidenceSchema).max(20) })
		.strict(),
	z
		.object({
			action: z.literal('triage'),
			expectedVersion: z.number().int().positive(),
			state: z.enum(['in_review', 'awaiting_customer', 'awaiting_vendor', 'closed']),
			reason: text,
		})
		.strict(),
])
export const CaseReadSchema = z.object({
	id,
	kind: z.enum(['support', 'return', 'dispute']),
	target: CaseTargetSchema,
	state: z.enum(['open', 'in_review', 'awaiting_customer', 'awaiting_vendor', 'decision_pending', 'refund_pending', 'closed']),
	version: z.number().int().positive(),
	policySnapshot: z.unknown(),
	events: z.array(
		z.object({
			version: z.number().int().positive(),
			action: z.enum(['intake', 'message', 'triage', 'proposal', 'approval', 'denial', 'refund_completed']),
			actorRole: z.enum(['customer', 'vendor', 'support', 'finance']),
			payload: z.unknown(),
			occurredAt: z.string().datetime(),
		}),
	),
})
export const CaseResultSchema = CaseReadSchema.extend({ replayed: z.boolean() })
export type CaseTarget = z.infer<typeof CaseTargetSchema>

export const CaseListSchema = z.object({ cases: z.array(CaseReadSchema).max(100) })

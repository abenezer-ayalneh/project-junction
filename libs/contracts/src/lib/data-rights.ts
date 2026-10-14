import { z } from 'zod'

export const RightsRequestCommandSchema = z.object({ kind: z.enum(['export', 'deletion']), reason: z.string().trim().min(10).max(500) }).strict()
export const RightsCommandSchema = z.object({ action: z.enum(['retry', 'cancel']), expectedVersion: z.number().int().positive() }).strict()
export const RightsRequestSchema = z.object({
	id: z.string().uuid(),
	kind: z.enum(['export', 'deletion']),
	state: z.enum(['pending', 'blocked', 'ready', 'completed', 'cancelled', 'expired']),
	version: z.number().int().positive(),
	createdAt: z.string().datetime(),
	expiresAt: z.string().datetime().nullable(),
	blockers: z.array(z.string()),
	evidence: z.record(z.string(), z.unknown()),
})
export const RightsHistorySchema = z.object({
	requests: z.array(RightsRequestSchema),
	accountRequestPendingElsewhere: z.boolean().default(false),
	policy: z.literal('junction-retention-v1-draft'),
	policyAdopted: z.literal(false),
})
export const RightsExportSchema = z.object({
	manifest: z.object({
		format: z.literal('junction-self-export-v1'),
		generatedAt: z.string().datetime(),
		workspaceId: z.string().uuid(),
		exclusions: z.array(z.string()),
	}),
	data: z.record(z.string(), z.unknown()),
})
export const PrivacyHoldCommandSchema = z.discriminatedUnion('action', [
	z
		.object({
			action: z.literal('place'),
			reference: z.string().trim().min(1).max(120),
			nextReviewAt: z.string().datetime(),
			recordClasses: z
				.array(z.enum(['account', 'transaction', 'case', 'security']))
				.min(1)
				.max(4),
			userId: z.string().uuid(),
			workspaceId: z.string().uuid(),
			reason: z.string().trim().min(10).max(500),
		})
		.strict(),
	z.object({ action: z.literal('release'), holdId: z.string().uuid(), reason: z.string().trim().min(10).max(500) }).strict(),
])
export const PrivacyHoldResultSchema = z.object({ id: z.string().uuid(), active: z.boolean(), replayed: z.boolean() })

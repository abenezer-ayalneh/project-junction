import { z } from 'zod'
const uuid = z.string().uuid()
const text = z.string().trim().min(10).max(4000)
export const ReviewTargetSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('goods_line'), lineId: uuid }).strict(),
	z.object({ type: z.literal('booking'), bookingId: uuid }).strict(),
])
export const ReviewSubmitSchema = z
	.object({
		target: ReviewTargetSchema,
		qualityRating: z.number().int().min(1).max(5),
		vendorRating: z.number().int().min(1).max(5),
		text,
		mediaIds: z.array(uuid).max(5).default([]),
		staffFeedback: text.optional(),
	})
	.strict()
export const ReviewCommandSchema = z.discriminatedUnion('action', [
	z
		.object({ action: z.literal('moderate'), expectedVersion: z.number().int().positive(), decision: z.enum(['publish', 'hide', 'reject']), reason: text })
		.strict(),
	z.object({ action: z.literal('report'), expectedVersion: z.number().int().positive(), reason: text }).strict(),
	z.object({ action: z.literal('appeal'), expectedVersion: z.number().int().positive(), reason: text }).strict(),
	z
		.object({
			action: z.literal('resolve_appeal'),
			expectedVersion: z.number().int().positive(),
			decision: z.enum(['publish', 'hide', 'reject']),
			reason: text,
		})
		.strict(),
])
export const ReviewPublicSchema = z.object({
	id: uuid,
	listingId: uuid,
	vendorId: uuid,
	qualityRating: z.number().int().min(1).max(5),
	vendorRating: z.number().int().min(1).max(5),
	text,
	mediaIds: z.array(uuid),
	verified: z.literal(true),
})
export const ReviewReadSchema = ReviewPublicSchema.omit({ verified: true }).extend({
	target: ReviewTargetSchema,
	state: z.enum(['pending', 'published', 'hidden', 'rejected']),
	version: z.number().int().positive(),
	appealState: z.enum(['none', 'open', 'closed']),
	staffFeedback: z.string().nullable(),
	events: z.array(
		z.object({
			id: uuid,
			version: z.number().int().positive(),
			action: z.string(),
			reason: z.string(),
			actorRole: z.enum(['customer', 'vendor', 'trust']),
			occurredAt: z.string().datetime(),
		}),
	),
})
export const ReviewResultSchema = ReviewReadSchema.extend({ replayed: z.boolean() })
export const ReviewPublicListSchema = z.object({
	reviews: z.array(ReviewPublicSchema),
	reputation: z.object({ count: z.number().int().nonnegative(), qualityRating: z.number().nullable(), vendorRating: z.number().nullable() }),
})

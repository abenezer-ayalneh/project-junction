import { z } from 'zod'

import { ListingCategorySchema, ListingKindSchema } from './api.js'
export const SavedSearchFiltersSchema = z
	.object({
		kind: ListingKindSchema.optional(),
		category: ListingCategorySchema.optional(),
		q: z.string().trim().min(1).max(100).optional(),
		vendor: z
			.string()
			.trim()
			.min(3)
			.max(120)
			.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
			.optional(),
		minPriceCents: z.number().int().positive().max(100_000_000).optional(),
		maxPriceCents: z.number().int().positive().max(100_000_000).optional(),
		sort: z.enum(['newest', 'price_asc', 'price_desc']).default('newest'),
	})
	.strict()
	.refine((v) => v.minPriceCents === undefined || v.maxPriceCents === undefined || v.minPriceCents <= v.maxPriceCents, {
		message: 'Maximum price must be at least the minimum price.',
	})
export const SavedSearchCommandSchema = z.object({ filters: SavedSearchFiltersSchema }).strict()
export const SavedSearchReadSchema = z.object({ id: z.string().uuid(), filters: SavedSearchFiltersSchema, createdAt: z.string().datetime() })
export const SavedSearchListSchema = z.object({ searches: z.array(SavedSearchReadSchema) })
export const SavedSearchResultSchema = z.object({ id: z.string().uuid(), saved: z.boolean(), replayed: z.boolean() })

const uuid = z.string().uuid(),
	statement = z.string().trim().min(10).max(4000),
	version = z.number().int().positive()
export const VendorUpdateSubmitSchema = z.object({ listingId: uuid.optional(), text: statement }).strict()
export const ContentDecisionSchema = z.discriminatedUnion('action', [
	z.object({ action: z.literal('moderate'), expectedVersion: version, decision: z.enum(['publish', 'hide', 'reject']), reason: statement }).strict(),
	z.object({ action: z.literal('report'), expectedVersion: version, reason: statement }).strict(),
	z.object({ action: z.literal('appeal'), expectedVersion: version, reason: statement }).strict(),
	z.object({ action: z.literal('resolve_appeal'), expectedVersion: version, decision: z.enum(['publish', 'hide', 'reject']), reason: statement }).strict(),
])
export const ContentEventSchema = z.object({
	id: uuid,
	version,
	action: z.string(),
	actorRole: z.enum(['customer', 'vendor', 'trust']),
	reason: statement,
	occurredAt: z.string().datetime(),
})
export const VendorUpdatePublicSchema = z.object({ id: uuid, vendorId: uuid, listingId: uuid.nullable(), text: statement, createdAt: z.string().datetime() })
export const VendorUpdateReadSchema = VendorUpdatePublicSchema.extend({
	version,
	state: z.enum(['pending', 'published', 'hidden', 'rejected']),
	appealState: z.enum(['none', 'open', 'closed']),
	events: z.array(ContentEventSchema),
})
export const VendorUpdateResultSchema = VendorUpdateReadSchema.extend({ replayed: z.boolean() })
export const VendorUpdateCommandResultSchema = z.union([VendorUpdateResultSchema, z.object({ id: uuid, version, replayed: z.boolean() })])
export const VendorUpdateListSchema = z.object({ updates: z.array(VendorUpdatePublicSchema) })
export const InquiryOpenSchema = z.object({ text: statement }).strict()
export const InquiryCommandSchema = z.discriminatedUnion('action', [
	z.object({ action: z.literal('message'), expectedVersion: version, text: statement, mediaIds: z.array(uuid).max(5).default([]) }).strict(),
	z.object({ action: z.literal('block'), expectedVersion: version, blocked: z.boolean(), reason: statement }).strict(),
	z.object({ action: z.literal('report'), expectedVersion: version, reason: statement }).strict(),
	z.object({ action: z.literal('moderate'), expectedVersion: version, state: z.enum(['open', 'restricted']), reason: statement }).strict(),
	z.object({ action: z.literal('appeal'), expectedVersion: version, reason: statement }).strict(),
	z.object({ action: z.literal('resolve_appeal'), expectedVersion: version, state: z.enum(['open', 'restricted']), reason: statement }).strict(),
])
export const InquiryReadSchema = z.object({
	id: uuid,
	listingId: uuid,
	vendorId: uuid,
	offeringSnapshot: z.object({ kind: ListingKindSchema, title: z.string(), version: z.number().int().positive() }),
	version,
	state: z.enum(['open', 'restricted']),
	appealState: z.enum(['none', 'open', 'closed']),
	customerBlocked: z.boolean(),
	vendorBlocked: z.boolean(),
	events: z.array(
		z.object({
			id: uuid,
			version,
			action: z.string(),
			actorRole: z.enum(['customer', 'vendor', 'trust']),
			text: z.string().nullable(),
			mediaIds: z.array(uuid),
			reason: z.string().nullable(),
			occurredAt: z.string().datetime(),
		}),
	),
})
export const InquiryResultSchema = InquiryReadSchema.extend({ replayed: z.boolean() })
export const InquiryListSchema = z.object({ inquiries: z.array(InquiryReadSchema) })

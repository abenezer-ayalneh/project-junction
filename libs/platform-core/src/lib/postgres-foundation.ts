import { createHash, randomUUID } from 'node:crypto'

import { PrismaPg } from '@prisma/adapter-pg'
import {
	type AccessContext,
	AccessContextSchema,
	ActiveVendorSelectionResultSchema,
	ActiveVendorSelectionSchema,
	AuditMarkerCommandSchema,
	CatalogHealthSchema,
	CatalogImportCommandSchema,
	CatalogImportResultSchema,
	CheckoutEligibilitySchema,
	CustomerDiscoveryStateSchema,
	DiscoveryPreferenceSchema,
	DiscoveryPreferenceUpdateSchema,
	type DomainEvent,
	DomainEventSchema,
	EngagementMutationSchema,
	IdempotencyKeySchema,
	IdentityVerificationStatusSchema,
	ImageUploadIntentCommandSchema,
	ImageUploadIntentSchema,
	InventoryAvailabilityQuerySchema,
	InventoryAvailabilitySchema,
	InventoryMovementCommandSchema,
	InventoryMovementResultSchema,
	InventoryTransferCommandSchema,
	InventoryTransferResultSchema,
	ListingCommandResultSchema,
	ListingDraftSchema,
	ListingReviewCommandSchema,
	ListingRevisionCommandSchema,
	LocationReadSchema,
	LocationScheduleCommandSchema,
	MediaAssetSchema,
	MediaPreviewSchema,
	MediaProcessingCommandSchema,
	MediaRetentionHoldCommandSchema,
	MediaRetentionResultSchema,
	MediaReviewCommandSchema,
	MediaReviewQueueQuerySchema,
	MediaReviewQueueSchema,
	MediaReviewResultSchema,
	MediaUploadCompleteCommandSchema,
	MediaUploadIntentCommandSchema,
	MediaUploadIntentSchema,
	Phase01ImageLimits,
	Phase01MediaLimits,
	PlatformReviewQueueQuerySchema,
	PlatformReviewQueueSchema,
	PublicListingBrowseQuerySchema,
	PublicListingDetailSchema,
	PublicListingPageSchema,
	PublicListingSummarySchema,
	PublicProductAvailabilityQuerySchema,
	PublicProductAvailabilitySchema,
	PublicStorefrontSchema,
	PublicVendorBrowseQuerySchema,
	PublicVendorPageSchema,
	type RealtimeFoundationEvent,
	RealtimeFoundationEventSchema,
	RecommendationPageSchema,
	ServiceSchedulingRulesCommandSchema,
	StaffScheduleCommandSchema,
	StorefrontUpdateSchema,
	VendorApplicationCommandSchema,
	VendorApplicationResultSchema,
	VendorApplicationReviewSchema,
	VendorCatalogSchema,
	VendorFollowMutationSchema,
	VendorMembershipsSchema,
} from 'contracts'

import { Prisma, PrismaClient } from '../../generated/prisma/index.js'
import { AccessDeniedError, assertElevatedSession, assertRequiredMfa, assertScope } from './access.js'
import { BookingAttendance } from './booking-attendance.js'
import { bookingCalendar } from './booking-calendar.js'
import { BookingChanges } from './booking-changes.js'
import { BookingHolds } from './booking-holds.js'
import { BookingMeetings } from './booking-meetings.js'
import { Bookings } from './bookings.js'
import { CaseSourceCompensation } from './case-economic-source.js'
import { CaseOperations } from './case-operations.js'
import { CaseReservations } from './case-reservations.js'
import { CATALOG_CSV_HEADER, decodeCatalogCsvText, encodeCatalogCsvField, parseCatalogCsv } from './catalog-csv.js'
import { CheckoutFinanceConfiguration } from './checkout-finance-config.js'
import { CheckoutPricing } from './checkout-pricing.js'
import { DataRights } from './data-rights.js'
import { DiditSandboxAdapter } from './didit.js'
import { ComponentEarnings, refreshEarnings } from './earnings.js'
import { engagementLock } from './engagement-authority.js'
import { type ExternalEffectAdapter, UnconfiguredExternalEffectAdapter } from './external-effects.js'
import { FirstPartyAnalytics } from './first-party-analytics.js'
import { GoodsCancellation } from './goods-cancellation.js'
import { GoodsCheckout } from './goods-checkout.js'
import { goodsAudit, goodsEmit } from './goods-support.js'
import { IdempotencyConflictError, stableHash } from './idempotency.js'
import { LocalGoodsPaymentAdapter } from './local-goods-payment.js'
import { LocalMixedPaymentAdapter } from './local-mixed-payment.js'
import { type DeletionJournal, S3DeletionJournal } from './media-retention.js'
import { type MediaStore, S3MediaStore } from './media-store.js'
import type { MeetingProviderAdapter } from './meeting-provider.js'
import { MixedCartCheckout } from './mixed-cart.js'
import { MixedCheckoutHolds } from './mixed-holds.js'
import { MixedCheckoutPayments } from './mixed-payments.js'
import { MixedPurchases } from './mixed-purchases.js'
import { MixedComponentRefunds } from './mixed-refunds.js'
import { type NotificationProvider, Notifications } from './notifications.js'
import { OfferingInquiries } from './offering-inquiries.js'
import { PromotionBudget } from './promotion-budget.js'
import { applicationRuntimeMode } from './runtime.js'
import { SavedEngagement } from './saved-engagement.js'
import { ServiceDefinitions } from './service-definitions.js'
import { ServiceScheduling } from './service-scheduling.js'
import { FinanceSettlement } from './settlement.js'
import { ScopedSupportCases } from './support-cases.js'
import { TrustEnforcement } from './trust-enforcement.js'
import { VendorUpdates } from './vendor-updates.js'
import { VerifiedReviews } from './verified-reviews.js'
import { MediaRejectedError, VideoProcessor } from './video-processor.js'

type Transaction = Prisma.TransactionClient
const rejectedMediaRetentionDays = 30
const rejectedMediaRetentionPolicy = 'rejected-media-v1'
function rejectionRetention(now = new Date()) {
	return { rejectedAt: now, retentionDueAt: new Date(now.getTime() + rejectedMediaRetentionDays * 86400000), retentionPolicy: rejectedMediaRetentionPolicy }
}
export interface DurableClaim {
	id: string
	claimToken: string
	payload: unknown
	attempts: number
}
const auditMarkerMethod = 'POST /v1/foundation/audit-markers'
const elevatedAuditMarkerMethod = 'POST /v1/foundation/elevated-audit-markers'
const realtimeReplayLimit = 25
const publicRealtimeTypes = ['ListingPublished', 'ListingUnpublished', 'StorefrontUpdated'] as const
const stagingDeliveryTypes = [
	'VendorApplicationSubmitted',
	'VendorApplicationReviewed',
	'ListingSubmittedForReview',
	'ListingRevised',
	'ListingPublished',
	'ListingUnpublished',
	'StorefrontUpdated',
	'MediaQuarantined',
	'MediaProcessed',
	'MediaRejected',
	'MediaReviewed',
	'CatalogImportCommitted',
	'StockMoved',
	'GoodsConfigurationUpdated',
	'GoodsQuoteCreated',
	'HoldCreated',
	'HoldReleased',
	'HoldExpired',
] as const satisfies readonly DomainEvent['type'][]
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
function isVerifiedAdult(user: { adultVerificationState: string; verifiedAt: Date | null }): boolean {
	return Boolean(user.verifiedAt) && user.adultVerificationState === 'verified'
}

function hasRequiredIdentity(user: { adultVerificationState: string; verifiedAt: Date | null }): boolean {
	return applicationRuntimeMode() === 'local' || isVerifiedAdult(user)
}

/** Prisma owns CRUD; parameterized SQL below is restricted to concurrency locks/claims. */
export class PostgresFoundation {
	readonly db: PrismaClient
	private readonly rights: DataRights
	private readonly bookingAttendance: BookingAttendance
	private readonly bookingMeetings: BookingMeetings
	private readonly bookingChanges: BookingChanges
	private readonly bookings: Bookings
	private readonly bookingHolds: BookingHolds
	private readonly scheduling: ServiceScheduling
	private readonly services: ServiceDefinitions
	private readonly checkoutFinance: CheckoutFinanceConfiguration
	private readonly caseOperations: CaseOperations
	private readonly cases: ScopedSupportCases
	private readonly vendorUpdates: VendorUpdates
	private readonly analytics: FirstPartyAnalytics
	private readonly notifications: Notifications
	private readonly inquiries: OfferingInquiries
	private readonly engagement: SavedEngagement
	private readonly reviews: VerifiedReviews
	private readonly trust: TrustEnforcement
	private readonly settlement: FinanceSettlement
	private readonly earnings: ComponentEarnings
	private readonly mixedPurchases: MixedPurchases
	private readonly mixedRefunds: MixedComponentRefunds
	private readonly mixedPayments: MixedCheckoutPayments
	private readonly mixedHolds: MixedCheckoutHolds
	private readonly mixedCart: MixedCartCheckout
	private readonly goods: GoodsCheckout
	private readonly publicWorkspaceKind = 'real'
	private readonly externalEffects: ExternalEffectAdapter
	private readonly mediaStore: MediaStore | undefined
	private readonly deletionJournal: DeletionJournal | undefined
	private readonly videoProcessor: VideoProcessor | undefined
	constructor(
		url: string,
		externalEffects?: ExternalEffectAdapter,
		mediaStore?: MediaStore,
		videoProcessor?: VideoProcessor,
		deletionJournal?: DeletionJournal,
		goodsClock: () => Date = () => new Date(),
		goodsPayments?: LocalGoodsPaymentAdapter,
		meetingProvider?: MeetingProviderAdapter,
		mixedPayments?: LocalMixedPaymentAdapter,
	) {
		const schema = new URL(url).searchParams.get('schema') ?? 'public'
		if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Unsupported database schema name.')
		this.db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, options: `-c search_path=${schema},public` }, { schema }) })
		this.mixedRefunds = new MixedComponentRefunds(
			{
				db: this.db,
				derive: (tx, s, options) => this.derive(tx, s, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, ctx, k, m, r, c) => this.replayOrCreate(tx, ctx, k, m, r, c),
				now: goodsClock,
			},
			mixedPayments ?? new LocalMixedPaymentAdapter(),
		)
		this.scheduling = new ServiceScheduling({
			db: this.db,
			derive: (tx, sessionId) => this.derive(tx, sessionId),
			lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
			replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
			now: goodsClock,
		})
		this.bookings = new Bookings(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
				payments: goodsPayments,
				mixedRefunds: this.mixedRefunds,
			},
			this.scheduling,
		)
		this.bookingMeetings = new BookingMeetings(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.bookings,
			meetingProvider,
		)
		this.bookingAttendance = new BookingAttendance(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.bookingMeetings,
		)

		this.bookingChanges = new BookingChanges(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.scheduling,
			this.bookings,
		)
		this.bookingHolds = new BookingHolds(
			{
				db: this.db,
				expireMixed: (tx) => this.mixedHolds.expireInTransaction(tx),
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.scheduling,
		)
		this.services = new ServiceDefinitions({
			db: this.db,
			derive: (tx, sessionId) => this.derive(tx, sessionId),
			lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
			replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
			now: goodsClock,
		})
		this.goods = new GoodsCheckout({
			db: this.db,
			expireMixed: (tx) => this.mixedHolds.expireInTransaction(tx),
			derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
			lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
			replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
			now: goodsClock,
			payments: goodsPayments,
			mixedRefunds: this.mixedRefunds,
		})
		const pricing = new CheckoutPricing()
		this.checkoutFinance = new CheckoutFinanceConfiguration(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			pricing,
		)
		this.mixedCart = new MixedCartCheckout(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.goods,
			this.scheduling,
			pricing,
			(tx, cartId) => this.mixedHolds.expireInTransaction(tx, cartId),
		)
		this.mixedHolds = new MixedCheckoutHolds(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.mixedCart,
			this.scheduling,
			this.goods,
			this.bookingHolds,
			new PromotionBudget(goodsClock, pricing),
			(tx, id) => this.mixedPayments.abandoned(tx, id),
			(tx, id) => this.mixedPayments.beforeExpiry(tx, id),
		)
		this.earnings = new ComponentEarnings({
			db: this.db,
			derive: (tx, s, o) => this.derive(tx, s, o),
			lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
			replay: (tx, c, k, m, r, f) => this.replayOrCreate(tx, c, k, m, r, f),
			now: goodsClock,
		})
		const caseDeps = {
			db: this.db,
			derive: (tx: Transaction, sessionId: string | undefined, options?: { allowRestrictedVendor?: boolean }) => this.derive(tx, sessionId, options),
			lockWorkspace: (tx: Transaction, id: string) => this.workspaceLock(tx, id),
			replay: <T>(tx: Transaction, c: AccessContext, k: string, m: string, r: unknown, f: () => Promise<T>) => this.replayOrCreate(tx, c, k, m, r, f),
			now: goodsClock,
			mixedRefunds: this.mixedRefunds,
		}
		this.vendorUpdates = new VendorUpdates(caseDeps)
		this.analytics = new FirstPartyAnalytics(caseDeps)
		this.notifications = new Notifications(caseDeps)
		this.rights = new DataRights(caseDeps, url)
		this.inquiries = new OfferingInquiries(caseDeps)
		this.engagement = new SavedEngagement(caseDeps)
		this.reviews = new VerifiedReviews(caseDeps)
		this.trust = new TrustEnforcement(caseDeps)
		const caseReservations = new CaseReservations(this.mixedRefunds, goodsClock)
		this.cases = new ScopedSupportCases(caseDeps, async (tx, row) => {
			await caseReservations.reserve(tx, row)
			await refreshEarnings(tx, goodsClock(), row.vendorWorkspaceId)
		})
		this.caseOperations = new CaseOperations(
			caseDeps,
			this.cases,
			caseReservations,
			new CaseSourceCompensation(caseDeps, this.mixedRefunds, new GoodsCancellation(caseDeps), this.bookings),
		)

		this.settlement = new FinanceSettlement({
			db: this.db,
			derive: (tx, s, o) => this.derive(tx, s, o),
			lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
			replay: (tx, c, k, m, r, f) => this.replayOrCreate(tx, c, k, m, r, f),
			now: goodsClock,
		})
		this.mixedPurchases = new MixedPurchases(
			{
				db: this.db,
				derive: (tx, s, options) => this.derive(tx, s, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, ctx, k, m, r, c) => this.replayOrCreate(tx, ctx, k, m, r, c),
				now: goodsClock,
				mixedRefunds: this.mixedRefunds,
			},
			new PromotionBudget(goodsClock, pricing),
		)
		this.mixedPayments = new MixedCheckoutPayments(
			{
				db: this.db,
				derive: (tx, sessionId, options) => this.derive(tx, sessionId, options),
				lockWorkspace: (tx, id) => this.workspaceLock(tx, id),
				replay: (tx, context, key, method, request, create) => this.replayOrCreate(tx, context, key, method, request, create),
				now: goodsClock,
			},
			this.mixedHolds,
			mixedPayments ?? new LocalMixedPaymentAdapter(),
			(tx, p) => this.mixedPurchases.commit(tx, p),
		)
		this.externalEffects = externalEffects ?? new UnconfiguredExternalEffectAdapter()
		this.mediaStore = mediaStore ?? S3MediaStore.fromEnvironment()
		this.deletionJournal = deletionJournal ?? S3DeletionJournal.fromEnvironment()
		this.videoProcessor = videoProcessor ?? VideoProcessor.fromEnvironment()
	}
	close() {
		return this.db.$disconnect()
	}
	async health() {
		await this.db.workspace.count()
	}

	private requireResourceId(value: string) {
		if (!uuidPattern.test(value)) throw new AccessDeniedError()
		return value
	}

	private requireMediaStore(): MediaStore {
		if (!this.mediaStore) throw new Error('Media object storage is not configured.')
		return this.mediaStore
	}

	accessContext(sessionId: string | undefined) {
		return this.db.$transaction((tx) => this.derive(tx, sessionId, { allowRestrictedVendor: true }))
	}

	async listOwnerMemberships(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			if (context.actor.kind !== 'user') throw new AccessDeniedError()
			const memberships = await tx.vendorMembership.findMany({
				where: {
					userId: context.actor.userId,
					role: 'vendor_owner',
					revokedAt: null,
					vendor: { workspaceId: context.workspaceId, applicationState: { not: 'rejected' } },
				},
				include: { vendor: true },
				orderBy: { vendorId: 'asc' },
			})
			return VendorMembershipsSchema.parse({
				activeVendorId: context.activeVendorId,
				items: memberships.map(({ vendorId, vendor }) => ({
					vendorId,
					displayName: vendor.displayName || vendor.publicSlug || 'Vendor',
					active: context.activeVendorId === vendorId,
				})),
			})
		})
	}

	async selectActiveVendor(sessionId: string | undefined, input: unknown) {
		const { vendorId } = ActiveVendorSelectionSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			if (context.actor.kind !== 'user') throw new AccessDeniedError()
			if (vendorId) {
				assertRequiredMfa(context)
				await tx.$queryRaw`SELECT id FROM "vendor_memberships" WHERE "user_id" = ${context.actor.userId}::uuid AND "vendor_id" = ${vendorId}::uuid FOR SHARE`
				await tx.$queryRaw`SELECT id FROM "vendors" WHERE id = ${vendorId}::uuid FOR SHARE`
				const membership = await tx.vendorMembership.findUnique({
					where: { userId_vendorId: { userId: context.actor.userId, vendorId } },
					include: { vendor: true },
				})
				if (
					!membership ||
					membership.revokedAt ||
					membership.role !== 'vendor_owner' ||
					membership.vendor.workspaceId !== context.workspaceId ||
					membership.vendor.applicationState === 'rejected'
				)
					throw new AccessDeniedError()
			}
			if (context.activeVendorId !== vendorId) {
				await tx.session.update({ where: { id: context.session.id }, data: { activeVendorId: vendorId, activeRole: vendorId ? 'vendor_owner' : null } })
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: context.actor.userId,
						action: 'session.active-vendor-selected',
						correlationId: randomUUID(),
						metadata: json({ fromVendorId: context.activeVendorId, toVendorId: vendorId }),
					},
				})
			}
			return ActiveVendorSelectionResultSchema.parse({ activeVendorId: vendorId })
		})
	}

	async ensureAuthenticatedSession(input: { sessionId: string; userId: string; email: string; expiresAt: Date }) {
		this.requireResourceId(input.sessionId)
		this.requireResourceId(input.userId)
		if (input.expiresAt <= new Date()) throw new AccessDeniedError()
		await this.db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(20260925, hashtext(${input.userId}))`
			const existing = await tx.session.findUnique({ where: { id: input.sessionId }, include: { workspace: true } })
			if (existing) {
				if (existing.userId !== input.userId || existing.revokedAt || existing.workspace.kind !== 'real') throw new AccessDeniedError()
				if (existing.expiresAt < input.expiresAt || (existing.activeRole === 'customer' && !existing.activeVendorId))
					await tx.session.update({
						where: { id: existing.id },
						data: {
							...(existing.expiresAt < input.expiresAt ? { expiresAt: input.expiresAt } : {}),
							...(existing.activeRole === 'customer' && !existing.activeVendorId ? { activeRole: null } : {}),
						},
					})
				return
			}
			await tx.$queryRaw`SELECT id FROM users WHERE id=${input.userId}::uuid FOR UPDATE`
			const priorIdentity = await tx.user.findUnique({ where: { id: input.userId } })
			if (priorIdentity?.closedAt) throw new AccessDeniedError()
			const user = await tx.user.upsert({
				where: { id: input.userId },
				create: { id: input.userId, email: input.email, adultVerificationState: 'unverified' },
				update: { email: input.email },
			})
			// One real marketplace scope lets separately signed-up Vendors reach the same
			// review queue. Serialize creation so concurrent first sign-ups cannot split it.
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(20260925, 1)`
			const prior = await tx.session.findFirst({ where: { userId: user.id, workspace: { kind: 'real' } }, orderBy: { createdAt: 'asc' } })
			const sharedWorkspace = prior?.workspaceId
				? null
				: await tx.workspace.findFirst({ where: { kind: 'real' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } })
			const workspaceId = prior?.workspaceId ?? sharedWorkspace?.id ?? (await tx.workspace.create({ data: { kind: 'real' } })).id
			const ownerMemberships = await tx.vendorMembership.findMany({
				where: {
					userId: user.id,
					role: 'vendor_owner',
					revokedAt: null,
					vendor: { workspaceId, applicationState: { notIn: ['rejected', 'restricted'] } },
				},
				take: 2,
			})
			const activeOwner = ownerMemberships.length === 1 ? ownerMemberships[0] : null
			await tx.session.create({
				data: {
					id: input.sessionId,
					userId: user.id,
					workspaceId,
					expiresAt: input.expiresAt,
					activeVendorId: activeOwner?.vendorId ?? null,
					activeRole: activeOwner ? 'vendor_owner' : null,
				},
			})
		})
	}

	async markVerifiedSecondFactor(sessionId: string, userId: string, verifiedAt: Date) {
		this.requireResourceId(sessionId)
		this.requireResourceId(userId)
		const updated = await this.db.session.updateMany({
			where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: verifiedAt }, workspace: { kind: 'real' } },
			data: { mfaVerifiedAt: verifiedAt, recentAuthAt: verifiedAt },
		})
		if (updated.count !== 1) throw new AccessDeniedError()
	}

	async authenticatedIdentity(sessionId: string | undefined) {
		if (!sessionId) throw new AccessDeniedError()
		this.requireResourceId(sessionId)
		const session = await this.db.session.findUnique({ where: { id: sessionId }, include: { user: true, workspace: true } })
		if (!session?.user || session.revokedAt || session.expiresAt <= new Date() || session.workspace.kind !== 'real') throw new AccessDeniedError()
		return { userId: session.user.id, email: session.user.email }
	}

	readVendorPayouts(sessionId: string | undefined) {
		return this.settlement.vendorRead(sessionId)
	}

	submitVendorUpdate(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.vendorUpdates.submit(s, k, id, input)
	}
	readVendorUpdate(s: string | undefined, id: string) {
		return this.vendorUpdates.read(s, id)
	}
	listPrivateVendorUpdates(s: string | undefined, id: string) {
		return this.vendorUpdates.privateList(s, id)
	}
	vendorUpdateCommand(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.vendorUpdates.command(s, k, id, input)
	}
	listPublicVendorUpdates(id: string) {
		return this.vendorUpdates.publicList(id)
	}
	listFollowedVendorUpdates(s: string | undefined) {
		return this.vendorUpdates.followed(s)
	}
	openInquiry(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.inquiries.open(s, k, id, input)
	}
	readInquiry(s: string | undefined, id: string) {
		return this.inquiries.read(s, id)
	}
	listOfferingInquiries(s: string | undefined, id: string) {
		return this.inquiries.list(s, id)
	}
	inquiryCommand(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.inquiries.command(s, k, id, input)
	}
	readInquiryMediaQueue(s: string | undefined, id: string) {
		return this.inquiries.mediaQueue(s, id)
	}
	async readInquiryImage(s: string | undefined, id: string) {
		const m = await this.inquiries.mediaAccess(s, id)
		return { body: await this.requireMediaStore().readPrivate(m.renditionKey, Phase01ImageLimits.maxUploadBytes, 'image/jpeg'), contentType: 'image/jpeg' }
	}
	listSavedSearches(s: string | undefined) {
		return this.engagement.list(s)
	}
	createSavedSearch(s: string | undefined, k: string | undefined, input: unknown) {
		return this.engagement.create(s, k, input)
	}
	removeSavedSearch(s: string | undefined, k: string | undefined, id: string) {
		return this.engagement.remove(s, k, id)
	}
	listReviews(s: string | undefined) {
		return this.reviews.list(s)
	}
	readReviewMediaQueue(s: string | undefined) {
		return this.reviews.mediaQueue(s)
	}
	readReview(s: string | undefined, id: string) {
		return this.reviews.read(s, id)
	}
	submitReview(s: string | undefined, k: string | undefined, input: unknown) {
		return this.reviews.submit(s, k, input)
	}
	reviewCommand(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.reviews.command(s, k, id, input)
	}
	readPublicVendorReviews(id: string) {
		return this.reviews.publicList(id, 'vendor')
	}
	readPublicReviews(id: string) {
		return this.reviews.publicList(id)
	}

	async readTrust(s: string | undefined, id: string) {
		return this.trust.read(s, id)
	}
	async trustCommand(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.trust.command(s, k, id, input)
	}

	caseResolution(s: string | undefined, k: string | undefined, id: string, input: unknown) {
		return this.caseOperations.command(s, k, id, input)
	}
	readCaseOperations(s: string | undefined, id: string) {
		return this.caseOperations.read(s, id)
	}
	completeCaseRefunds() {
		return this.caseOperations.complete()
	}

	listCases(s: string | undefined) {
		return this.cases.list(s)
	}
	caseIntake(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.cases.intake(sessionId, key, input)
	}
	readCase(sessionId: string | undefined, id: string) {
		return this.cases.read(sessionId, id)
	}
	caseCommand(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.cases.command(sessionId, key, id, input)
	}

	financeCommand(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.settlement.command(sessionId, key, input)
	}
	readFinance(sessionId: string | undefined, workspaceId: string) {
		return this.settlement.read(sessionId, workspaceId)
	}
	runWeeklyPayouts() {
		return this.settlement.tick()
	}

	readVendorEarnings(sessionId: string | undefined) {
		return this.earnings.read(sessionId)
	}
	releaseEarnings() {
		return this.earnings.refresh()
	}

	async readCheckoutEligibility(sessionId: string | undefined) {
		const { userId } = await this.authenticatedIdentity(sessionId)
		const user = await this.db.user.findUniqueOrThrow({ where: { id: userId }, select: { adultVerificationState: true, verifiedAt: true } })
		return CheckoutEligibilitySchema.parse({
			status: ['verified', 'rejected'].includes(user.adultVerificationState) ? user.adultVerificationState : 'unverified',
			canReserve: user.adultVerificationState === 'verified' && user.verifiedAt !== null,
			verificationDeferred: applicationRuntimeMode() === 'local',
		})
	}

	async identityVerificationStatus(sessionId: string | undefined) {
		const { userId } = await this.authenticatedIdentity(sessionId)
		const user = await this.db.user.findUnique({ where: { id: userId }, select: { adultVerificationState: true } })
		if (!user) throw new AccessDeniedError()
		const status = user.adultVerificationState
		if (status !== 'verified' && status !== 'rejected') return IdentityVerificationStatusSchema.parse({ status: 'unverified' })
		return IdentityVerificationStatusSchema.parse({ status })
	}

	async recordDiditSessionIssued(userId: string, providerReference: string) {
		this.requireResourceId(userId)
		if (!providerReference || providerReference.length > 200) throw new AccessDeniedError()
		return this.db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'didit-user:' + userId}, 0))`
			const session = await tx.session.findFirst({ where: { userId, workspace: { kind: 'real' } }, orderBy: { createdAt: 'asc' } })
			if (!session) throw new AccessDeniedError()
			await tx.identityVerificationSession.updateMany({
				where: { userId, provider: 'didit-sandbox', state: { in: ['issued', 'pending_review'] } },
				data: { state: 'superseded', completedAt: new Date() },
			})
			return tx.identityVerificationSession.upsert({
				where: { provider_providerReference: { provider: 'didit-sandbox', providerReference } },
				create: { userId, workspaceId: session.workspaceId, provider: 'didit-sandbox', providerReference },
				update: {},
			})
		})
	}

	async recordDiditSessionUpdate(input: {
		eventId: string
		sessionId: string
		userId: string
		eventType: string
		status: string
		observedAt: string
		sandboxMode: boolean
	}) {
		this.requireResourceId(input.userId)
		return this.db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'didit:' + input.eventId}, 0))`
			const prior = await tx.providerInboxEvent.findUnique({
				where: { provider_providerEventId: { provider: 'didit-sandbox', providerEventId: input.eventId } },
			})
			if (prior) return { accepted: true, duplicate: true }
			const verificationSession = await tx.identityVerificationSession.findUnique({
				where: { provider_providerReference: { provider: 'didit-sandbox', providerReference: input.sessionId } },
			})
			if (!verificationSession || verificationSession.userId !== input.userId || verificationSession.state === 'superseded') throw new AccessDeniedError()
			const revocation = input.status !== 'Approved'
			if (revocation) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'didit-user:' + input.userId}, 0))`
			await tx.providerInboxEvent.create({
				data: {
					provider: 'didit-sandbox',
					providerEventId: input.eventId,
					providerReference: input.sessionId,
					workspaceId: verificationSession.workspaceId,
					payloadHash: stableHash(input),
					payload: json(input),
					reconciliationState: 'pending_review',
				},
			})
			if (revocation) {
				await tx.user.update({ where: { id: input.userId }, data: { adultVerificationState: 'unverified', verifiedAt: null } })
				await tx.auditLog.create({
					data: {
						workspaceId: verificationSession.workspaceId,
						actorId: null,
						action: 'identity.didit-revoked',
						correlationId: randomUUID(),
						metadata: json({ userId: input.userId, providerEventId: input.eventId, sessionId: input.sessionId, eventType: input.eventType }),
					},
				})
			}
			await tx.identityVerificationSession.update({
				where: { id: verificationSession.id },
				data: { state: 'pending_review', lastCheckedAt: new Date() },
			})
			return { accepted: true, duplicate: false }
		})
	}

	async reconcileOneDiditSession(adapter: DiditSandboxAdapter) {
		const event = await this.db.providerInboxEvent.findFirst({
			where: { provider: 'didit-sandbox', reconciliationState: 'pending_review' },
			orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
		})
		if (!event) return this.reconcileIssuedDiditSession(adapter)
		const payload = event.payload as Record<string, unknown>
		if (typeof payload['userId'] !== 'string' || typeof payload['sessionId'] !== 'string' || typeof payload['status'] !== 'string') {
			throw new Error('Invalid stored Didit session update.')
		}
		const userId = payload['userId']
		const sessionId = payload['sessionId']
		const current = await adapter.currentDecision(sessionId)
		const approved = payload['status'] === 'Approved' && current.status === 'Approved'
		const rejected = payload['status'] === 'Declined' && current.status === 'Declined'
		const state = approved ? 'verified' : rejected ? 'rejected' : 'unverified'
		const outcome = await this.db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'didit-user:' + userId}, 0))`
			const pending = await tx.providerInboxEvent.findUniqueOrThrow({ where: { id: event.id } })
			if (pending.reconciliationState !== 'pending_review') return null
			const verificationSession = await tx.identityVerificationSession.findUnique({
				where: { provider_providerReference: { provider: 'didit-sandbox', providerReference: sessionId } },
			})
			const now = new Date()
			if (!verificationSession || verificationSession.userId !== userId || verificationSession.state !== 'pending_review') {
				await tx.providerInboxEvent.update({
					where: { id: event.id },
					data: { reconciliationState: 'reconciled', reconciledAt: now, processedAt: now },
				})
				return 'unverified'
			}
			const laterRevocations = await tx.$queryRaw<Array<{ id: string }>>`
				SELECT id FROM provider_inbox_events
				WHERE provider = 'didit-sandbox'
					AND payload->>'userId' = ${userId}
					AND payload->>'status' <> 'Approved'
					AND payload->>'observedAt' >= ${String(payload['observedAt'])}
				LIMIT 1`
			const realSession = await tx.session.findFirst({ where: { userId, workspaceId: event.workspaceId ?? undefined, workspace: { kind: 'real' } } })
			if (!realSession) throw new AccessDeniedError()
			const reconciledState = approved && laterRevocations.length === 0 ? 'verified' : rejected ? 'rejected' : 'unverified'
			await tx.user.update({
				where: { id: userId },
				data: { adultVerificationState: reconciledState, verifiedAt: reconciledState === 'verified' ? new Date() : null },
			})
			await tx.providerInboxEvent.update({ where: { id: event.id }, data: { reconciliationState: 'reconciled', reconciledAt: now, processedAt: now } })
			await tx.identityVerificationSession.updateMany({
				where: { id: verificationSession.id, state: 'pending_review' },
				data: { state: 'reconciled', lastCheckedAt: now, completedAt: now },
			})
			await tx.auditLog.create({
				data: {
					workspaceId: event.workspaceId,
					actorId: userId,
					action: 'identity.didit-reviewed',
					correlationId: randomUUID(),
					metadata: json({
						providerEventId: event.providerEventId,
						sessionId,
						providerStatus: current.status,
						state: reconciledState,
					}),
				},
			})
			return reconciledState
		})
		return { processed: outcome !== null, state: outcome ?? state }
	}

	private async reconcileIssuedDiditSession(adapter: DiditSandboxAdapter) {
		const issued = await this.db.identityVerificationSession.findFirst({
			where: { provider: 'didit-sandbox', state: 'issued' },
			orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
		})
		if (!issued) return { processed: false }
		const current = await adapter.currentDecision(issued.providerReference)
		const now = new Date()
		if (current.status !== 'Approved' && current.status !== 'Declined') {
			await this.db.identityVerificationSession.updateMany({
				where: { id: issued.id, state: 'issued' },
				data: { lastCheckedAt: now },
			})
			return { processed: false }
		}
		const providerEventId = `reconciliation:${issued.id}:${current.status}`
		await this.db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'didit-user:' + issued.userId}, 0))`
			const currentIssued = await tx.identityVerificationSession.findUniqueOrThrow({ where: { id: issued.id } })
			if (currentIssued.state !== 'issued') return
			await tx.providerInboxEvent.upsert({
				where: { provider_providerEventId: { provider: 'didit-sandbox', providerEventId } },
				create: {
					provider: 'didit-sandbox',
					providerEventId,
					providerReference: issued.providerReference,
					workspaceId: issued.workspaceId,
					payloadHash: stableHash({
						userId: issued.userId,
						sessionId: issued.providerReference,
						status: current.status,
						source: 'provider_reconciliation',
					}),
					payload: json({
						userId: issued.userId,
						sessionId: issued.providerReference,
						status: current.status,
						observedAt: now.toISOString(),
						source: 'provider_reconciliation',
					}),
					reconciliationState: 'pending_review',
				},
				update: {},
			})
			await tx.identityVerificationSession.update({ where: { id: issued.id }, data: { state: 'pending_review', lastCheckedAt: now } })
			await tx.auditLog.create({
				data: {
					workspaceId: issued.workspaceId,
					actorId: null,
					action: 'identity.didit-reconciliation-queued',
					correlationId: randomUUID(),
					metadata: json({ sessionId: issued.providerReference, providerStatus: current.status }),
				},
			})
		})
		return { processed: true, state: 'unverified' }
	}

	async readLocation(sessionId: string | undefined, locationId: string) {
		this.requireResourceId(locationId)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const location = await tx.location.findUnique({ where: { id: locationId }, include: { vendor: true } })
			if (!location) throw new AccessDeniedError()
			assertScope(context, { workspaceId: location.vendor.workspaceId, vendorId: location.vendorId, locationId: location.id })
			return LocationReadSchema.parse({ id: location.id, vendorId: location.vendorId, workspaceId: location.vendor.workspaceId })
		})
	}

	async exportBookingCalendar(sessionId: string | undefined, id: string) {
		return bookingCalendar(await this.bookings.read(sessionId, id))
	}

	readBookingAttendance(sessionId: string | undefined, id: string, staff = false) {
		return this.bookingAttendance.read(sessionId, id, staff)
	}
	readBookingAttendanceProof(sessionId: string | undefined, id: string) {
		return this.bookingAttendance.proof(sessionId, id)
	}
	joinBooking(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingAttendance.join(sessionId, key, id, input)
	}
	confirmBookingAttendance(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingAttendance.confirm(sessionId, key, id, input)
	}
	reportBookingNoShow(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingAttendance.noShow(sessionId, key, id, input)
	}
	contestBookingAttendance(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingAttendance.contest(sessionId, key, id, input)
	}
	activateBookingAttendance() {
		return this.bookingAttendance.activate()
	}
	finalizeBookingNoShows() {
		return this.bookingAttendance.finalizeNoShows()
	}

	readBookingMeeting(sessionId: string | undefined, id: string, vendor = false) {
		return this.bookingMeetings.read(sessionId, id, vendor)
	}
	configureLocalMeetConnection(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingMeetings.connection(sessionId, key, id, input)
	}
	replaceBookingMeeting(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingMeetings.replacement(sessionId, key, id, input)
	}
	reconcileBookingMeetings() {
		return this.bookingMeetings.reconcile()
	}
	proposeBookingSubstitution(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingChanges.propose(sessionId, key, id, input)
	}
	decideBookingSubstitution(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookingChanges.decide(sessionId, key, id, input)
	}
	readBookingSubstitution(sessionId: string | undefined, id: string) {
		return this.bookingChanges.readProposal(sessionId, id)
	}
	joinBookingWaitlist(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.bookingChanges.waitlist(sessionId, key, input)
	}
	readBookingWaitlist(sessionId: string | undefined, id: string, key?: string) {
		return this.bookingChanges.readWaitlist(sessionId, id, key)
	}
	removeBookingWaitlist(sessionId: string | undefined, id: string, key: string | undefined) {
		return this.bookingChanges.removeWaitlist(sessionId, id, key)
	}
	expireBookingSubstitutions() {
		return this.bookingChanges.expireSubstitutions()
	}
	notifyBookingWaitlists() {
		return this.bookingChanges.notifyWaitlists()
	}
	amendBooking(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookings.amend(sessionId, key, id, input)
	}
	cancelBooking(sessionId: string | undefined, key: string | undefined, id: string, input: unknown, provider = false) {
		return this.bookings.cancel(sessionId, key, id, input, provider)
	}
	startBookingPayment(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.bookings.start(sessionId, key, input)
	}
	recordLocalBookingPaymentResult(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.bookings.receipt(sessionId, key, id, input)
	}
	readBookingPayment(sessionId: string | undefined, id: string) {
		return this.bookings.readPayment(sessionId, id)
	}
	readBooking(sessionId: string | undefined, id: string) {
		return this.bookings.read(sessionId, id)
	}
	reconcileBookingPayments() {
		return this.bookings.reconcilePayments()
	}
	reconcileBookingRefunds() {
		return this.bookings.reconcileRefunds()
	}
	createBookingHold(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.bookingHolds.create(sessionId, key, input)
	}
	readBookingHold(sessionId: string | undefined, holdId: string) {
		return this.bookingHolds.read(sessionId, holdId)
	}
	releaseBookingHold(sessionId: string | undefined, key: string | undefined, holdId: string) {
		return this.bookingHolds.release(sessionId, key, holdId)
	}
	expireBookingHolds() {
		return this.bookingHolds.expire()
	}

	readLocationSchedule(sessionId: string | undefined, locationId: string) {
		return this.scheduling.locationCalendar(sessionId, locationId)
	}
	async configureLocationSchedule(sessionId: string | undefined, key: string | undefined, locationId: string, input: unknown) {
		return this.scheduling.locationCalendar(sessionId, locationId, key, LocationScheduleCommandSchema.parse(input))
	}
	readStaffSchedule(sessionId: string | undefined, staffId: string) {
		return this.scheduling.staffSchedule(sessionId, staffId)
	}
	async configureStaffSchedule(sessionId: string | undefined, key: string | undefined, staffId: string, input: unknown) {
		return this.scheduling.staffSchedule(sessionId, staffId, key, StaffScheduleCommandSchema.parse(input))
	}
	readServiceSchedulingRules(sessionId: string | undefined, listingId: string) {
		return this.scheduling.serviceRules(sessionId, listingId)
	}
	async configureServiceSchedulingRules(sessionId: string | undefined, key: string | undefined, listingId: string, input: unknown) {
		return this.scheduling.serviceRules(sessionId, listingId, key, ServiceSchedulingRulesCommandSchema.parse(input))
	}
	readPublicServiceSlots(listingId: string, input: unknown) {
		return this.scheduling.slots(listingId, input)
	}

	readServiceConfiguration(sessionId: string | undefined, listingId: string) {
		return this.services.read(sessionId, listingId)
	}
	configureService(sessionId: string | undefined, key: string | undefined, listingId: string, input: unknown) {
		return this.services.configure(sessionId, key, listingId, input)
	}
	readStaffProfiles(sessionId: string | undefined) {
		return this.services.profiles(sessionId)
	}
	readStaffProfile(sessionId: string | undefined, staffId: string) {
		return this.services.readProfile(sessionId, staffId)
	}
	createStaffProfile(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.services.createProfile(sessionId, key, input)
	}
	updateStaffProfile(sessionId: string | undefined, key: string | undefined, staffId: string, input: unknown) {
		return this.services.updateProfile(sessionId, key, staffId, input)
	}
	setStaffPublicConsent(sessionId: string | undefined, key: string | undefined, staffId: string, input: unknown) {
		return this.services.updateProfile(sessionId, key, staffId, input, true)
	}
	readPublicServiceDefinition(listingId: string) {
		return this.services.publicDefinition(listingId)
	}

	readGoodsLocationConfiguration(sessionId: string | undefined, locationId: string) {
		return this.goods.readConfiguration(sessionId, locationId)
	}
	configureGoodsLocation(sessionId: string | undefined, key: string | undefined, locationId: string, input: unknown) {
		return this.goods.configure(sessionId, key, locationId, input)
	}
	publishVendorCoupon(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.checkoutFinance.publishCoupon(sessionId, key, input)
	}
	publishPlatformCampaign(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.checkoutFinance.publishCampaign(sessionId, key, input)
	}
	publishCommissionRate(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.checkoutFinance.publishRate(sessionId, key, input)
	}
	readPromotionDefinition(sessionId: string | undefined, id: string, kind: 'vendor_coupon' | 'platform_campaign') {
		return this.checkoutFinance.readPromotion(sessionId, id, kind)
	}
	readCommissionRate(sessionId: string | undefined, id: string) {
		return this.checkoutFinance.readRate(sessionId, id)
	}
	resolveVendorCoupon(sessionId: string | undefined, input: unknown) {
		return this.checkoutFinance.resolveCoupon(sessionId, input)
	}
	readPurchaseAftercare(sessionId: string | undefined, id: string) {
		return this.mixedPurchases.aftercare(sessionId, id)
	}
	readMixedPurchase(sessionId: string | undefined, id: string) {
		return this.mixedPurchases.read(sessionId, id)
	}
	attachMixedInvoice(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.mixedPurchases.invoice(sessionId, key, id, input)
	}
	reconcileMixedComponentRefunds() {
		return this.mixedRefunds.reconcile()
	}
	readCurrentMixedPayment(sessionId: string | undefined) {
		return this.mixedPayments.current(sessionId)
	}
	startMixedPayment(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.mixedPayments.start(sessionId, key, input)
	}
	readMixedPayment(sessionId: string | undefined, id: string) {
		return this.mixedPayments.read(sessionId, id)
	}
	simulateMixedPayment(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.mixedPayments.simulate(sessionId, key, id, input)
	}
	receiveMixedPaymentWebhook(raw: Buffer | undefined, signature: string | undefined) {
		return this.mixedPayments.receive(raw, signature)
	}
	reconcileMixedPayments() {
		return this.mixedPayments.reconcile()
	}
	reconcileMixedRefunds() {
		return this.mixedPayments.refunds()
	}
	readCurrentMixedHold(sessionId: string | undefined) {
		return this.mixedHolds.current(sessionId)
	}
	createMixedHold(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.mixedHolds.create(sessionId, key, input)
	}
	readMixedHold(sessionId: string | undefined, id: string) {
		return this.mixedHolds.read(sessionId, id)
	}
	releaseMixedHold(sessionId: string | undefined, key: string | undefined, id: string) {
		return this.mixedHolds.release(sessionId, key, id)
	}
	expireMixedHolds() {
		return this.mixedHolds.expire()
	}
	readMixedCart(sessionId: string | undefined) {
		return this.mixedCart.readCart(sessionId)
	}
	writeMixedCart(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.mixedCart.writeCart(sessionId, key, input)
	}
	previewMixedCartMerge(sessionId: string | undefined, input: unknown) {
		return this.mixedCart.mergePreview(sessionId, input)
	}
	createMixedQuote(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.mixedCart.quote(sessionId, key, input)
	}
	readMixedQuote(sessionId: string | undefined, id: string) {
		return this.mixedCart.readQuote(sessionId, id)
	}
	createGoodsQuote(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.goods.quote(sessionId, key, input)
	}
	createGoodsHold(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.goods.hold(sessionId, key, input)
	}
	readGoodsHold(sessionId: string | undefined, holdId: string) {
		return this.goods.readHold(sessionId, holdId)
	}
	releaseGoodsHold(sessionId: string | undefined, key: string | undefined, holdId: string) {
		return this.goods.release(sessionId, key, holdId)
	}
	expireGoodsHolds() {
		return this.goods.expire()
	}

	startGoodsPayment(sessionId: string | undefined, key: string | undefined, input: unknown) {
		return this.goods.startPayment(sessionId, key, input)
	}
	recordLocalGoodsPaymentResult(sessionId: string | undefined, key: string | undefined, paymentId: string, input: unknown) {
		return this.goods.recordLocalPaymentResult(sessionId, key, paymentId, input)
	}
	readGoodsPayment(sessionId: string | undefined, paymentId: string) {
		return this.goods.readPayment(sessionId, paymentId)
	}
	reconcileGoodsPayments() {
		return this.goods.reconcilePayments()
	}
	reconcileGoodsRefunds() {
		return this.goods.reconcileRefunds()
	}
	readGoodsPurchase(sessionId: string | undefined, purchaseId: string) {
		return this.goods.readPurchase(sessionId, purchaseId)
	}
	readGoodsVendorOrder(sessionId: string | undefined, orderId: string) {
		return this.goods.readVendorOrder(sessionId, orderId)
	}

	cancelGoodsOrder(sessionId: string | undefined, key: string | undefined, orderId: string, input: unknown, actor: 'vendor' | 'platform' = 'vendor') {
		return this.goods.cancelGoodsOrder(sessionId, key, orderId, input, actor)
	}
	readGoodsCancellation(sessionId: string | undefined, cancellationId: string) {
		return this.goods.readGoodsCancellation(sessionId, cancellationId)
	}

	readPlatformGoodsOrder(sessionId: string | undefined, orderId: string) {
		return this.goods.readPlatformGoodsOrder(sessionId, orderId)
	}

	readGoodsFulfillment(sessionId: string | undefined, orderId: string, customer = false) {
		return this.goods.readGoodsFulfillment(sessionId, orderId, customer)
	}
	prepareGoodsFulfillment(sessionId: string | undefined, key: string | undefined, id: string) {
		return this.goods.prepareGoodsFulfillment(sessionId, key, id)
	}
	readyGoodsPickup(sessionId: string | undefined, key: string | undefined, id: string) {
		return this.goods.readyGoodsPickup(sessionId, key, id)
	}
	acknowledgeGoodsPickup(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.acknowledgeGoodsPickup(sessionId, key, id, input)
	}
	collectGoodsPickup(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.collectGoodsPickup(sessionId, key, id, input)
	}
	inspectGoodsPickup(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.inspectGoodsPickup(sessionId, key, id, input)
	}
	expireGoodsPickups() {
		return this.goods.expireGoodsPickups()
	}

	deliveryMilestone(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.deliveryMilestone(sessionId, key, id, input)
	}
	readDelivery(sessionId: string | undefined, id: string, customer = false) {
		return this.goods.readDelivery(sessionId, id, customer)
	}

	submitGoodsReturn(sessionId: string | undefined, key: string | undefined, orderId: string, input: unknown) {
		return this.goods.submitGoodsReturn(sessionId, key, orderId, input)
	}
	actOnGoodsReturn(sessionId: string | undefined, key: string | undefined, id: string, input: unknown, actor: 'customer' | 'vendor') {
		return this.goods.actOnGoodsReturn(sessionId, key, id, input, actor)
	}
	readGoodsReturn(sessionId: string | undefined, id: string, actor: 'customer' | 'vendor') {
		return this.goods.readGoodsReturn(sessionId, id, actor)
	}
	acknowledgeDelivery(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.acknowledgeDelivery(sessionId, key, id, input)
	}
	inspectDelivery(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.inspectDelivery(sessionId, key, id, input)
	}

	deliveryHandoff(sessionId: string | undefined, key: string | undefined, id: string, input: unknown) {
		return this.goods.deliveryHandoff(sessionId, key, id, input)
	}

	expireGoodsDeliveries() {
		return this.goods.expireGoodsDeliveries()
	}

	async readInventoryAvailability(sessionId: string | undefined, listingId: string, queryInput: unknown) {
		this.requireResourceId(listingId)
		const query = InventoryAvailabilityQuerySchema.parse(queryInput)
		this.requireResourceId(query.locationId)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const item = await this.requireInventoryItem(tx, context, query.locationId, listingId, query.sku)
			if (!context.memberships.some((membership) => membership.active && ['vendor_owner', 'vendor_staff'].includes(membership.role)))
				throw new AccessDeniedError()
			const balance = await tx.inventoryMovement.aggregate({
				where: { locationId: item.location.id, listingId: item.listing.id, sku: item.variant?.sku ?? null },
				_sum: { onHandDelta: true, reservedDelta: true },
			})
			const onHand = balance._sum.onHandDelta ?? 0
			const reserved = balance._sum.reservedDelta ?? 0
			return InventoryAvailabilitySchema.parse({
				locationId: item.location.id,
				listingId: item.listing.id,
				sku: item.variant?.sku ?? null,
				onHand,
				reserved,
				available: onHand - reserved,
			})
		})
	}

	async createInventoryTransfer(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = InventoryTransferCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			// derive locks the workspace and live authority, serializing against stock writes and revisions.
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const source = await this.requireInventoryItem(tx, context, command.sourceLocationId, command.listingId, command.sku)
			const destination = await this.requireInventoryItem(tx, context, command.destinationLocationId, command.listingId, command.sku)
			if (source.location.vendorId !== vendor.id || destination.location.vendorId !== vendor.id) throw new AccessDeniedError()
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/inventory/transfers', command, async () => {
				const sku = source.variant?.sku ?? null
				const readBalance = async (locationId: string) => {
					const balance = await tx.inventoryMovement.aggregate({
						where: { locationId, listingId: command.listingId, sku },
						_sum: { onHandDelta: true, reservedDelta: true },
					})
					const onHand = balance._sum.onHandDelta ?? 0
					const reserved = balance._sum.reservedDelta ?? 0
					return { locationId, listingId: command.listingId, sku, onHand, reserved, available: onHand - reserved }
				}
				const sourceBalance = await readBalance(source.location.id)
				const destinationBalance = await readBalance(destination.location.id)
				if (sourceBalance.available < command.quantity) throw new AccessDeniedError('The transfer exceeds available stock at the source Location.')
				const transferId = randomUUID()
				const shared = {
					listingId: command.listingId,
					sku,
					reason: 'transferred',
					transferId,
					reservedDelta: 0,
					note: command.note,
					actorKind: context.actor.kind,
					actorId: this.actorId(context),
				}
				const debit = await tx.inventoryMovement.create({ data: { ...shared, locationId: source.location.id, onHandDelta: -command.quantity } })
				const credit = await tx.inventoryMovement.create({ data: { ...shared, locationId: destination.location.id, onHandDelta: command.quantity } })
				const payload = {
					transferId,
					sourceMovementId: debit.id,
					destinationMovementId: credit.id,
					sourceLocationId: source.location.id,
					destinationLocationId: destination.location.id,
					listingId: command.listingId,
					sku,
					quantity: command.quantity,
					note: command.note,
				}
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'inventory.stock-transferred',
						correlationId: transferId,
						metadata: json(payload),
					},
				})
				const version = await tx.inventoryMovement.count({ where: { listingId: command.listingId } })
				await this.enqueue(tx, this.catalogEvent(context, 'StockMoved', command.listingId, version, key, { ...payload, reason: 'transferred' }))
				return InventoryTransferResultSchema.parse({
					transferId,
					sourceMovementId: debit.id,
					destinationMovementId: credit.id,
					quantity: command.quantity,
					source: { ...sourceBalance, onHand: sourceBalance.onHand - command.quantity, available: sourceBalance.available - command.quantity },
					destination: {
						...destinationBalance,
						onHand: destinationBalance.onHand + command.quantity,
						available: destinationBalance.available + command.quantity,
					},
					replayed: false,
				})
			})
			return InventoryTransferResultSchema.parse({ ...result.outcome, replayed: result.replayed })
		})
	}

	async createInventoryMovement(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = InventoryMovementCommandSchema.parse(input)
		this.requireResourceId(command.locationId)
		this.requireResourceId(command.listingId)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const item = await this.requireInventoryItem(tx, context, command.locationId, command.listingId, command.sku)
			if (item.location.vendorId !== vendor.id) throw new AccessDeniedError()
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/inventory/movements', command, async () => {
				const balance = await tx.inventoryMovement.aggregate({
					where: {
						locationId: item.location.id,
						listingId: item.listing.id,
						sku: item.variant?.sku ?? null,
					},
					_sum: { onHandDelta: true, reservedDelta: true },
				})
				const onHand = (balance._sum.onHandDelta ?? 0) + command.quantityDelta
				const reserved = balance._sum.reservedDelta ?? 0
				if (onHand < 0 || onHand - reserved < 0) throw new AccessDeniedError('The movement would make available stock negative.')
				const actor = this.actorId(context)
				const movement = await tx.inventoryMovement.create({
					data: {
						locationId: item.location.id,
						listingId: item.listing.id,
						sku: item.variant?.sku ?? null,
						reason: command.reason,
						onHandDelta: command.quantityDelta,
						reservedDelta: 0,
						note: command.note ?? null,
						actorKind: context.actor.kind,
						actorId: actor,
					},
					select: { id: true },
				})
				const aggregateVersion = await tx.inventoryMovement.count({ where: { listingId: item.listing.id } })
				const outcome = InventoryMovementResultSchema.parse({
					movementId: movement.id,
					locationId: item.location.id,
					listingId: item.listing.id,
					sku: item.variant?.sku ?? null,
					reason: command.reason,
					quantityDelta: command.quantityDelta,
					onHand,
					reserved,
					available: onHand - reserved,
					replayed: false,
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: actor,
						action: 'inventory.stock-moved',
						correlationId: randomUUID(),
						metadata: json({
							movementId: movement.id,
							locationId: item.location.id,
							listingId: item.listing.id,
							sku: item.variant?.sku ?? null,
							reason: command.reason,
							quantityDelta: command.quantityDelta,
						}),
					},
				})
				await this.enqueue(
					tx,
					this.catalogEvent(context, 'StockMoved', item.listing.id, aggregateVersion, key, {
						movementId: movement.id,
						locationId: item.location.id,
						listingId: item.listing.id,
						sku: item.variant?.sku ?? null,
						reason: command.reason,
						quantityDelta: command.quantityDelta,
					}),
				)
				return outcome
			})
			return InventoryMovementResultSchema.parse({ ...result.outcome, replayed: result.replayed })
		})
	}

	async browsePublicVendors(queryInput: unknown) {
		const query = PublicVendorBrowseQuerySchema.parse(queryInput)
		const vendors = await this.db.vendor.findMany({
			where: {
				publicSlug: { not: null },
				displayName: { not: null },
				publishedAt: { not: null },
				applicationState: 'approved',
				workspace: { kind: this.publicWorkspaceKind },
			},
			orderBy: { id: 'asc' },
			take: query.limit + 1,
			...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
		})
		const items = vendors
			.slice(0, query.limit)
			.flatMap((vendor) => (vendor.publicSlug && vendor.displayName ? [{ id: vendor.id, slug: vendor.publicSlug, displayName: vendor.displayName }] : []))
		return PublicVendorPageSchema.parse({ items, nextCursor: vendors.length > query.limit ? (items.at(-1)?.id ?? null) : null })
	}

	async readPublicStorefront(slug: string) {
		const vendor = await this.db.vendor.findFirst({
			where: { publicSlug: slug, publishedAt: { not: null }, applicationState: 'approved', workspace: { kind: this.publicWorkspaceKind } },
			include: {
				locations: true,
				listings: {
					where: { state: 'published' },
					orderBy: { publishedAt: 'desc' },
					include: {
						variants: true,
						media: {
							where: { kind: { in: ['listing_image', 'short_video'] }, state: 'ready', scanVerdict: 'clean' },
							orderBy: { moderatedAt: 'desc' },
						},
					},
				},
			},
		})
		if (!vendor || !vendor.publicSlug || !vendor.displayName || !vendor.description) throw new AccessDeniedError()
		const approvedImages = vendor.listings.flatMap((listing) =>
			listing.media.flatMap((media) =>
				media.kind === 'listing_image' && media.description && media.outputWidth && media.outputHeight
					? [{ id: media.id, alt: media.description, width: media.outputWidth, height: media.outputHeight }]
					: [],
			),
		)
		const logoImage = vendor.logoMediaId ? approvedImages.find((image) => image.id === vendor.logoMediaId) : undefined
		const coverImage = vendor.coverMediaId ? approvedImages.find((image) => image.id === vendor.coverMediaId) : undefined
		return PublicStorefrontSchema.parse({
			id: vendor.id,
			slug: vendor.publicSlug,
			displayName: vendor.displayName,
			description: vendor.description,
			...(logoImage ? { logoImage } : {}),
			...(coverImage ? { coverImage } : {}),
			locations: vendor.locations.flatMap((location) =>
				location.label && location.city ? [{ id: location.id, label: location.label, city: location.city }] : [],
			),
			listings: vendor.listings.map((listing) => this.listingResult(listing)),
		})
	}

	async readPublicProductAvailability(listingId: string, queryInput: unknown) {
		this.requireResourceId(listingId)
		const query = PublicProductAvailabilityQuerySchema.parse(queryInput)
		return this.db.$transaction(
			async (tx) => {
				// Publication and stock must come from the same database snapshot.
				const listing = await tx.listing.findFirst({
					where: {
						id: listingId,
						kind: 'product',
						state: 'published',
						vendor: {
							applicationState: 'approved',
							publishedAt: { not: null },
							workspace: { kind: this.publicWorkspaceKind },
							locations: { some: { id: query.locationId, label: { not: '' }, city: { not: '' } } },
						},
					},
					include: { variants: { select: { sku: true } }, vendor: { select: { publicSlug: true, displayName: true } } },
				})
				if (!listing || !listing.vendor.publicSlug || !listing.vendor.displayName) throw new AccessDeniedError()
				const sku = query.sku ?? null
				if (listing.variants.length ? !listing.variants.some((variant) => variant.sku === sku) : sku !== null) throw new AccessDeniedError()
				const balance = await tx.inventoryMovement.aggregate({
					where: { listingId, locationId: query.locationId, sku },
					_sum: { onHandDelta: true, reservedDelta: true },
				})
				const available = (balance._sum.onHandDelta ?? 0) - (balance._sum.reservedDelta ?? 0)
				return PublicProductAvailabilitySchema.parse({
					listingId,
					locationId: query.locationId,
					sku,
					available,
					requestedQuantity: query.quantity,
					canFulfill: available >= query.quantity,
					checkedAt: new Date().toISOString(),
				})
			},
			{ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
		)
	}

	async readPublicListing(listingId: string) {
		this.requireResourceId(listingId)
		const listing = await this.db.listing.findFirst({
			where: {
				id: listingId,
				state: 'published',
				vendor: { applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: this.publicWorkspaceKind } },
			},
			include: {
				variants: true,
				media: { where: { kind: { in: ['listing_image', 'short_video'] }, state: 'ready', scanVerdict: 'clean' }, orderBy: { moderatedAt: 'desc' } },
				vendor: { include: { locations: true } },
			},
		})
		if (!listing || !listing.vendor.publicSlug || !listing.vendor.displayName) throw new AccessDeniedError()
		return PublicListingDetailSchema.parse({
			...this.publicListingResult(listing),
			locations: listing.vendor.locations.flatMap((location) =>
				location.label && location.city
					? [{ id: location.id, label: location.label, city: location.city, goodsConfiguration: location.goodsConfiguration }]
					: [],
			),
		})
	}

	async readVendorCatalog(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (
				!context.activeVendorId ||
				!context.memberships.some(
					(membership) => membership.active && membership.vendorId === context.activeVendorId && membership.role === 'vendor_owner',
				)
			)
				throw new AccessDeniedError()
			const vendor = await tx.vendor.findFirst({
				where: { id: context.activeVendorId, workspaceId: context.workspaceId },
				include: {
					locations: { orderBy: { id: 'asc' } },
					listings: {
						orderBy: { id: 'asc' },
						include: {
							variants: true,
							media: {
								where: { kind: { in: ['listing_image', 'short_video'] }, state: 'ready', scanVerdict: 'clean' },
								orderBy: { moderatedAt: 'desc' },
							},
						},
					},
				},
			})
			if (!vendor) throw new AccessDeniedError()
			const listings = vendor.listings.map((listing) => this.listingResult(listing))
			const images = listings.flatMap((listing) => listing.images)
			const logoImage = vendor.logoMediaId ? (images.find((image) => image.id === vendor.logoMediaId) ?? null) : null
			const coverImage = vendor.coverMediaId ? (images.find((image) => image.id === vendor.coverMediaId) ?? null) : null
			return VendorCatalogSchema.parse({
				id: vendor.id,
				applicationState: vendor.applicationState,
				slug: vendor.publicSlug,
				displayName: vendor.displayName,
				description: vendor.description,
				logoImage,
				coverImage,
				locations: vendor.locations.map((location) => ({
					id: location.id,
					label: location.label,
					city: location.city,
					address: location.address,
				})),
				listings,
			})
		})
	}

	async readPlatformReviewQueue(sessionId: string | undefined, queryInput: unknown) {
		const query = PlatformReviewQueueQuerySchema.parse(queryInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			if (query.applicationCursor) {
				const cursor = await tx.vendor.findFirst({
					where: { id: query.applicationCursor, workspaceId: context.workspaceId, applicationState: 'pending' },
					select: { id: true },
				})
				if (!cursor) throw new AccessDeniedError()
			}
			if (query.listingCursor) {
				const cursor = await tx.listing.findFirst({
					where: { id: query.listingCursor, state: 'pending_review', vendor: { workspaceId: context.workspaceId, applicationState: 'approved' } },
					select: { id: true },
				})
				if (!cursor) throw new AccessDeniedError()
			}
			const [applications, listings] = await Promise.all([
				tx.vendor.findMany({
					where: { workspaceId: context.workspaceId, applicationState: 'pending' },
					orderBy: { id: 'asc' },
					take: query.limit + 1,
					...(query.applicationCursor ? { cursor: { id: query.applicationCursor }, skip: 1 } : {}),
					include: { locations: { orderBy: { id: 'asc' } } },
				}),
				tx.listing.findMany({
					where: { state: 'pending_review', vendor: { workspaceId: context.workspaceId, applicationState: 'approved' } },
					orderBy: { id: 'asc' },
					take: query.limit + 1,
					...(query.listingCursor ? { cursor: { id: query.listingCursor }, skip: 1 } : {}),
					include: { vendor: true, variants: true },
				}),
			])
			const applicationPage = applications.slice(0, query.limit)
			const listingPage = listings.slice(0, query.limit)
			return PlatformReviewQueueSchema.parse({
				applications: applicationPage.map((vendor) => ({
					id: vendor.id,
					slug: vendor.publicSlug,
					displayName: vendor.displayName,
					description: vendor.description,
					locations: vendor.locations.map((location) => ({ label: location.label, city: location.city, address: location.address })),
				})),
				listings: listingPage.map((listing) => ({
					vendorId: listing.vendorId,
					vendorName: listing.vendor.displayName,
					listing: this.listingResult(listing),
				})),
				applicationsNextCursor: applications.length > query.limit ? (applicationPage.at(-1)?.id ?? null) : null,
				listingsNextCursor: listings.length > query.limit ? (listingPage.at(-1)?.id ?? null) : null,
			})
		})
	}

	async readPlatformCatalogHealth(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			const workspaceId = context.workspaceId
			const [listings, reviewEvents, pendingVendors, pendingListings, importJobs, importPreviews, mediaPending, mediaDeadLetters] = await Promise.all([
				tx.listing.findMany({
					where: { state: 'published', vendor: { workspaceId, applicationState: 'approved', publishedAt: { not: null } } },
					select: { version: true, updatedAt: true, searchDocument: { select: { version: true, projectedAt: true } } },
				}),
				tx.outboxEvent.count({
					where: { workspaceId, type: { in: ['VendorApplicationReviewed', 'ListingPublished', 'ListingUnpublished', 'MediaReviewed'] } },
				}),
				tx.vendor.findMany({ where: { workspaceId, applicationState: 'pending' }, select: { createdAt: true } }),
				tx.listing.findMany({ where: { state: 'pending_review', vendor: { workspaceId, applicationState: 'approved' } }, select: { updatedAt: true } }),
				tx.catalogImportJob.count({ where: { vendor: { workspaceId } } }),
				tx.catalogImportJob.findMany({ where: { vendor: { workspaceId }, state: 'dry_run' }, select: { createdAt: true } }),
				tx.mediaAsset.count({ where: { state: { in: ['pending_upload', 'quarantined', 'needs_moderation'] }, listing: { vendor: { workspaceId } } } }),
				tx.outboxEvent.count({ where: { workspaceId, type: 'MediaQuarantined', state: 'dead_letter' } }),
			])
			const now = new Date()
			const ageSeconds = (date: Date) => Math.max(0, (now.getTime() - date.getTime()) / 1000)
			const projected = listings.filter(
				(listing) => listing.searchDocument?.version === listing.version && listing.searchDocument.projectedAt >= listing.updatedAt,
			)
			const lagging = listings.filter(
				(listing) =>
					listing.searchDocument?.version !== listing.version || !listing.searchDocument || listing.searchDocument.projectedAt < listing.updatedAt,
			)
			return CatalogHealthSchema.parse({
				publishedListings: listings.length,
				projectedListings: projected.length,
				laggingListings: lagging.length,
				oldestLagSeconds: Math.max(0, ...lagging.map((listing) => ageSeconds(listing.updatedAt))),
				reviewEvents,
				pendingReviews: pendingVendors.length + pendingListings.length,
				oldestReviewLagSeconds: Math.max(
					0,
					...pendingVendors.map((item) => ageSeconds(item.createdAt)),
					...pendingListings.map((item) => ageSeconds(item.updatedAt)),
				),
				importJobs,
				importDryRuns: importPreviews.length,
				oldestImportDryRunSeconds: Math.max(0, ...importPreviews.map((item) => ageSeconds(item.createdAt))),
				mediaPending,
				mediaDeadLetters,
				checkedAt: now.toISOString(),
			})
		})
	}

	async createVendorApplication(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const application = VendorApplicationCommandSchema.parse(input)
		const publicResult = (outcome: { vendorId: string; locationId: string; sessionId?: string; state: 'pending'; replayed: boolean }) =>
			VendorApplicationResultSchema.parse(
				this.publicWorkspaceKind === 'real'
					? { vendorId: outcome.vendorId, locationId: outcome.locationId, state: outcome.state, replayed: outcome.replayed }
					: outcome,
			)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError('Platform reviewers cannot create Vendor applications.')
			const userId = this.customerId(context)
			if (context.activeVendorId) {
				const originalScopeHash = stableHash({ actorId: userId, workspaceId: context.workspaceId, vendorId: null })
				const prior = await tx.idempotencyRecord.findUnique({
					where: { key_scopeHash_method: { key, scopeHash: originalScopeHash, method: 'POST /v1/vendor-applications' } },
				})
				if (!prior || prior.requestHash !== stableHash(application)) throw new AccessDeniedError()
				const outcome = VendorApplicationResultSchema.parse(prior.outcome)
				if (outcome.vendorId !== context.activeVendorId || outcome.sessionId !== context.session.id) throw new AccessDeniedError()
				return publicResult({ ...outcome, replayed: true })
			}
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/vendor-applications', application, async () => {
				const vendor = await tx.vendor.create({
					data: {
						workspaceId: context.workspaceId,
						publicSlug: application.slug,
						displayName: application.displayName,
						description: application.description,
					},
				})
				const location = await tx.location.create({
					data: {
						vendorId: vendor.id,
						...application.location,
						latitude: application.location.latitude ?? null,
						longitude: application.location.longitude ?? null,
					},
				})
				await tx.vendorMembership.create({ data: { userId, vendorId: vendor.id, role: 'vendor_owner', locationIds: [location.id] } })
				await tx.session.update({ where: { id: context.session.id }, data: { activeVendorId: vendor.id, activeRole: 'vendor_owner' } })
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: userId,
						action: 'vendor.application-created',
						correlationId: randomUUID(),
						metadata: json({ vendorId: vendor.id, locationId: location.id }),
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'VendorApplicationSubmitted', vendor.id, 1, key, { vendorId: vendor.id, state: 'pending' }))
				return VendorApplicationResultSchema.parse({
					vendorId: vendor.id,
					locationId: location.id,
					sessionId: context.session.id,
					state: 'pending',
					replayed: false,
				})
			})
			return publicResult({ ...result.outcome, replayed: result.replayed })
		})
	}

	async reviewVendorApplication(sessionId: string | undefined, keyInput: string | undefined, vendorId: string, input: unknown) {
		this.requireResourceId(vendorId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const review = VendorApplicationReviewSchema.parse(input)
		if (review.decision === 'restrict') throw new AccessDeniedError('Use scoped Trust enforcement with evidence and approval.')
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			if (context.actor.kind === 'user') assertRequiredMfa(context)
			const target = await tx.vendor.findFirst({ where: { id: vendorId, workspaceId: context.workspaceId } })
			if (!target) throw new AccessDeniedError()
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/vendor-applications/:vendorId/review', { vendorId, review }, async () => {
				const vendor = await tx.vendor.findUnique({ where: { id: vendorId } })
				if (!vendor || vendor.workspaceId !== context.workspaceId) throw new AccessDeniedError()
				if (vendor.applicationState !== 'pending') throw new AccessDeniedError('The Vendor application is no longer eligible for this decision.')
				const state = review.decision === 'approve' ? 'approved' : 'rejected'
				await tx.vendor.update({
					where: { id: vendorId },
					data: { applicationState: state, applicationReviewedAt: new Date(), publishedAt: state === 'approved' ? new Date() : null },
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'vendor.application-reviewed',
						correlationId: randomUUID(),
						metadata: json({ vendorId, state, note: review.note }),
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'VendorApplicationReviewed', vendorId, 1, key, { vendorId, state }))
				return { vendorId, state }
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async updateStorefront(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const storefront = StorefrontUpdateSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/vendor-storefront', storefront, async () => {
				const brandMediaIds = [storefront.logoMediaId, storefront.coverMediaId].filter((mediaId): mediaId is string => typeof mediaId === 'string')
				if (brandMediaIds.length) {
					const approvedImageMedia = await tx.mediaAsset.findMany({
						where: {
							id: { in: [...new Set(brandMediaIds)] },
							kind: 'listing_image',
							state: 'ready',
							scanVerdict: 'clean',
							listing: { vendorId: vendor.id },
						},
						select: { id: true },
					})
					if (approvedImageMedia.length !== new Set(brandMediaIds).size)
						throw new AccessDeniedError('Storefront imagery must be an approved image owned by this Vendor.')
				}
				const updated = await tx.vendor.update({
					where: { id: vendor.id },
					data: {
						...(storefront.slug === undefined ? {} : { publicSlug: storefront.slug }),
						...(storefront.displayName === undefined ? {} : { displayName: storefront.displayName }),
						...(storefront.description === undefined ? {} : { description: storefront.description }),
						...(storefront.logoMediaId === undefined ? {} : { logoMediaId: storefront.logoMediaId }),
						...(storefront.coverMediaId === undefined ? {} : { coverMediaId: storefront.coverMediaId }),
					},
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'vendor.storefront-updated',
						correlationId: randomUUID(),
						metadata: json({ vendorId: updated.id, fields: Object.keys(storefront) }),
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'StorefrontUpdated', updated.id, 1, key, { vendorId: updated.id }))
				return { vendorId: updated.id }
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async createListing(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const draft = ListingDraftSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/listings', draft, async () => {
				const { variants, ...listingDraft } = draft
				const listing = await tx.listing.create({
					data: {
						vendorId: vendor.id,
						...listingDraft,
						priceCents: listingDraft.priceCents ?? null,
						durationMinutes: listingDraft.durationMinutes ?? null,
					},
				})
				if (variants?.length) await tx.listingVariant.createMany({ data: variants.map((variant) => ({ listingId: listing.id, ...variant })) })
				await tx.listingRevision.create({
					data: { listingId: listing.id, version: listing.version, state: 'draft', risk: 'low', snapshot: json(draft) },
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'listing.created',
						correlationId: randomUUID(),
						metadata: json({ listingId: listing.id, version: 1 }),
					},
				})
				return this.listingResult({ ...listing, variants: variants ?? [] })
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async reviseListing(sessionId: string | undefined, keyInput: string | undefined, listingId: string, input: unknown) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const draft = ListingRevisionCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, listingId, vendor.id)
			await this.requireInventorySkuBalancePreserved(tx, listingId, draft.variants?.map(({ sku }) => sku) ?? [])
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/revise', { listingId, draft }, async () => {
				const listing = await tx.listing.findFirst({ where: { id: listingId, vendorId: vendor.id } })
				if (!listing || !['draft', 'rejected', 'unpublished'].includes(listing.state) || listing.version !== draft.expectedVersion)
					throw new AccessDeniedError('The listing revision is stale.')
				if (listing.serviceConfiguration && draft.kind !== 'service') throw new AccessDeniedError('A configured Service cannot become a Product.')
				const { variants, expectedVersion, ...listingDraft } = draft
				const updated = await tx.listing
					.update({
						where: { id: listing.id, version: expectedVersion },
						data: {
							...listingDraft,
							priceCents: listingDraft.priceCents ?? null,
							durationMinutes: listingDraft.durationMinutes ?? null,
							state: 'draft',
							publishedAt: null,
							unpublishedAt: null,
							version: { increment: 1 },
							variants: { deleteMany: {}, create: variants?.map((variant) => ({ ...variant })) ?? [] },
						},
						include: { variants: true },
					})
					.catch((error: unknown) => {
						if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025')
							throw new AccessDeniedError('The listing revision is stale.')
						throw error
					})
				await tx.searchDocument.deleteMany({ where: { listingId: updated.id } })
				await tx.listingRevision.create({
					data: {
						listingId: updated.id,
						version: updated.version,
						state: 'draft',
						risk: 'low',
						snapshot: json(draft),
						reviewNote: 'revised by vendor',
					},
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'listing.revised',
						correlationId: randomUUID(),
						metadata: json({ listingId: updated.id, version: updated.version }),
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'ListingRevised', updated.id, updated.version, key, { listingId: updated.id }))
				return this.listingResult(updated)
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async submitListingForReview(sessionId: string | undefined, keyInput: string | undefined, listingId: string) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, listingId, vendor.id)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/submit', { listingId }, async () => {
				const listing = await tx.listing.findFirst({ where: { id: listingId, vendorId: vendor.id } })
				if (!listing || !['draft', 'rejected', 'unpublished'].includes(listing.state)) throw new AccessDeniedError()
				const updated = await tx.listing.update({
					where: { id: listing.id },
					data: { state: 'pending_review', version: { increment: 1 } },
					include: { variants: true },
				})
				await tx.listingRevision.create({
					data: {
						listingId: updated.id,
						version: updated.version,
						state: updated.state,
						risk: 'review',
						snapshot: json(this.listingResult(updated)),
						reviewNote: 'awaiting platform review',
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'ListingSubmittedForReview', updated.id, updated.version, key, { listingId: updated.id }))
				return this.listingResult(updated)
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async reviewListing(sessionId: string | undefined, keyInput: string | undefined, listingId: string, input: unknown) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const review = ListingReviewCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			if (context.actor.kind === 'user') assertRequiredMfa(context)
			const target = await tx.listing.findFirst({
				where: { id: listingId, vendor: { workspaceId: context.workspaceId, applicationState: 'approved' } },
			})
			if (!target) throw new AccessDeniedError()
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/review', { listingId, review }, async () => {
				const listing = await tx.listing.findUnique({ where: { id: listingId } })
				if (!listing || listing.state !== 'pending_review' || listing.version !== review.expectedVersion)
					throw new AccessDeniedError('The listing review is stale.')
				const vendor = await tx.vendor.findUnique({ where: { id: listing.vendorId } })
				if (!vendor || vendor.workspaceId !== context.workspaceId || vendor.applicationState !== 'approved') throw new AccessDeniedError()
				const unsafeMedia = await tx.mediaAsset.count({ where: { listingId, state: { not: 'ready' } } })
				if (review.decision === 'approve' && unsafeMedia > 0) throw new AccessDeniedError('Media remains quarantined.')
				const state = review.decision === 'approve' ? 'published' : 'rejected'
				const updated = await tx.listing.update({
					where: { id: listingId },
					data: { state, publishedAt: state === 'published' ? new Date() : null, unpublishedAt: null },
					include: { variants: true },
				})
				await tx.listingRevision.update({
					where: { listingId_version: { listingId, version: updated.version } },
					data: { state, reviewedBy: this.actorId(context), reviewNote: review.note },
				})
				if (state === 'published')
					await tx.searchDocument.upsert({
						where: { listingId },
						create: {
							listingId,
							kind: updated.kind,
							title: updated.title,
							category: updated.category,
							priceCents: this.listingSearchPrice(updated),
							version: updated.version,
						},
						update: {
							kind: updated.kind,
							title: updated.title,
							category: updated.category,
							priceCents: this.listingSearchPrice(updated),
							version: updated.version,
							projectedAt: new Date(),
						},
					})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'listing.reviewed',
						correlationId: randomUUID(),
						metadata: json({ listingId, state, note: review.note }),
					},
				})
				await this.enqueue(
					tx,
					this.catalogEvent(context, state === 'published' ? 'ListingPublished' : 'ListingUnpublished', listingId, updated.version, key, {
						listingId,
						state,
					}),
				)
				return this.listingResult(updated)
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async unpublishListing(sessionId: string | undefined, keyInput: string | undefined, listingId: string) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, listingId, vendor.id)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/unpublish', { listingId }, async () => {
				const listing = await tx.listing.findFirst({ where: { id: listingId, vendorId: vendor.id, state: 'published' } })
				if (!listing) throw new AccessDeniedError()
				const updated = await tx.listing.update({
					where: { id: listingId },
					data: { state: 'unpublished', unpublishedAt: new Date(), version: { increment: 1 } },
					include: { variants: true },
				})
				await tx.searchDocument.deleteMany({ where: { listingId } })
				await tx.listingRevision.create({
					data: {
						listingId,
						version: updated.version,
						state: updated.state,
						risk: 'low',
						snapshot: json(this.listingResult(updated)),
						reviewNote: 'unpublished by vendor',
					},
				})
				await this.enqueue(tx, this.catalogEvent(context, 'ListingUnpublished', listingId, updated.version, key, { listingId }))
				return this.listingResult(updated)
			})
			return { ...result.outcome, replayed: result.replayed }
		})
	}

	async processShortVideo(sessionId: string | undefined, listingId: string, input: unknown) {
		this.requireResourceId(listingId)
		const command = MediaProcessingCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const listing = await tx.listing.findFirst({ where: { id: listingId, vendorId: vendor.id } })
			if (!listing) throw new AccessDeniedError()
			const accessibilityComplete = Boolean(command.captionText || (command.noSpeechDeclared && command.description))
			const media = await tx.mediaAsset.create({
				data: {
					listingId,
					kind: 'short_video',
					state: 'quarantined',
					captionText: command.captionText,
					noSpeechDeclared: command.noSpeechDeclared,
					description: command.description,
					quarantineReason: accessibilityComplete ? 'video upload and safe processing required' : 'caption or no-speech description required',
				},
			})
			await this.enqueue(tx, this.catalogEvent(context, 'MediaQuarantined', media.id, 1, null, { listingId, mediaId: media.id, state: media.state }))
			return MediaAssetSchema.parse({ id: media.id, state: media.state })
		})
	}

	async createVideoUploadIntent(sessionId: string | undefined, keyInput: string | undefined, listingId: string, input: unknown) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = MediaUploadIntentCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const result = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, listingId, vendor.id)
			return this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/video-upload-intents', { listingId, command }, async () => {
				const mediaId = randomUUID()
				const uploadKey = `quarantine/uploads/${context.workspaceId}/${mediaId}`
				const expiresAt = new Date(Date.now() + Phase01MediaLimits.uploadIntentSeconds * 1000)
				await tx.mediaAsset.create({
					data: {
						id: mediaId,
						listingId,
						uploaderId: this.actorId(context),
						kind: 'short_video',
						state: 'pending_upload',
						uploadKey,
						uploadSha256: command.sha256,
						uploadBytes: command.bytes,
						uploadExpiresAt: expiresAt,
						captionText: command.captionText,
						noSpeechDeclared: command.noSpeechDeclared,
						description: command.description,
						quarantineReason: 'upload pending',
					},
				})
				return { mediaId, uploadKey, expiresAt: expiresAt.toISOString() }
			})
		})
		const expiresIn = Math.floor((Date.parse(result.outcome.expiresAt) - Date.now()) / 1000)
		if (expiresIn < 1) throw new AccessDeniedError('The upload intent expired; request a new intent.')
		const current = await this.db.mediaAsset.findUnique({ where: { id: result.outcome.mediaId }, select: { state: true, uploadExpiresAt: true } })
		if (current?.state !== 'pending_upload' || !current.uploadExpiresAt || current.uploadExpiresAt <= new Date())
			throw new AccessDeniedError('The upload intent is no longer pending.')
		const grant = await store.createUploadGrant(result.outcome.uploadKey, command.bytes, expiresIn, 'video/mp4')
		return MediaUploadIntentSchema.parse({
			...grant,
			mediaId: result.outcome.mediaId,
			state: 'pending_upload',
			expiresAt: result.outcome.expiresAt,
			replayed: result.replayed,
		})
	}

	async completeVideoUpload(sessionId: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const command = MediaUploadCompleteCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const media = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const record = await tx.mediaAsset.findFirst({ where: { id: mediaId, listing: { vendorId: vendor.id } } })
			if (!record || record.uploadSha256 !== command.sha256) throw new AccessDeniedError()
			if (record.state === 'quarantined' && record.sealedKey) return record
			if (
				record.state !== 'pending_upload' ||
				!record.uploadKey ||
				!record.uploadBytes ||
				!record.uploadExpiresAt ||
				record.uploadExpiresAt <= new Date()
			)
				throw new AccessDeniedError('The upload intent expired or was already rejected.')
			return record
		})
		if (media.state === 'quarantined' && media.sealedKey) return MediaAssetSchema.parse({ id: media.id, state: media.state })
		if (!media.uploadKey || !media.uploadBytes || !media.uploadSha256) throw new AccessDeniedError()
		const sealedKey = `quarantine/sealed/${media.listingId}/${media.id}`
		await store.sealUpload(media.uploadKey, sealedKey, media.uploadBytes, media.uploadSha256, 'video/mp4')
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, media.listingId, vendor.id)
			const updated = await tx.mediaAsset.updateMany({
				where: { id: media.id, state: 'pending_upload', uploadSha256: command.sha256 },
				data: { state: 'quarantined', sealedKey, uploadedAt: new Date(), quarantineReason: 'safe processing required' },
			})
			if (updated.count === 0) {
				const existing = await tx.mediaAsset.findUniqueOrThrow({ where: { id: media.id } })
				if (existing.state !== 'quarantined' || existing.sealedKey !== sealedKey) throw new AccessDeniedError()
				return MediaAssetSchema.parse({ id: existing.id, state: existing.state })
			}
			await this.enqueue(
				tx,
				this.catalogEvent(context, 'MediaQuarantined', media.id, 1, null, { listingId: media.listingId, mediaId: media.id, state: 'quarantined' }),
			)
			return MediaAssetSchema.parse({ id: media.id, state: 'quarantined' })
		})
	}

	async createImageUploadIntent(sessionId: string | undefined, keyInput: string | undefined, listingId: string, input: unknown) {
		this.requireResourceId(listingId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = ImageUploadIntentCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const result = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, listingId, vendor.id)
			return this.replayOrCreate(tx, context, key, 'POST /v1/listings/:listingId/image-upload-intents', { listingId, command }, async () => {
				const mediaId = randomUUID()
				const uploadKey = `quarantine/uploads/${context.workspaceId}/${mediaId}`
				const expiresAt = new Date(Date.now() + Phase01ImageLimits.uploadIntentSeconds * 1000)
				await tx.mediaAsset.create({
					data: {
						id: mediaId,
						listingId,
						uploaderId: this.actorId(context),
						kind: 'listing_image',
						state: 'pending_upload',
						contentType: command.contentType,
						uploadKey,
						uploadSha256: command.sha256,
						uploadBytes: command.bytes,
						uploadExpiresAt: expiresAt,
						description: command.alt,
						quarantineReason: 'image upload pending',
					},
				})
				return { mediaId, uploadKey, expiresAt: expiresAt.toISOString() }
			})
		})
		const expiresIn = Math.floor((Date.parse(result.outcome.expiresAt) - Date.now()) / 1000)
		if (expiresIn < 1) throw new AccessDeniedError('The upload intent expired; request a new intent.')
		const current = await this.db.mediaAsset.findUnique({ where: { id: result.outcome.mediaId }, select: { state: true, uploadExpiresAt: true } })
		if (current?.state !== 'pending_upload' || !current.uploadExpiresAt || current.uploadExpiresAt <= new Date())
			throw new AccessDeniedError('The upload intent is no longer pending.')
		const grant = await store.createUploadGrant(result.outcome.uploadKey, command.bytes, expiresIn, command.contentType)
		return ImageUploadIntentSchema.parse({
			...grant,
			mediaId: result.outcome.mediaId,
			state: 'pending_upload',
			expiresAt: result.outcome.expiresAt,
			replayed: result.replayed,
		})
	}

	async completeImageUpload(sessionId: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const command = MediaUploadCompleteCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const media = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const record = await tx.mediaAsset.findFirst({ where: { id: mediaId, kind: 'listing_image', listing: { vendorId: vendor.id } } })
			if (!record || record.uploadSha256 !== command.sha256 || !record.contentType) throw new AccessDeniedError()
			if (record.kind === 'review_image' && (context.activeVendorId || !record.uploadKey?.startsWith(`quarantine/uploads/${context.workspaceId}/`)))
				throw new AccessDeniedError()
			if (record.state === 'quarantined' && record.sealedKey) return record
			if (
				record.state !== 'pending_upload' ||
				!record.uploadKey ||
				!record.uploadBytes ||
				!record.uploadExpiresAt ||
				record.uploadExpiresAt <= new Date()
			)
				throw new AccessDeniedError('The upload intent expired or was already rejected.')
			return record
		})
		if (media.state === 'quarantined' && media.sealedKey) return MediaAssetSchema.parse({ id: media.id, state: media.state })
		if (!media.uploadKey || !media.uploadBytes || !media.uploadSha256 || !media.contentType) throw new AccessDeniedError()
		const sealedKey = `quarantine/sealed/${media.listingId}/${media.id}`
		await store.sealUpload(media.uploadKey, sealedKey, media.uploadBytes, media.uploadSha256, media.contentType)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			await this.requireOwnedListing(tx, media.listingId, vendor.id)
			const updated = await tx.mediaAsset.updateMany({
				where: { id: media.id, kind: 'listing_image', state: 'pending_upload', uploadSha256: command.sha256 },
				data: { state: 'quarantined', sealedKey, uploadedAt: new Date(), quarantineReason: 'safe image processing required' },
			})
			if (updated.count === 0) {
				const existing = await tx.mediaAsset.findUniqueOrThrow({ where: { id: media.id } })
				if (existing.state !== 'quarantined' || existing.sealedKey !== sealedKey) throw new AccessDeniedError()
				return MediaAssetSchema.parse({ id: existing.id, state: existing.state })
			}
			await this.enqueue(
				tx,
				this.catalogEvent(context, 'MediaQuarantined', media.id, 1, null, { listingId: media.listingId, mediaId: media.id, state: 'quarantined' }),
			)
			return MediaAssetSchema.parse({ id: media.id, state: 'quarantined' })
		})
	}

	async createReviewImageUploadIntent(sessionId: string | undefined, keyInput: string | undefined, target: unknown, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = ImageUploadIntentCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const result = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			const listingId = await this.reviews.authorizeMedia(tx, context, target)
			return this.replayOrCreate(tx, context, key, 'POST /v1/reviews/image-upload-intents', { target, listingId, command }, async () => {
				const mediaId = randomUUID()
				const uploadKey = `quarantine/uploads/${context.workspaceId}/${mediaId}`
				const expiresAt = new Date(Date.now() + Phase01ImageLimits.uploadIntentSeconds * 1000)
				await tx.mediaAsset.create({
					data: {
						id: mediaId,
						listingId,
						uploaderId: this.actorId(context),
						kind: 'review_image',
						state: 'pending_upload',
						contentType: command.contentType,
						uploadKey,
						uploadSha256: command.sha256,
						uploadBytes: command.bytes,
						uploadExpiresAt: expiresAt,
						description: command.alt,
						quarantineReason: 'image upload pending',
					},
				})
				return { mediaId, uploadKey, expiresAt: expiresAt.toISOString() }
			})
		})
		const expiresIn = Math.floor((Date.parse(result.outcome.expiresAt) - Date.now()) / 1000)
		if (expiresIn < 1) throw new AccessDeniedError('The upload intent expired; request a new intent.')
		const current = await this.db.mediaAsset.findUnique({ where: { id: result.outcome.mediaId }, select: { state: true, uploadExpiresAt: true } })
		if (current?.state !== 'pending_upload' || !current.uploadExpiresAt || current.uploadExpiresAt <= new Date())
			throw new AccessDeniedError('The upload intent is no longer pending.')
		const grant = await store.createUploadGrant(result.outcome.uploadKey, command.bytes, expiresIn, command.contentType)
		return ImageUploadIntentSchema.parse({
			...grant,
			mediaId: result.outcome.mediaId,
			state: 'pending_upload',
			expiresAt: result.outcome.expiresAt,
			replayed: result.replayed,
		})
	}

	async completeReviewImageUpload(sessionId: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const command = MediaUploadCompleteCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const media = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			const record = await tx.mediaAsset.findFirst({
				where: { id: mediaId, kind: 'review_image', uploaderId: this.actorId(context), listing: { vendor: { workspace: { kind: 'real' } } } },
			})
			if (!record || record.uploadSha256 !== command.sha256 || !record.contentType) throw new AccessDeniedError()
			if (record.kind === 'review_image' && (context.activeVendorId || !record.uploadKey?.startsWith(`quarantine/uploads/${context.workspaceId}/`)))
				throw new AccessDeniedError()
			if (record.state === 'quarantined' && record.sealedKey) return record
			if (
				record.state !== 'pending_upload' ||
				!record.uploadKey ||
				!record.uploadBytes ||
				!record.uploadExpiresAt ||
				record.uploadExpiresAt <= new Date()
			)
				throw new AccessDeniedError('The upload intent expired or was already rejected.')
			return record
		})
		if (media.state === 'quarantined' && media.sealedKey) return MediaAssetSchema.parse({ id: media.id, state: media.state })
		if (!media.uploadKey || !media.uploadBytes || !media.uploadSha256 || !media.contentType) throw new AccessDeniedError()
		const sealedKey = `quarantine/sealed/${media.listingId}/${media.id}`
		await store.sealUpload(media.uploadKey, sealedKey, media.uploadBytes, media.uploadSha256, media.contentType)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			if (
				context.activeVendorId ||
				context.actor.userId !== media.uploaderId ||
				!media.uploadKey?.startsWith(`quarantine/uploads/${context.workspaceId}/`)
			)
				throw new AccessDeniedError()
			const updated = await tx.mediaAsset.updateMany({
				where: { id: media.id, kind: 'review_image', state: 'pending_upload', uploadSha256: command.sha256 },
				data: { state: 'quarantined', sealedKey, uploadedAt: new Date(), quarantineReason: 'safe image processing required' },
			})
			if (updated.count === 0) {
				const existing = await tx.mediaAsset.findUniqueOrThrow({ where: { id: media.id } })
				if (existing.state !== 'quarantined' || existing.sealedKey !== sealedKey) throw new AccessDeniedError()
				return MediaAssetSchema.parse({ id: existing.id, state: existing.state })
			}
			await this.enqueue(
				tx,
				this.catalogEvent(context, 'MediaQuarantined', media.id, 1, null, { listingId: media.listingId, mediaId: media.id, state: 'quarantined' }),
			)
			return MediaAssetSchema.parse({ id: media.id, state: 'quarantined' })
		})
	}

	async createInquiryImageUploadIntent(sessionId: string | undefined, keyInput: string | undefined, inquiryId: string, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = ImageUploadIntentCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const result = await this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			const inquiry = await this.inquiries.authorizeUpload(tx, context, inquiryId)
			const listingId = inquiry.listingId
			return this.replayOrCreate(tx, context, key, 'POST /v1/inquiries/:inquiryId/image-upload-intents', { inquiryId, listingId, command }, async () => {
				const mediaId = randomUUID()
				const uploadKey = `quarantine/uploads/${context.workspaceId}/${mediaId}`
				const expiresAt = new Date(Date.now() + Phase01ImageLimits.uploadIntentSeconds * 1000)
				await tx.mediaAsset.create({
					data: {
						id: mediaId,
						listingId,
						uploaderId: this.actorId(context),
						kind: 'inquiry_image',
						inquiryId,
						state: 'pending_upload',
						contentType: command.contentType,
						uploadKey,
						uploadSha256: command.sha256,
						uploadBytes: command.bytes,
						uploadExpiresAt: expiresAt,
						description: command.alt,
						quarantineReason: 'image upload pending',
					},
				})
				return { mediaId, uploadKey, expiresAt: expiresAt.toISOString() }
			})
		})
		const expiresIn = Math.floor((Date.parse(result.outcome.expiresAt) - Date.now()) / 1000)
		if (expiresIn < 1) throw new AccessDeniedError('The upload intent expired; request a new intent.')
		const current = await this.db.mediaAsset.findUnique({ where: { id: result.outcome.mediaId }, select: { state: true, uploadExpiresAt: true } })
		if (current?.state !== 'pending_upload' || !current.uploadExpiresAt || current.uploadExpiresAt <= new Date())
			throw new AccessDeniedError('The upload intent is no longer pending.')
		const grant = await store.createUploadGrant(result.outcome.uploadKey, command.bytes, expiresIn, command.contentType)
		return ImageUploadIntentSchema.parse({
			...grant,
			mediaId: result.outcome.mediaId,
			state: 'pending_upload',
			expiresAt: result.outcome.expiresAt,
			replayed: result.replayed,
		})
	}

	async completeInquiryImageUpload(sessionId: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const command = MediaUploadCompleteCommandSchema.parse(input)
		const store = this.requireMediaStore()
		const media = await this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			const record = await tx.mediaAsset.findFirst({
				where: { id: mediaId, kind: 'inquiry_image', uploaderId: this.actorId(context), listing: { vendor: { workspace: { kind: 'real' } } } },
			})
			if (!record || record.uploadSha256 !== command.sha256 || !record.contentType || !record.inquiryId) throw new AccessDeniedError()
			await this.inquiries.authorizeUpload(tx, context, record.inquiryId)
			if (record.kind === 'inquiry_image' && !record.uploadKey?.startsWith(`quarantine/uploads/${context.workspaceId}/`)) throw new AccessDeniedError()
			if (record.state === 'quarantined' && record.sealedKey) return record
			if (
				record.state !== 'pending_upload' ||
				!record.uploadKey ||
				!record.uploadBytes ||
				!record.uploadExpiresAt ||
				record.uploadExpiresAt <= new Date()
			)
				throw new AccessDeniedError('The upload intent expired or was already rejected.')
			return record
		})
		if (media.state === 'quarantined' && media.sealedKey) return MediaAssetSchema.parse({ id: media.id, state: media.state })
		if (!media.uploadKey || !media.uploadBytes || !media.uploadSha256 || !media.contentType) throw new AccessDeniedError()
		const sealedKey = `quarantine/sealed/${media.listingId}/${media.id}`
		await store.sealUpload(media.uploadKey, sealedKey, media.uploadBytes, media.uploadSha256, media.contentType)
		return this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId, { allowRestrictedVendor: true })
			if (!media.inquiryId) throw new AccessDeniedError()
			await this.inquiries.authorizeUpload(tx, context, media.inquiryId)
			if (context.actor.userId !== media.uploaderId || !media.uploadKey?.startsWith(`quarantine/uploads/${context.workspaceId}/`))
				throw new AccessDeniedError()
			const updated = await tx.mediaAsset.updateMany({
				where: { id: media.id, kind: 'inquiry_image', state: 'pending_upload', uploadSha256: command.sha256 },
				data: { state: 'quarantined', sealedKey, uploadedAt: new Date(), quarantineReason: 'safe image processing required' },
			})
			if (updated.count === 0) {
				const existing = await tx.mediaAsset.findUniqueOrThrow({ where: { id: media.id } })
				if (existing.state !== 'quarantined' || existing.sealedKey !== sealedKey) throw new AccessDeniedError()
				return MediaAssetSchema.parse({ id: existing.id, state: existing.state })
			}
			await this.enqueue(
				tx,
				this.catalogEvent(context, 'MediaQuarantined', media.id, 1, null, { listingId: media.listingId, mediaId: media.id, state: 'quarantined' }),
			)
			return MediaAssetSchema.parse({ id: media.id, state: 'quarantined' })
		})
	}

	async processQuarantinedMedia(mediaId: string) {
		this.requireResourceId(mediaId)
		const media = await this.db.mediaAsset.findUnique({ where: { id: mediaId }, include: { listing: { include: { vendor: true } } } })
		if (!media || media.state !== 'quarantined' || !media.sealedKey) return { processed: false }
		const store = this.requireMediaStore()
		if (!this.videoProcessor) throw new Error('Video scanning and processing are not configured.')
		try {
			const isImage = ['listing_image', 'review_image', 'inquiry_image'].includes(media.kind)
			if (media.kind !== 'short_video' && !isImage) throw new MediaRejectedError('Unsupported media type.')
			const imageContentType = media.contentType === 'image/jpeg' || media.contentType === 'image/png' ? media.contentType : undefined
			if (isImage && !imageContentType) throw new MediaRejectedError('Image content type is invalid.')
			const body = await store.readPrivate(
				media.sealedKey,
				isImage ? Phase01ImageLimits.maxUploadBytes : Phase01MediaLimits.maxUploadBytes,
				imageContentType ?? 'video/mp4',
			)
			if (!media.uploadSha256 || createHash('sha256').update(body).digest('hex') !== media.uploadSha256)
				throw new MediaRejectedError('Sealed source checksum mismatch.')
			const imageOutput = isImage && imageContentType ? await this.videoProcessor.processImage({ body, contentType: imageContentType }) : undefined
			const videoOutput = isImage
				? undefined
				: await this.videoProcessor.process({
						body,
						captionText: media.captionText,
						noSpeechDeclared: media.noSpeechDeclared,
						description: media.description,
					})
			const output = imageOutput ?? videoOutput
			if (!output) throw new MediaRejectedError('No media output was produced.')
			const renditionHash = createHash('sha256').update(output.processed).digest('hex')
			const renditionKey = `private/processed/${media.id}/${renditionHash}.${isImage ? 'jpg' : 'mp4'}`
			const posterKey = videoOutput ? `private/processed/${media.id}/${createHash('sha256').update(videoOutput.poster).digest('hex')}.jpg` : renditionKey
			await store.writePrivate(renditionKey, output.processed, isImage ? 'image/jpeg' : 'video/mp4')
			if (videoOutput) await store.writePrivate(posterKey, videoOutput.poster, 'image/jpeg')
			return this.db.$transaction(async (tx) => {
				await this.workspaceLock(tx, media.listing.vendor.workspaceId)
				const updated = await tx.mediaAsset.updateMany({
					where: { id: media.id, state: 'quarantined', sealedKey: media.sealedKey },
					data: {
						state: 'needs_moderation',
						renditionKey,
						posterKey,
						scanVerdict: 'clean',
						durationSeconds: videoOutput?.durationSeconds ?? null,
						sourceWidth: output.sourceWidth,
						sourceHeight: output.sourceHeight,
						outputWidth: output.outputWidth,
						outputHeight: output.outputHeight,
						processedAt: new Date(),
						quarantineReason: 'Platform media moderation required',
						version: { increment: 1 },
					},
				})
				if (updated.count !== 1) return { processed: false }
				await this.enqueue(
					tx,
					this.mediaSystemEvent(media.listing.vendor.workspaceId, 'MediaProcessed', media.id, media.version + 1, {
						listingId: media.listingId,
						mediaId: media.id,
					}),
				)
				return { processed: true, state: 'needs_moderation' }
			})
		} catch (error) {
			if (!(error instanceof MediaRejectedError)) throw error
			return this.db.$transaction(async (tx) => {
				await this.workspaceLock(tx, media.listing.vendor.workspaceId)
				const updated = await tx.mediaAsset.updateMany({
					where: { id: media.id, state: 'quarantined', sealedKey: media.sealedKey },
					data: { state: 'rejected', ...rejectionRetention(), quarantineReason: error.message, version: { increment: 1 } },
				})
				if (updated.count !== 1) return { processed: false }
				await this.enqueue(
					tx,
					this.mediaSystemEvent(media.listing.vendor.workspaceId, 'MediaRejected', media.id, media.version + 1, {
						listingId: media.listingId,
						mediaId: media.id,
					}),
				)
				return { processed: true, state: 'rejected' }
			})
		}
	}

	async readPlatformMediaQueue(sessionId: string | undefined, queryInput: unknown) {
		const query = MediaReviewQueueQuerySchema.parse(queryInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			const where = {
				kind: { in: ['listing_image', 'short_video'] },
				state: 'needs_moderation',
				listing: { vendor: { workspaceId: context.workspaceId } },
			}
			if (query.cursor && !(await tx.mediaAsset.findFirst({ where: { ...where, id: query.cursor }, select: { id: true } }))) throw new AccessDeniedError()
			const records = await tx.mediaAsset.findMany({
				where,
				orderBy: { id: 'asc' },
				take: query.limit + 1,
				...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
				include: { listing: { include: { vendor: true } } },
			})
			const page = records.slice(0, query.limit)
			return MediaReviewQueueSchema.parse({
				items: page.map((media) => ({
					id: media.id,
					kind: media.kind,
					listingId: media.listingId,
					listingTitle: media.listing.title,
					vendorName: media.listing.vendor.displayName,
					version: media.version,
					durationSeconds: media.durationSeconds,
					outputWidth: media.outputWidth,
					outputHeight: media.outputHeight,
					captioned: Boolean(media.captionText),
					noSpeechDeclared: media.noSpeechDeclared,
					description: media.description,
				})),
				nextCursor: records.length > query.limit ? page.at(-1)?.id : null,
			})
		})
	}

	async previewMediaForReview(sessionId: string | undefined, mediaId: string) {
		this.requireResourceId(mediaId)
		const media = await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)

			const record = await tx.mediaAsset.findFirst({
				where: { id: mediaId, state: 'needs_moderation', listing: { vendor: { workspace: { kind: 'real' } } } },
			})
			if (!record || !record.renditionKey || !record.posterKey) throw new AccessDeniedError()
			if (record.kind === 'inquiry_image' && record.inquiryId) await this.inquiries.authorizeMediaReview(tx, context, record.inquiryId)
			else if (record.kind === 'review_image') await this.reviews.authorizeMediaReview(tx, context, record.listingId)
			else if (
				!context.capabilities.includes('platform:vendor:review') ||
				!(await tx.listing.findFirst({ where: { id: record.listingId, vendor: { workspaceId: context.workspaceId } } }))
			)
				throw new AccessDeniedError()
			return record
		})
		const store = this.requireMediaStore()
		if (!media.renditionKey || !media.posterKey) throw new AccessDeniedError()
		const expiresIn = 300
		const [renditionUrl, posterUrl] = await Promise.all([
			store.createReadGrant(media.renditionKey, expiresIn),
			store.createReadGrant(media.posterKey, expiresIn),
		])
		const isImage = ['listing_image', 'review_image', 'inquiry_image'].includes(media.kind)
		return MediaPreviewSchema.parse({
			mediaId,
			kind: media.kind,
			videoUrl: isImage ? null : renditionUrl,
			posterUrl: isImage ? null : posterUrl,
			imageUrl: isImage ? renditionUrl : null,
			captionText: media.captionText,
			noSpeechDeclared: media.noSpeechDeclared,
			description: media.description,
			expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
		})
	}

	async reviewMedia(sessionId: string | undefined, keyInput: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = MediaReviewCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)

			if (context.actor.kind === 'user') assertRequiredMfa(context)
			const media = await tx.mediaAsset.findFirst({ where: { id: mediaId, listing: { vendor: { workspace: { kind: 'real' } } } } })
			if (!media) throw new AccessDeniedError()
			if (media.kind === 'inquiry_image' && media.inquiryId) await this.inquiries.authorizeMediaReview(tx, context, media.inquiryId)
			else if (media.kind === 'review_image') await this.reviews.authorizeMediaReview(tx, context, media.listingId)
			else if (
				!context.capabilities.includes('platform:vendor:review') ||
				!(await tx.listing.findFirst({ where: { id: media.listingId, vendor: { workspaceId: context.workspaceId } } }))
			)
				throw new AccessDeniedError()
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/platform/media/:mediaId/review', { mediaId, command }, async () => {
				const updated = await tx.mediaAsset.updateMany({
					where: {
						id: mediaId,
						state: 'needs_moderation',
						version: command.expectedVersion,
						scanVerdict: 'clean',
						renditionKey: { not: null },
						posterKey: { not: null },
					},
					data: {
						state: command.decision === 'approve' ? 'ready' : 'rejected',
						...(command.decision === 'reject' ? rejectionRetention() : {}),
						moderatedBy: this.actorId(context),
						moderatedAt: new Date(),
						moderationNote: command.note,
						quarantineReason: command.decision === 'approve' ? null : 'Platform media review rejected',
						version: { increment: 1 },
					},
				})
				if (updated.count !== 1) throw new AccessDeniedError('The media review is stale.')
				const state = command.decision === 'approve' ? 'ready' : 'rejected'
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: 'media.reviewed',
						correlationId: randomUUID(),
						metadata: json({ mediaId, listingId: media.listingId, state, note: command.note }),
					},
				})
				await this.enqueue(
					tx,
					this.catalogEvent(context, 'MediaReviewed', mediaId, command.expectedVersion + 1, key, { mediaId, listingId: media.listingId, state }),
				)
				return { id: mediaId, state, version: command.expectedVersion + 1 }
			})
			return MediaReviewResultSchema.parse({ ...result.outcome, replayed: result.replayed })
		})
	}

	async readPublicMedia(mediaId: string, kind: 'video' | 'poster' | 'captions' | 'image') {
		this.requireResourceId(mediaId)
		const media = await this.db.mediaAsset.findFirst({
			where: {
				id: mediaId,
				kind: kind === 'image' ? { in: ['listing_image', 'review_image'] } : 'short_video',
				state: 'ready',
				scanVerdict: 'clean',
				listing: {
					state: 'published',
					vendor: { applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: this.publicWorkspaceKind } },
				},
			},
			select: { id: true, kind: true, listingId: true, renditionKey: true, posterKey: true, captionText: true },
		})
		if (
			media?.kind === 'review_image' &&
			!(await this.db.verifiedReview.findFirst({ where: { listingId: media.listingId, state: 'published', mediaIds: { has: media.id } } }))
		)
			throw new AccessDeniedError()
		if (!media) throw new AccessDeniedError()
		if (kind === 'captions') {
			if (!media.captionText) throw new AccessDeniedError()
			return { body: Buffer.from(media.captionText, 'utf8'), contentType: 'text/vtt; charset=utf-8' }
		}
		const objectKey = kind === 'video' || kind === 'image' ? media.renditionKey : media.posterKey
		if (!objectKey) throw new AccessDeniedError()
		const contentType = kind === 'video' ? 'video/mp4' : 'image/jpeg'
		const maxBytes = kind === 'video' ? Phase01MediaLimits.maxUploadBytes : kind === 'image' ? Phase01ImageLimits.maxUploadBytes : 2 * 1024 * 1024
		return { body: await this.requireMediaStore().readPrivate(objectKey, maxBytes, contentType), contentType }
	}

	async importCatalogCsv(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		const key = IdempotencyKeySchema.parse(keyInput)
		const command = CatalogImportCommandSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/catalog-imports', command, async () => {
				const [header, ...data] = parseCatalogCsv(command.csv)
				if (!header || header.error || header.fields.join(',') !== CATALOG_CSV_HEADER)
					throw new AccessDeniedError('CSV template v1 header is required.')
				const rows = data.map((source) => {
					const [kind, category, rawTitle, rawDescription, priceCents, durationMinutes] = source.fields.map((field) => field.trim())
					const title = decodeCatalogCsvText(rawTitle ?? '')
					const description = decodeCatalogCsvText(rawDescription ?? '')
					const parsed = ListingDraftSchema.safeParse({
						kind,
						category,
						title,
						description,
						priceCents: Number(priceCents),
						durationMinutes: durationMinutes ? Number(durationMinutes) : undefined,
					})
					return {
						rowNumber: source.rowNumber,
						errors: [...(source.error ? [source.error] : []), ...(source.fields.length !== 6 ? ['Expected six CSV fields.'] : [])],
						parsed,
						preview: {
							kind,
							category,
							title,
							description,
							priceCents: Number(priceCents),
							durationMinutes: durationMinutes ? Number(durationMinutes) : undefined,
						},
					}
				})
				const valid = rows.flatMap((row) => (row.parsed.success && row.errors.length === 0 ? [{ draft: row.parsed.data }] : []))
				const rowErrors = rows.flatMap((row) =>
					row.parsed.success && row.errors.length === 0
						? []
						: [
								{
									rowNumber: row.rowNumber,
									errors: [...row.errors, ...(row.parsed.success ? [] : row.parsed.error.issues.map((issue) => issue.message))],
								},
							],
				)
				const sourceHash = stableHash(command.csv)
				await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`catalog-import:${vendor.id}:${sourceHash}:${command.mode}`}, 0))`
				const existing = await tx.catalogImportJob.findUnique({
					where: { vendorId_sourceHash_mode: { vendorId: vendor.id, sourceHash, mode: command.mode } },
					include: { rows: true },
				})
				if (existing) {
					const previousRows = existing.rows.map((row) => ({
						rowNumber: row.rowNumber,
						status: row.status,
						preview: row.preview,
						errors: row.errors,
					}))
					return CatalogImportResultSchema.parse({
						id: existing.id,
						state: existing.state,
						rowCount: existing.rowCount,
						validRowCount: existing.validRowCount,
						rowErrors: previousRows.filter((row) => row.status === 'error').map((row) => ({ rowNumber: row.rowNumber, errors: row.errors })),
						rows: previousRows,
						replayed: true,
					})
				}
				const state = command.mode === 'commit' && valid.length === rows.length ? 'committed' : command.mode === 'commit' ? 'rejected' : 'dry_run'
				const job = await tx.catalogImportJob.create({
					data: {
						vendorId: vendor.id,
						templateVersion: command.templateVersion,
						sourceHash,
						mode: command.mode,
						state,
						rowCount: rows.length,
						validRowCount: valid.length,
						committedAt: state === 'committed' ? new Date() : null,
					},
				})
				for (const row of rows)
					await tx.catalogImportRow.create({
						data: {
							importJobId: job.id,
							rowNumber: row.rowNumber,
							status: row.parsed.success && row.errors.length === 0 ? (state === 'committed' ? 'committed' : 'valid') : 'error',
							errors: json(rowErrors.find((error) => error.rowNumber === row.rowNumber)?.errors ?? []),
							preview: json(row.preview),
						},
					})
				if (state === 'committed')
					for (const row of valid) {
						const listingDraft = {
							kind: row.draft.kind,
							category: row.draft.category,
							title: row.draft.title,
							description: row.draft.description,
							priceCents: row.draft.priceCents,
							durationMinutes: row.draft.durationMinutes,
						}
						const listing = await tx.listing.create({
							data: {
								vendorId: vendor.id,
								...listingDraft,
								priceCents: listingDraft.priceCents ?? null,
								durationMinutes: listingDraft.durationMinutes ?? null,
							},
						})
						await tx.listingRevision.create({
							data: {
								listingId: listing.id,
								version: 1,
								state: 'draft',
								risk: 'low',
								snapshot: json(row.draft),
								reviewNote: `CSV import ${job.id}`,
							},
						})
					}
				if (state === 'committed')
					await this.enqueue(tx, this.catalogEvent(context, 'CatalogImportCommitted', job.id, 1, key, { importJobId: job.id, rows: valid.length }))
				return CatalogImportResultSchema.parse({
					id: job.id,
					state,
					rowCount: rows.length,
					validRowCount: valid.length,
					rowErrors,
					rows: rows.map((row) => ({
						rowNumber: row.rowNumber,
						status: rowErrors.some((error) => error.rowNumber === row.rowNumber) ? 'error' : state === 'committed' ? 'committed' : 'valid',
						preview: row.preview,
						errors: rowErrors.find((error) => error.rowNumber === row.rowNumber)?.errors ?? [],
					})),
					replayed: false,
				})
			})
			return { ...result.outcome, replayed: result.replayed || result.outcome.replayed }
		})
	}

	async exportCatalogCsv(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const vendor = await this.vendorForWrite(tx, context)
			const listings = await tx.listing.findMany({ where: { vendorId: vendor.id }, orderBy: { id: 'asc' } })
			return [
				CATALOG_CSV_HEADER,
				...listings.map((listing) =>
					[listing.kind, listing.category, listing.title, listing.description, listing.priceCents, listing.durationMinutes]
						.map(encodeCatalogCsvField)
						.join(','),
				),
			].join('\n')
		})
	}

	async browsePublicListings(queryInput: unknown) {
		const query = PublicListingBrowseQuerySchema.parse(queryInput)
		const where = {
			kind: query.kind,
			category: query.category,
			...(query.q ? { title: { contains: query.q, mode: 'insensitive' as const } } : {}),
			...(query.minPriceCents !== undefined || query.maxPriceCents !== undefined
				? {
						priceCents: {
							...(query.minPriceCents === undefined ? {} : { gte: query.minPriceCents }),
							...(query.maxPriceCents === undefined ? {} : { lte: query.maxPriceCents }),
						},
					}
				: {}),
			listing: {
				state: 'published',
				vendor: {
					applicationState: 'approved',
					publishedAt: { not: null },
					workspace: { kind: this.publicWorkspaceKind },
					...(query.vendor ? { publicSlug: query.vendor } : {}),
				},
			},
		}
		if (query.cursor && !(await this.db.searchDocument.findFirst({ where: { ...where, listingId: query.cursor }, select: { listingId: true } })))
			throw new AccessDeniedError()
		const orderBy =
			query.sort === 'price_asc'
				? [{ priceCents: 'asc' as const }, { listingId: 'asc' as const }]
				: query.sort === 'price_desc'
					? [{ priceCents: 'desc' as const }, { listingId: 'asc' as const }]
					: [{ listing: { publishedAt: 'desc' as const } }, { listingId: 'asc' as const }]
		const [documents, total] = await Promise.all([
			this.db.searchDocument.findMany({
				where,
				orderBy,
				take: query.limit + 1,
				...(query.cursor ? { cursor: { listingId: query.cursor }, skip: 1 } : {}),
				include: {
					listing: {
						include: {
							variants: true,
							media: {
								where: { kind: { in: ['listing_image', 'short_video'] }, state: 'ready', scanVerdict: 'clean' },
								orderBy: { moderatedAt: 'desc' },
							},
							vendor: { select: { id: true, publicSlug: true, displayName: true } },
						},
					},
				},
			}),
			this.db.searchDocument.count({ where }),
		])
		const items = documents.slice(0, query.limit).map(({ listing }) => this.publicListingResult(listing))
		return PublicListingPageSchema.parse({ items, nextCursor: documents.length > query.limit ? (items.at(-1)?.id ?? null) : null, total })
	}

	rightsHold(s: string | undefined, k: string | undefined, input: unknown) {
		return this.rights.hold(s, k, input)
	}
	rightsHistory(s: string | undefined) {
		return this.rights.history(s)
	}
	rightsRequest(s: string | undefined, k: string | undefined, input: unknown) {
		return this.rights.request(s, k, input)
	}
	rightsCommand(s: string | undefined, id: string, input: unknown) {
		return this.rights.command(s, id, input)
	}
	rightsDownload(s: string | undefined, id: string) {
		return this.rights.download(s, id)
	}
	processRights(options: { fixtureDeletion?: boolean } = {}) {
		return this.rights.process(options)
	}

	notificationPreference(s: string | undefined, input?: unknown) {
		return this.notifications.preference(s, input)
	}
	notificationHistory(s: string | undefined) {
		return this.notifications.history(s)
	}
	notificationCommand(s: string | undefined, id: string, input: unknown) {
		return this.notifications.command(s, id, input)
	}
	projectNotifications() {
		return this.notifications.project()
	}
	deliverNotification(provider?: NotificationProvider) {
		return this.notifications.deliver(provider)
	}

	projectAnalytics() {
		return this.analytics.project()
	}
	vendorAnalytics(s: string | undefined, id: string, query: unknown) {
		return this.analytics.vendor(s, id, query)
	}
	platformAnalytics(s: string | undefined, query: unknown) {
		return this.analytics.platform(s, query)
	}

	async setDiscoveryPreference(sessionId: string | undefined, input: unknown) {
		const preference = DiscoveryPreferenceUpdateSchema.parse(input)
		return this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId)
			const userId = this.customerId(context)
			const result = await tx.discoveryPreference.upsert({
				where: { userId_workspaceId: { userId, workspaceId: context.workspaceId } },
				create: { userId, workspaceId: context.workspaceId, personalizationOptIn: preference.personalizationOptIn },
				update: { workspaceId: context.workspaceId, personalizationOptIn: preference.personalizationOptIn },
			})
			await goodsAudit(tx, context.workspaceId, userId, 'discovery.preference', {
				personalizationOptIn: preference.personalizationOptIn,
				purpose: 'saved-and-followed-recommendations',
				policyVersion: 1,
			})
			return DiscoveryPreferenceSchema.parse(result)
		})
	}

	async readCustomerDiscoveryState(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const userId = this.customerId(context)
			const [preference, saved, followed] = await Promise.all([
				tx.discoveryPreference.findUnique({ where: { userId_workspaceId: { userId, workspaceId: context.workspaceId } } }),
				tx.savedListing.findMany({
					where: {
						userId,
						listing: { state: 'published', vendor: { workspaceId: context.workspaceId, applicationState: 'approved', publishedAt: { not: null } } },
					},
					select: { listingId: true },
				}),
				tx.vendorFollow.findMany({
					where: { userId, vendor: { workspaceId: context.workspaceId, applicationState: 'approved', publishedAt: { not: null } } },
					select: { vendorId: true },
				}),
			])
			return CustomerDiscoveryStateSchema.parse({
				personalizationOptIn: preference?.workspaceId === context.workspaceId && preference.personalizationOptIn,
				savedListingIds: saved.map((row) => row.listingId),
				followedVendorIds: followed.map((row) => row.vendorId),
			})
		})
	}

	async saveListing(sessionId: string | undefined, listingId: string, saved: boolean) {
		this.requireResourceId(listingId)
		return this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId)
			const userId = this.customerId(context)
			const listing = await tx.listing.findFirst({
				where: {
					id: listingId,
					...(saved ? { state: 'published' } : {}),
					vendor: { workspaceId: context.workspaceId, ...(saved ? { applicationState: 'approved', publishedAt: { not: null } } : {}) },
				},
			})
			if (!listing) throw new AccessDeniedError()
			const existed = await tx.savedListing.findUnique({ where: { userId_listingId: { userId, listingId } } })
			if (saved) await tx.savedListing.upsert({ where: { userId_listingId: { userId, listingId } }, create: { userId, listingId }, update: {} })
			else await tx.savedListing.deleteMany({ where: { userId, listingId } })
			if (Boolean(existed) !== saved)
				await goodsEmit(
					tx,
					() => new Date(),
					context.workspaceId,
					'SavedListingChanged',
					listingId,
					(await tx.outboxEvent.count({ where: { type: 'SavedListingChanged', payload: { path: ['aggregateId'], equals: listingId } } })) + 1,
					null,
					{ saved },
				)
			return EngagementMutationSchema.parse({ saved })
		})
	}

	async followVendor(sessionId: string | undefined, vendorId: string, following: boolean) {
		this.requireResourceId(vendorId)
		return this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const context = await this.derive(tx, sessionId)
			const userId = this.customerId(context)
			const vendor = await tx.vendor.findFirst({
				where: { id: vendorId, workspaceId: context.workspaceId, ...(following ? { applicationState: 'approved', publishedAt: { not: null } } : {}) },
			})
			if (!vendor) throw new AccessDeniedError()
			const existed = await tx.vendorFollow.findUnique({ where: { userId_vendorId: { userId, vendorId } } })
			if (following) await tx.vendorFollow.upsert({ where: { userId_vendorId: { userId, vendorId } }, create: { userId, vendorId }, update: {} })
			else await tx.vendorFollow.deleteMany({ where: { userId, vendorId } })
			if (Boolean(existed) !== following)
				await goodsEmit(
					tx,
					() => new Date(),
					context.workspaceId,
					'VendorFollowChanged',
					vendorId,
					(await tx.outboxEvent.count({ where: { type: 'VendorFollowChanged', payload: { path: ['aggregateId'], equals: vendorId } } })) + 1,
					null,
					{ following },
				)
			return VendorFollowMutationSchema.parse({ following })
		})
	}

	async recommendPublicListings(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			await engagementLock(tx)
			let context: AccessContext | undefined
			if (sessionId) context = await this.derive(tx, sessionId)
			let followedVendorIds = new Set<string>()
			let savedCategories = new Set<string>()
			if (context?.actor.kind === 'user') {
				const preference = await tx.discoveryPreference.findUnique({
					where: { userId_workspaceId: { userId: context.actor.userId, workspaceId: context.workspaceId } },
				})
				if (preference?.workspaceId === context.workspaceId && preference.personalizationOptIn) {
					const [follows, saved] = await Promise.all([
						tx.vendorFollow.findMany({
							where: {
								userId: context.actor.userId,
								vendor: { workspaceId: context.workspaceId, applicationState: 'approved', publishedAt: { not: null } },
							},
							select: { vendorId: true },
						}),
						tx.savedListing.findMany({
							where: {
								userId: context.actor.userId,
								listing: {
									state: 'published',
									vendor: { workspaceId: context.workspaceId, applicationState: 'approved', publishedAt: { not: null } },
								},
							},
							include: { listing: { select: { category: true } } },
						}),
					])
					followedVendorIds = new Set(follows.map((row) => row.vendorId))
					savedCategories = new Set(saved.map((row) => row.listing.category))
				}
			}
			const listings = await tx.listing.findMany({
				where: {
					state: 'published',
					vendor: { applicationState: 'approved', publishedAt: { not: null }, workspace: { kind: this.publicWorkspaceKind } },
				},
				orderBy: { publishedAt: 'desc' },
				take: 20,
				include: { variants: true },
			})
			return RecommendationPageSchema.parse({
				items: listings.map((listing) => ({
					...this.listingResult(listing),
					reason: followedVendorIds.has(listing.vendorId)
						? 'From a Vendor you follow.'
						: savedCategories.has(listing.category)
							? 'Matches a category you saved.'
							: 'Recently published in public discovery.',
				})),
			})
		})
	}
	async rebuildSearchDocuments() {
		const listings = await this.db.listing.findMany({
			where: { state: 'published' },
			select: { id: true, kind: true, title: true, category: true, priceCents: true, version: true, variants: { select: { priceCents: true } } },
		})
		await this.db.$transaction(async (tx) => {
			await tx.searchDocument.deleteMany()
			for (const listing of listings)
				await tx.searchDocument.create({
					data: {
						listingId: listing.id,
						kind: listing.kind,
						title: listing.title,
						category: listing.category,
						priceCents: this.listingSearchPrice(listing),
						version: listing.version,
					},
				})
		})
		return { rebuilt: listings.length }
	}

	async realtimeHighWaterCursor(sessionId: string | undefined): Promise<string | null> {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const event = await tx.outboxEvent.findFirst({
				where: {
					workspaceId: context.workspaceId,
					type: { in: [...publicRealtimeTypes] },
				},
				orderBy: { id: 'desc' },
				select: { id: true },
			})
			return event?.id ?? null
		})
	}

	async realtimeReplay(sessionId: string | undefined) {
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const persisted = await tx.session.findUniqueOrThrow({ where: { id: context.session.id }, select: { realtimeCursor: true } })
			const effectiveCursor = persisted.realtimeCursor ?? undefined
			const publicTypes = { type: { in: [...publicRealtimeTypes] } }
			const highWater = await tx.outboxEvent.findFirst({
				where: { workspaceId: context.workspaceId, ...publicTypes },
				orderBy: { id: 'desc' },
				select: { id: true },
			})
			if (!effectiveCursor) return { cursor: highWater?.id ?? null, events: [], restRefetchRequired: false }
			const cursorEvent = await tx.outboxEvent.findFirst({
				where: { id: effectiveCursor, workspaceId: context.workspaceId, ...publicTypes },
				select: { id: true },
			})
			if (!cursorEvent || !highWater) return { cursor: highWater?.id ?? null, events: [], restRefetchRequired: true }
			const records = await tx.outboxEvent.findMany({
				where: { workspaceId: context.workspaceId, id: { gt: effectiveCursor, lte: highWater.id }, ...publicTypes },
				orderBy: { id: 'asc' },
				take: realtimeReplayLimit + 1,
				select: { id: true, eventId: true, type: true, payload: true, occurredAt: true },
			})
			if (records.length > realtimeReplayLimit) return { cursor: highWater.id, events: [], restRefetchRequired: true }
			return {
				cursor: highWater.id,
				events: records.map((record) => this.realtimeEvent(record, context.workspaceId)),
				restRefetchRequired: false,
			}
		})
	}

	async acknowledgeRealtimeCursor(sessionId: string | undefined, cursor: string): Promise<void> {
		this.requireResourceId(cursor)
		await this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const event = await tx.outboxEvent.findFirst({
				where: { id: cursor, workspaceId: context.workspaceId, type: { in: [...publicRealtimeTypes] } },
				select: { id: true },
			})
			if (!event) throw new AccessDeniedError()
			await tx.session.update({ where: { id: context.session.id }, data: { realtimeCursor: cursor } })
		})
	}

	async realtimeFoundationEventForCommand(sessionId: string | undefined, commandId: string): Promise<RealtimeFoundationEvent | null> {
		this.requireResourceId(commandId)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			const record = await tx.outboxEvent.findFirst({
				where: {
					workspaceId: context.workspaceId,
					type: 'FoundationCommandAccepted',
					payload: { path: ['aggregateId'], equals: commandId },
				},
				select: { id: true, eventId: true, type: true, payload: true, occurredAt: true },
			})
			return record ? this.realtimeEvent(record, context.workspaceId) : null
		})
	}

	async realtimeDomainEventForEventId(eventId: string): Promise<RealtimeFoundationEvent | null> {
		this.requireResourceId(eventId)
		const record = await this.db.outboxEvent.findUnique({
			where: { eventId },
			select: { id: true, eventId: true, type: true, payload: true, occurredAt: true, workspaceId: true },
		})
		if (!record || !publicRealtimeTypes.includes(record.type as (typeof publicRealtimeTypes)[number])) return null
		const workspace = await this.db.workspace.findUnique({ where: { id: record.workspaceId }, select: { kind: true } })
		if (workspace?.kind !== 'real') return null
		return this.realtimeEvent(record, record.workspaceId)
	}

	async acceptAuditMarker(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		return this.acceptAuditMarkerForMethod(sessionId, keyInput, input, auditMarkerMethod, false)
	}

	async acceptElevatedAuditMarker(sessionId: string | undefined, keyInput: string | undefined, input: unknown) {
		return this.acceptAuditMarkerForMethod(sessionId, keyInput, input, elevatedAuditMarkerMethod, true)
	}

	async expirePendingVideoUploads(now = new Date()) {
		const pending = await this.db.mediaAsset.findMany({
			where: { state: 'pending_upload', uploadExpiresAt: { lte: now }, uploadKey: { not: null } },
			orderBy: { uploadExpiresAt: 'asc' },
			take: 100,
			include: { listing: { include: { vendor: true } } },
		})
		let expired = 0
		for (const media of pending) {
			if (!media.uploadKey) continue
			await this.db.$transaction(
				async (tx) => {
					await this.workspaceLock(tx, media.listing.vendor.workspaceId)
					const current = await tx.mediaAsset.findUnique({ where: { id: media.id } })
					if (!current || current.state !== 'pending_upload' || !current.uploadKey || !current.uploadExpiresAt || current.uploadExpiresAt > now)
						return
					await this.requireMediaStore().deletePrivate(current.uploadKey)
					await tx.mediaAsset.update({
						where: { id: current.id },
						data: { state: 'rejected', ...rejectionRetention(now), quarantineReason: 'Upload intent expired.', version: { increment: 1 } },
					})
					await this.enqueue(
						tx,
						this.mediaSystemEvent(media.listing.vendor.workspaceId, 'MediaRejected', current.id, current.version + 1, {
							listingId: media.listingId,
							mediaId: current.id,
						}),
					)
					expired++
				},
				{ timeout: 30_000 },
			)
		}
		return expired
	}

	async setMediaRetentionHold(sessionId: string | undefined, keyInput: string | undefined, mediaId: string, input: unknown) {
		this.requireResourceId(mediaId)
		const command = MediaRetentionHoldCommandSchema.parse(input)
		const key = IdempotencyKeySchema.parse(keyInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (!context.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			if (context.actor.kind === 'user') assertRequiredMfa(context)
			const result = await this.replayOrCreate(tx, context, key, 'POST /v1/platform/media/:mediaId/retention-hold', { mediaId, command }, async () => {
				const media = await tx.mediaAsset.findFirst({
					where: {
						id: mediaId,
						version: command.expectedVersion,
						retentionDeletedAt: null,
						listing: { vendor: { workspaceId: context.workspaceId } },
					},
				})
				if (!media) throw new AccessDeniedError('The media version is stale or its files were already deleted.')
				if (!this.deletionJournal) throw new Error('Independent media deletion journal is not configured.')
				if (await this.deletionJournal.get(mediaId)) throw new AccessDeniedError('Irreversible media deletion has already started.')
				const now = new Date()
				const updated = await tx.mediaAsset.update({
					where: { id: mediaId },
					data: {
						retentionHoldReason: command.held ? command.reason : null,
						...(!command.held && media.state === 'rejected'
							? {
									retentionDueAt: new Date(
										Math.max(media.retentionDueAt?.getTime() ?? 0, now.getTime() + rejectedMediaRetentionDays * 86400000),
									),
									retentionNextAttemptAt: null,
								}
							: {}),
						version: { increment: 1 },
					},
				})
				await tx.auditLog.create({
					data: {
						workspaceId: context.workspaceId,
						actorId: this.actorId(context),
						action: command.held ? 'media.retention-held' : 'media.retention-hold-released',
						correlationId: randomUUID(),
						metadata: json({ mediaId, reason: command.reason, version: updated.version }),
					},
				})
				return MediaRetentionResultSchema.parse({
					mediaId,
					version: updated.version,
					held: Boolean(updated.retentionHoldReason),
					dueAt: updated.retentionDueAt?.toISOString() ?? null,
					deletedAt: updated.retentionDeletedAt?.toISOString() ?? null,
				})
			})
			return result.outcome
		})
	}

	async cleanupRejectedMedia(now = new Date()) {
		if (!this.mediaStore) return { deleted: 0, failed: 0 }
		const eligible = {
			state: 'rejected',
			retentionPolicy: rejectedMediaRetentionPolicy,
			retentionDueAt: { lte: now },
			retentionDeletedAt: null,
			retentionHoldReason: null,
			OR: [{ retentionNextAttemptAt: null }, { retentionNextAttemptAt: { lte: now } }],
			listing: { vendor: { workspace: { kind: 'real' } } },
		}
		const candidates = await this.db.mediaAsset.findMany({
			where: eligible,
			orderBy: { retentionDueAt: 'asc' },
			take: 25,
			include: { listing: { include: { vendor: true } } },
		})
		let deleted = 0
		let failed = 0
		for (const candidate of candidates) {
			const workspaceId = candidate.listing.vendor.workspaceId
			try {
				const completed = await this.db.$transaction(
					async (tx) => {
						await this.workspaceLock(tx, workspaceId)
						const media = await tx.mediaAsset.findFirst({ where: { ...eligible, id: candidate.id } })
						if (!media) return false
						const keys = [
							...new Set([media.uploadKey, media.sealedKey, media.renditionKey, media.posterKey].filter((key): key is string => Boolean(key))),
						]
						if (!this.deletionJournal) throw new Error('Independent media deletion journal is not configured.')
						// Persist before any destructive effect; replay remains safe across DB rollback/PITR.
						await this.deletionJournal.record({
							format: 1,
							mediaId: media.id,
							workspaceId,
							policy: rejectedMediaRetentionPolicy,
							decidedAt: now.toISOString(),
							keys,
						})
						for (const key of keys) await this.requireMediaStore().deletePrivate(key)
						await tx.mediaAsset.update({
							where: { id: media.id },
							data: {
								uploadKey: null,
								sealedKey: null,
								renditionKey: null,
								posterKey: null,
								retentionDeletedAt: now,
								retentionNextAttemptAt: null,
								retentionDeleteAttempts: { increment: 1 },
								version: { increment: 1 },
							},
						})
						await tx.auditLog.create({
							data: {
								workspaceId,
								action: 'media.retention-deleted',
								correlationId: randomUUID(),
								metadata: json({
									mediaId: media.id,
									policy: rejectedMediaRetentionPolicy,
									objects: keys.length,
									attempt: media.retentionDeleteAttempts + 1,
								}),
							},
						})
						return true
					},
					{ timeout: 30_000 },
				)
				if (completed) deleted++
			} catch {
				failed++
				await this.db.$transaction(async (tx) => {
					await this.workspaceLock(tx, workspaceId)
					const current = await tx.mediaAsset.findUnique({ where: { id: candidate.id } })
					if (!current || current.retentionDeletedAt) return
					const attempts = current.retentionDeleteAttempts + 1
					const retryAt = new Date(now.getTime() + Math.min(86400000, 300000 * 2 ** Math.min(attempts - 1, 10)))
					await tx.mediaAsset.update({ where: { id: current.id }, data: { retentionDeleteAttempts: attempts, retentionNextAttemptAt: retryAt } })
					await tx.auditLog.create({
						data: {
							workspaceId,
							action: 'media.retention-delete-failed',
							correlationId: randomUUID(),
							metadata: json({ mediaId: current.id, attempt: attempts, retryAt: retryAt.toISOString(), policy: rejectedMediaRetentionPolicy }),
						},
					})
				})
			}
		}
		return { deleted, failed }
	}

	async reconcileRestoredMedia() {
		if (!this.deletionJournal) throw new Error('Independent media deletion journal is not configured.')
		// Refuse to declare a restore reconciled when retained tombstones lack scope.
		const purged = await this.db.mediaAsset.findMany({ where: { retentionDeletedAt: { not: null } }, select: { id: true } })
		for (const media of purged)
			if (!(await this.deletionJournal.get(media.id))) throw new Error('Purged media is missing its independent deletion journal entry.')
		let reconciled = 0
		for await (const entry of this.deletionJournal.entries()) {
			await this.db.$transaction(
				async (tx) => {
					await this.workspaceLock(tx, entry.workspaceId)
					const media = await tx.mediaAsset.findUnique({ where: { id: entry.mediaId }, include: { listing: { include: { vendor: true } } } })
					if (media && media.listing.vendor.workspaceId !== entry.workspaceId) throw new Error('Deletion journal workspace mismatch.')
					// Include older restore-point references as well as the original deletion keys.
					const keys = [
						...new Set([
							...entry.keys,
							...[media?.uploadKey, media?.sealedKey, media?.renditionKey, media?.posterKey].filter((key): key is string => Boolean(key)),
						]),
					]
					for (const key of keys) await this.requireMediaStore().deletePrivate(key)
					if (
						!media ||
						(media.retentionDeletedAt &&
							media.state === 'rejected' &&
							!media.uploadKey &&
							!media.sealedKey &&
							!media.renditionKey &&
							!media.posterKey &&
							!media.retentionHoldReason)
					)
						return
					await tx.mediaAsset.update({
						where: { id: media.id },
						data: {
							state: 'rejected',
							uploadKey: null,
							sealedKey: null,
							renditionKey: null,
							posterKey: null,
							retentionPolicy: entry.policy,
							retentionDeletedAt: new Date(entry.decidedAt),
							retentionNextAttemptAt: null,
							retentionHoldReason: null,
							version: { increment: 1 },
						},
					})
					await tx.auditLog.create({
						data: {
							workspaceId: entry.workspaceId,
							action: 'media.retention-restore-reconciled',
							correlationId: randomUUID(),
							metadata: json({ mediaId: entry.mediaId, policy: entry.policy, objects: keys.length }),
						},
					})
					reconciled++
				},
				{ timeout: 30_000 },
			)
		}
		return { reconciled }
	}

	async reconcileOrphanMediaObjects(now = new Date()) {
		if (!this.mediaStore) return 0
		const cutoff = new Date(now.getTime() - 60 * 60 * 1000)
		let deleted = 0
		for (const prefix of ['quarantine/uploads/', 'quarantine/sealed/', 'private/processed/']) {
			for await (const object of this.mediaStore.listPrivate(prefix)) {
				if (object.lastModified > cutoff) continue
				const segments = object.key.split('/')
				const candidateId = prefix === 'private/processed/' ? segments[2] : segments.at(-1)
				const referenced = await this.db.mediaAsset.findFirst({
					where: {
						OR: [
							...(candidateId && uuidPattern.test(candidateId) ? [{ id: candidateId }] : []),
							{ uploadKey: object.key },
							{ sealedKey: object.key },
							{ renditionKey: object.key },
							{ posterKey: object.key },
						],
					},
					select: { id: true },
				})
				if (referenced) continue
				await this.db.auditLog.create({
					data: {
						action: 'media.orphan-candidate',
						correlationId: randomUUID(),
						metadata: json({ key: object.key, lastModified: object.lastModified.toISOString() }),
					},
				})
				await this.mediaStore.deletePrivate(object.key)
				await this.db.auditLog.create({
					data: { action: 'media.orphan-deleted', correlationId: randomUUID(), metadata: json({ key: object.key }) },
				})
				deleted++
			}
		}
		return deleted
	}

	async claim(workerId: string, leaseMs = 30000): Promise<DurableClaim | undefined> {
		if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error('Invalid lease.')
		const deliveryTypeFilter = Prisma.sql`AND type IN (${Prisma.join(stagingDeliveryTypes)}) AND EXISTS (SELECT 1 FROM "workspaces" w WHERE w.id = e.workspace_id AND w.kind = 'real')`
		await this.db.$executeRaw`
      UPDATE "outbox_events" SET state = 'dead_letter', "claimed_by" = NULL, "claimed_at" = NULL, "claim_token" = NULL
      WHERE state = 'in_flight' AND attempts >= 3 AND "claimed_at" <= clock_timestamp() - ${leaseMs} * interval '1 millisecond'`
		const token = randomUUID()
		const records = await this.db.$queryRaw<DurableClaim[]>`
      UPDATE "outbox_events" SET state = 'in_flight', "claimed_by" = ${workerId}, "claimed_at" = clock_timestamp(), "claim_token" = ${token}::uuid, attempts = attempts + 1
      WHERE id = (SELECT e.id FROM "outbox_events" e WHERE ((state = 'pending' AND "available_at" <= clock_timestamp()) OR (state = 'in_flight' AND "claimed_at" <= clock_timestamp() - ${leaseMs} * interval '1 millisecond')) ${deliveryTypeFilter} ORDER BY "occurred_at", id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, "claim_token" AS "claimToken", payload, attempts`
		return records[0]
	}

	async complete(claim: DurableClaim) {
		const event = DomainEventSchema.parse(claim.payload)
		await this.db.$transaction(async (tx) => {
			await this.workspaceLock(tx, event.workspaceId)
			const updated = await tx.outboxEvent.updateMany({
				where: { id: claim.id, state: 'in_flight', claimToken: claim.claimToken },
				data: { state: 'delivered', claimedBy: null, claimedAt: null, claimToken: null },
			})
			if (updated.count !== 1) throw new Error('Stale outbox claim.')
			// The receipt and PostgreSQL acknowledgement are atomic. The external destination deduplicates event identity on replay.
			await tx.outboxReceipt.upsert({ where: { eventId: event.eventId }, create: { eventId: event.eventId, workspaceId: event.workspaceId }, update: {} })
		})
	}

	async fail(claim: DurableClaim) {
		const updated = await this.db.outboxEvent.updateMany({
			where: { id: claim.id, state: 'in_flight', claimToken: claim.claimToken },
			data: {
				state: claim.attempts >= 3 ? 'dead_letter' : 'pending',
				availableAt: new Date(Date.now() + 1000 * 2 ** Math.min(claim.attempts, 10)),
				claimedBy: null,
				claimedAt: null,
				claimToken: null,
			},
		})
		if (updated.count !== 1) throw new Error('Stale outbox claim.')
	}

	async processOne(workerId: string) {
		const claim = await this.claim(workerId, 240_000)
		if (!claim) return { processed: false }
		try {
			const event = DomainEventSchema.parse(claim.payload)
			if (!(stagingDeliveryTypes as readonly string[]).includes(event.type))
				throw new Error('No real delivery handler is configured for this event type.')
			if (event.type === 'MediaQuarantined') await this.processQuarantinedMedia(event.aggregateId)
			await this.externalEffects.deliver(event)
			await this.complete(claim)
			return { processed: true }
		} catch {
			await this.fail(claim)
			return { processed: false, retryScheduled: claim.attempts < 3 }
		}
	}

	private async workspaceLock(tx: Transaction, id: string) {
		this.requireResourceId(id)
		await tx.$queryRaw`SELECT id FROM "workspaces" WHERE id = ${id}::uuid FOR UPDATE`
		const workspace = await tx.workspace.findUnique({ where: { id }, select: { kind: true } })
		if (workspace?.kind !== 'real') throw new AccessDeniedError()
	}

	private async derive(tx: Transaction, sessionId: string | undefined, options: { allowRestrictedVendor?: boolean } = {}): Promise<AccessContext> {
		if (!sessionId) throw new AccessDeniedError()
		this.requireResourceId(sessionId)
		const session = await tx.session.findUnique({ where: { id: sessionId }, include: { user: true } })
		if (!session || session.revokedAt || session.expiresAt <= new Date() || !session.user) throw new AccessDeniedError()
		if (session.user.closedAt || !hasRequiredIdentity(session.user)) throw new AccessDeniedError()
		await this.workspaceLock(tx, session.workspaceId)
		// Lock identity/session/membership rows so revocation cannot race an accepted write.
		await tx.$queryRaw`SELECT id FROM "sessions" WHERE id = ${session.id}::uuid FOR UPDATE`
		const current = await tx.session.findUniqueOrThrow({ where: { id: session.id } })
		if (
			current.revokedAt ||
			current.expiresAt <= new Date() ||
			current.userId !== session.userId ||
			current.workspaceId !== session.workspaceId ||
			current.activeVendorId !== session.activeVendorId ||
			current.activeRole !== session.activeRole
		)
			throw new AccessDeniedError()
		if (process.env['JUNCTION_RUNTIME_MODE'] === 'staging') {
			const authSessions = await tx.$queryRaw<Array<{ id: string }>>`
				SELECT s.id FROM junction_auth.session s
				JOIN junction_auth."user" u ON u.id = s."userId"
				WHERE s.id = ${session.id} AND s."userId" = ${session.user.id}
					AND s."expiresAt" > clock_timestamp() AND u."emailVerified" = true
				FOR SHARE OF s, u`
			if (authSessions.length !== 1) throw new AccessDeniedError()
		}
		await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${session.user.id}::uuid FOR SHARE`
		const user = await tx.user.findUniqueOrThrow({ where: { id: session.user.id } })
		if (user.closedAt || !hasRequiredIdentity(user)) throw new AccessDeniedError()
		let memberships: AccessContext['memberships'] = []
		if (session.activeVendorId) {
			await tx.$queryRaw`SELECT id FROM "vendor_memberships" WHERE "user_id" = ${session.user.id}::uuid AND "vendor_id" = ${session.activeVendorId}::uuid FOR SHARE`
			const membership = await tx.vendorMembership.findUnique({
				where: { userId_vendorId: { userId: session.user.id, vendorId: session.activeVendorId } },
				include: { vendor: { include: { locations: true } }, staff: true },
			})
			if (
				!membership ||
				membership.revokedAt ||
				membership.role !== session.activeRole ||
				membership.vendor.workspaceId !== session.workspaceId ||
				membership.vendor.applicationState === 'rejected' ||
				(membership.vendor.applicationState === 'restricted' && !options.allowRestrictedVendor) ||
				!['vendor_owner', 'vendor_staff'].includes(membership.role)
			)
				throw new AccessDeniedError()
			if (membership.staffId && (!membership.staff || membership.staff.vendorId !== membership.vendorId || membership.staff.userId !== session.user.id))
				throw new AccessDeniedError()
			if (membership.locationIds.some((id) => !membership.vendor.locations.some((location) => location.id === id))) throw new AccessDeniedError()
			memberships = [
				{
					vendorId: membership.vendorId,
					role: membership.role as 'vendor_owner' | 'vendor_staff',
					locationIds: membership.locationIds,
					active: true,
					goodsFulfillmentEnabled: membership.goodsFulfillmentEnabled,
				},
			]
		} else if (session.activeRole) throw new AccessDeniedError()
		await tx.$queryRaw`SELECT user_id FROM "platform_reviewer_grants" WHERE user_id = ${session.user.id}::uuid FOR SHARE`
		const reviewerGrant = await tx.platformReviewerGrant.findUnique({ where: { userId: session.user.id } })
		const workspace = reviewerGrant?.revokedAt === null ? await tx.workspace.findUnique({ where: { id: session.workspaceId } }) : null
		const capabilities = ['platform:foundation:read', 'platform:foundation:write']
		if (reviewerGrant?.revokedAt === null && workspace?.kind === 'real') capabilities.push('platform:vendor:review')
		await tx.$queryRaw`SELECT id FROM platform_finance_grants WHERE user_id=${session.user.id}::uuid AND workspace_id=${session.workspaceId}::uuid FOR SHARE`
		const financeGrant = await tx.platformFinanceGrant.findUnique({
			where: { userId_workspaceId: { userId: session.user.id, workspaceId: session.workspaceId } },
		})
		if (
			financeGrant &&
			!financeGrant.revokedAt &&
			financeGrant.expiresAt > new Date() &&
			!session.activeVendorId &&
			(await tx.workspace.findFirst({ where: { id: session.workspaceId, kind: 'real' } })) &&
			!(await tx.vendorMembership.findFirst({ where: { userId: session.user.id, revokedAt: null } }))
		)
			capabilities.push('platform:finance:configure')
		await tx.$queryRaw`SELECT id FROM goods_cancellation_grants WHERE user_id = ${session.user.id}::uuid AND workspace_id = ${session.workspaceId}::uuid FOR SHARE`
		const goodsOrderAuthorities = await tx.goodsCancellationGrant.findMany({
			where: {
				userId: session.user.id,
				workspaceId: session.workspaceId,
				role: 'platform_finance',
				revokedAt: null,
				expiresAt: { gt: new Date() },
				order: { purchase: { customerId: { not: session.user.id } }, vendor: { memberships: { none: { userId: session.user.id, revokedAt: null } } } },
			},
			select: { orderId: true, expiresAt: true },
		})
		return AccessContextSchema.parse({
			actor: { kind: 'user', userId: session.user.id },
			workspaceId: session.workspaceId,
			activeVendorId: session.activeVendorId,
			memberships,
			locationIds: memberships[0]?.locationIds ?? [],
			capabilities,
			goodsOrderAuthorities: goodsOrderAuthorities.map((grant) => ({
				orderId: grant.orderId,
				permission: 'cancel',
				expiresAt: grant.expiresAt.toISOString(),
			})),
			session: {
				id: session.id,
				expiresAt: session.expiresAt.toISOString(),
				revokedAt: null,
				mfaVerifiedAt: session.mfaVerifiedAt?.toISOString() ?? null,
				recentAuthAt: session.recentAuthAt?.toISOString() ?? null,
			},
		})
	}

	private actorId(context: AccessContext) {
		return context.actor.userId
	}

	private async vendorForWrite(tx: Transaction, context: AccessContext) {
		if (
			!context.activeVendorId ||
			!context.memberships.some((membership) => membership.active && membership.vendorId === context.activeVendorId && membership.role === 'vendor_owner')
		)
			throw new AccessDeniedError()
		const vendor = await tx.vendor.findUnique({ where: { id: context.activeVendorId } })
		if (!vendor || vendor.workspaceId !== context.workspaceId || ['rejected', 'restricted'].includes(vendor.applicationState)) throw new AccessDeniedError()
		return vendor
	}

	private async requireOwnedListing(tx: Transaction, listingId: string, vendorId: string) {
		const listing = await tx.listing.findFirst({ where: { id: listingId, vendorId }, select: { id: true } })
		if (!listing) throw new AccessDeniedError()
	}

	private async requireInventoryItem(tx: Transaction, context: AccessContext, locationId: string, listingId: string, sku?: string) {
		if (!context.activeVendorId) throw new AccessDeniedError()
		const location = await tx.location.findFirst({
			where: { id: locationId, vendorId: context.activeVendorId, vendor: { workspaceId: context.workspaceId } },
			select: { id: true, vendorId: true, vendor: { select: { workspaceId: true } } },
		})
		if (!location) throw new AccessDeniedError()
		assertScope(context, { workspaceId: location.vendor.workspaceId, vendorId: location.vendorId, locationId: location.id })
		const listing = await tx.listing.findFirst({
			where: { id: listingId, vendorId: location.vendorId, kind: 'product' },
			include: { variants: { select: { id: true, sku: true } } },
		})
		if (!listing) throw new AccessDeniedError()
		const variant = sku ? listing.variants.find((candidate) => candidate.sku === sku) : undefined
		if (listing.variants.length ? !variant : Boolean(sku)) throw new AccessDeniedError()
		return { location, listing, variant }
	}

	private async requireInventorySkuBalancePreserved(tx: Transaction, listingId: string, nextSkus: string[]) {
		const balances = await tx.inventoryMovement.groupBy({
			by: ['sku'],
			where: { listingId },
			_sum: { onHandDelta: true, reservedDelta: true },
		})
		const nextSkuSet = new Set(nextSkus)
		for (const balance of balances) {
			const onHand = balance._sum.onHandDelta ?? 0
			const reserved = balance._sum.reservedDelta ?? 0
			if ((onHand !== 0 || reserved !== 0) && (balance.sku === null ? nextSkuSet.size > 0 : !nextSkuSet.has(balance.sku)))
				throw new AccessDeniedError('Product variants with remaining stock cannot be removed or converted.')
		}
	}

	private listingResult(listing: {
		id: string
		kind: string
		category: string
		title: string
		description: string
		priceCents: number | null
		durationMinutes: number | null
		state: string
		version: number
		variants?: Array<{ sku: string; label: string; priceCents: number }>
		media?: Array<{
			id: string
			kind: string
			description: string | null
			captionText: string | null
			outputWidth: number | null
			outputHeight: number | null
		}>
	}) {
		const video = listing.media?.find((media) => media.kind === 'short_video')
		return ListingCommandResultSchema.parse({
			id: listing.id,
			kind: listing.kind,
			category: listing.category,
			title: listing.title,
			description: listing.description,
			priceCents: listing.priceCents ?? undefined,
			durationMinutes: listing.durationMinutes ?? undefined,
			...(listing.variants?.length
				? { variants: listing.variants.map((variant) => ({ sku: variant.sku, label: variant.label, priceCents: variant.priceCents })) }
				: {}),
			state: listing.state,
			version: listing.version,
			...(video
				? {
						shortVideo: {
							id: video.id,
							description: video.description,
							hasCaptions: Boolean(video.captionText),
						},
					}
				: {}),
			images: (listing.media ?? []).flatMap((media) =>
				media.kind === 'listing_image' && media.description && media.outputWidth && media.outputHeight
					? [{ id: media.id, alt: media.description, width: media.outputWidth, height: media.outputHeight }]
					: [],
			),
			replayed: false,
		})
	}

	private listingSearchPrice(listing: { priceCents: number | null; variants?: Array<{ priceCents: number }> }) {
		if (listing.priceCents !== null) return listing.priceCents
		if (!listing.variants?.length) return null
		return Math.min(...listing.variants.map((variant) => variant.priceCents))
	}

	private publicListingResult(listing: {
		id: string
		kind: string
		category: string
		title: string
		description: string
		priceCents: number | null
		durationMinutes: number | null
		state: string
		version: number
		variants?: Array<{ sku: string; label: string; priceCents: number }>
		media?: Array<{
			id: string
			kind: string
			description: string | null
			captionText: string | null
			outputWidth: number | null
			outputHeight: number | null
		}>
		vendor: { id: string; publicSlug: string | null; displayName: string | null }
	}) {
		if (!listing.vendor.publicSlug || !listing.vendor.displayName) throw new AccessDeniedError()
		return PublicListingSummarySchema.parse({
			...this.listingResult(listing),
			vendor: { id: listing.vendor.id, slug: listing.vendor.publicSlug, displayName: listing.vendor.displayName },
		})
	}

	private catalogEvent(
		context: AccessContext,
		type: Extract<
			DomainEvent['type'],
			| 'VendorApplicationSubmitted'
			| 'VendorApplicationReviewed'
			| 'ListingSubmittedForReview'
			| 'ListingRevised'
			| 'ListingPublished'
			| 'ListingUnpublished'
			| 'StorefrontUpdated'
			| 'MediaProcessed'
			| 'MediaQuarantined'
			| 'MediaReviewed'
			| 'CatalogImportCommitted'
			| 'StockMoved'
		>,
		aggregateId: string,
		version: number,
		idempotencyKey: string | null,
		payload: Record<string, unknown>,
	): DomainEvent {
		const id = randomUUID()
		return {
			eventId: id,
			type,
			aggregateId,
			aggregateVersion: version,
			workspaceId: context.workspaceId,
			causationId: id,
			correlationId: id,
			idempotencyKey,
			occurredAt: new Date().toISOString(),
			schemaVersion: 1,
			payload,
		}
	}

	private mediaSystemEvent(
		workspaceId: string,
		type: Extract<DomainEvent['type'], 'MediaProcessed' | 'MediaRejected'>,
		mediaId: string,
		version: number,
		payload: Record<string, unknown>,
	): DomainEvent {
		const id = randomUUID()
		return {
			eventId: id,
			type,
			aggregateId: mediaId,
			aggregateVersion: version,
			workspaceId,
			causationId: id,
			correlationId: id,
			idempotencyKey: null,
			occurredAt: new Date().toISOString(),
			schemaVersion: 1,
			payload,
		}
	}

	private async replayOrCreate<T>(
		tx: Transaction,
		context: AccessContext,
		key: string,
		method: string,
		request: unknown,
		create: () => Promise<T>,
	): Promise<{ outcome: T; replayed: boolean }> {
		const scopeHash = stableHash({ actorId: this.actorId(context), workspaceId: context.workspaceId, vendorId: context.activeVendorId })
		const requestHash = stableHash(request)
		const where = { key_scopeHash_method: { key, scopeHash, method } }
		const prior = await tx.idempotencyRecord.findUnique({ where })
		if (prior) {
			if (prior.requestHash !== requestHash) throw new IdempotencyConflictError()
			return { outcome: prior.outcome as T, replayed: true }
		}
		const outcome = await create()
		await tx.idempotencyRecord.create({
			data: { key, scopeHash, method, workspaceId: context.workspaceId, requestHash, outcome: json(outcome), expiresAt: new Date(Date.now() + 86400000) },
		})
		return { outcome, replayed: false }
	}

	private customerId(context: AccessContext) {
		if (context.actor.kind !== 'user') throw new AccessDeniedError()
		return context.actor.userId
	}

	private realtimeEvent(
		record: { id: string; eventId: string; type: string; payload: Prisma.JsonValue; occurredAt: Date },
		workspaceId: string,
	): RealtimeFoundationEvent {
		const event = DomainEventSchema.parse(record.payload)
		if (event.eventId !== record.eventId || event.type !== record.type || event.workspaceId !== workspaceId) throw new AccessDeniedError()
		return RealtimeFoundationEventSchema.parse({
			eventId: event.eventId,
			type: event.type,
			schemaVersion: event.schemaVersion,
			cursor: record.id,
			occurredAt: record.occurredAt.toISOString(),
			scope: { workspaceId },
			payload: {},
		})
	}

	private event(context: AccessContext, commandId: string, key: string, marker: string): DomainEvent {
		return {
			eventId: randomUUID(),
			type: 'FoundationCommandAccepted',
			aggregateId: commandId,
			aggregateVersion: 1,
			workspaceId: context.workspaceId,
			causationId: commandId,
			correlationId: commandId,
			idempotencyKey: key,
			occurredAt: new Date().toISOString(),
			schemaVersion: 1,
			payload: { marker },
		}
	}

	private enqueue(tx: Transaction, event: DomainEvent) {
		return tx.outboxEvent.create({
			data: { eventId: event.eventId, workspaceId: event.workspaceId, type: event.type, payload: json(event), occurredAt: new Date(event.occurredAt) },
		})
	}

	private async acceptAuditMarkerForMethod(
		sessionId: string | undefined,
		keyInput: string | undefined,
		input: unknown,
		method: string,
		requireElevatedSession: boolean,
	) {
		const command = AuditMarkerCommandSchema.parse(input)
		const key = IdempotencyKeySchema.parse(keyInput)
		return this.db.$transaction(async (tx) => {
			const context = await this.derive(tx, sessionId)
			if (requireElevatedSession) assertElevatedSession(context)
			if (command.scope) assertScope(context, command.scope)
			const actorId = context.actor.userId
			const scopeHash = stableHash({ actorId, workspaceId: context.workspaceId, vendorId: context.activeVendorId })
			const requestHash = stableHash(command)
			const where = { key_scopeHash_method: { key, scopeHash, method } }
			const prior = await tx.idempotencyRecord.findUnique({ where })
			if (prior) {
				if (prior.requestHash !== requestHash) throw new IdempotencyConflictError()
				return { ...(prior.outcome as { commandId: string; status: 'accepted'; marker: string }), replayed: true }
			}
			const commandId = randomUUID()
			const outcome = { commandId, status: 'accepted' as const, marker: command.marker }
			await tx.auditLog.create({
				data: {
					workspaceId: context.workspaceId,
					actorId,
					action: 'foundation.audit-marker',
					correlationId: commandId,
					metadata: json({ marker: command.marker }),
				},
			})
			await this.enqueue(tx, this.event(context, commandId, key, command.marker))
			await tx.idempotencyRecord.create({
				data: { key, scopeHash, method, workspaceId: context.workspaceId, requestHash, outcome, expiresAt: new Date(Date.now() + 86400000) },
			})
			return { ...outcome, replayed: false }
		})
	}
}

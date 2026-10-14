import {
	AnalyticsMetricSchema,
	AnalyticsQuerySchema,
	AnalyticsSummarySchema,
	type DomainEvent,
	DomainEventSchema,
	GoodsQuoteSnapshotSchema,
	MixedQuoteSnapshotSchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma } from '../../generated/prisma/index.js'
import { AccessDeniedError } from './access.js'
import { engagementLock, engagementOwner } from './engagement-authority.js'
import { type GoodsDependencies } from './goods-support.js'
type Tx = Prisma.TransactionClient
type Metric = z.infer<typeof AnalyticsMetricSchema>
/** Advisory projection only: no identity, device/session, raw search, message or provider data. */
export class FirstPartyAnalytics {
	constructor(private readonly deps: GoodsDependencies) {}
	private async facts(tx: Tx, e: DomainEvent): Promise<Array<{ vendorId: string; kind: Metric; identity?: string }>> {
		const result: Array<{ vendorId: string; kind: Metric; identity?: string }> = []
		const add = (vendorId: string, kind: Metric, identity?: string) => result.push({ vendorId, kind, identity })
		if (e.type === 'VendorFollowChanged') {
			const v = await tx.vendor.findUnique({ where: { id: e.aggregateId } })
			if (v) add(v.id, e.payload['following'] === true ? 'vendor_followed' : 'vendor_unfollowed')
		} else if (['SavedListingChanged', 'StockMoved', 'ListingPublished'].includes(e.type)) {
			const l = await tx.listing.findUnique({ where: { id: e.aggregateId } })
			if (l)
				add(
					l.vendorId,
					e.type === 'SavedListingChanged'
						? e.payload['saved'] === true
							? 'listing_saved'
							: 'listing_removed'
						: e.type === 'StockMoved'
							? 'stock_moved'
							: 'listing_published',
				)
		} else if (e.type === 'MixedCheckoutQuoteCreated') {
			const q = await tx.mixedCheckoutQuote.findUnique({ where: { id: e.aggregateId } })
			if (q) {
				const snapshot = MixedQuoteSnapshotSchema.parse(q.snapshot)
				if (!snapshot.conflicts.length && snapshot.total) {
					for (const g of snapshot.goods) add(g.group.vendorId, 'goods_quoted')
					for (const b of snapshot.bookings) add(b.snapshot.vendorId, 'booking_quoted')
				}
			}
		} else if (e.type === 'MixedCheckoutHoldCreated') {
			const h = await tx.mixedCheckoutHold.findUnique({
				where: { id: e.aggregateId },
				include: { goodsProjection: true, stockLines: true, bookingIntents: { include: { bookingProjection: true } } },
			})
			if (h) {
				for (const l of h.stockLines) add(l.vendorId, 'goods_held', `MixedGoodsHold:${h.id}:1`)
				for (const b of h.bookingIntents) add(b.vendorId, 'booking_held', `MixedBookingIntent:${b.id}:1`)
			}
		} else if (e.type === 'MixedPurchaseCommitted') {
			const p = await tx.mixedPurchase.findUnique({ where: { id: e.aggregateId }, include: { goods: { include: { orders: true } } } })
			if (p?.goods) for (const o of p.goods.orders) add(o.vendorId, 'goods_purchased', `GoodsPurchaseCommitted:${p.goods.id}:1`)
		} else if (e.type === 'BookingHoldCreated') {
			const b = await tx.bookingHold.findUnique({ where: { id: e.aggregateId } })
			if (b) add(b.vendorId, 'booking_held', b.mixedIntentId ? `MixedBookingIntent:${b.mixedIntentId}:1` : undefined)
		} else if (e.type === 'GoodsQuoteCreated') {
			const q = await tx.goodsQuote.findUnique({ where: { id: e.aggregateId } })
			if (q) for (const group of GoodsQuoteSnapshotSchema.parse(q.snapshot).groups) add(group.vendorId, 'goods_quoted')
		} else if (e.type === 'HoldCreated') {
			const h = await tx.goodsHold.findUnique({ where: { id: e.aggregateId }, include: { lines: true } })
			if (h) for (const l of h.lines) add(l.vendorId, 'goods_held', h.mixedHoldId ? `MixedGoodsHold:${h.mixedHoldId}:1` : undefined)
		} else if (e.type === 'GoodsPurchaseCommitted') {
			const p = await tx.goodsPurchase.findUnique({ where: { id: e.aggregateId }, include: { orders: true } })
			if (p) for (const o of p.orders) add(o.vendorId, 'goods_purchased')
		} else if (
			['GoodsOrderCancelled', 'GoodsOrderPartiallyCancelled', 'GoodsPickupCollected', 'GoodsDeliveryMilestoneRecorded', 'GoodsReturnRecorded'].includes(
				e.type,
			)
		) {
			const f = await tx.goodsFulfillment.findUnique({ where: { id: e.aggregateId } }),
				ret =
					e.type === 'GoodsReturnRecorded'
						? await tx.goodsReturnCase.findUnique({ where: { id: e.aggregateId }, include: { orderLine: true } })
						: null
			const id = typeof e.payload['orderId'] === 'string' ? e.payload['orderId'] : (f?.orderId ?? ret?.orderLine.orderId ?? e.aggregateId)
			const o = await tx.goodsVendorOrder.findUnique({ where: { id } })
			if (o) {
				const kind: Metric =
					e.type === 'GoodsPickupCollected'
						? 'goods_collected'
						: e.type === 'GoodsDeliveryMilestoneRecorded'
							? 'goods_delivered'
							: e.type === 'GoodsReturnRecorded'
								? 'goods_returned'
								: 'goods_cancelled'
				// Delivery is complete only at the authoritative terminal milestone, never preparation/retry.
				const delivered = e.payload['state'] === 'delivered'
				if ((e.type !== 'GoodsDeliveryMilestoneRecorded' || delivered) && (e.type !== 'GoodsReturnRecorded' || e.payload['action'] === 'receive'))
					add(o.vendorId, kind)
			}
		} else if (['BookingConfirmed', 'BookingCancelled', 'BookingCompleted', 'BookingNoShowFinal'].includes(e.type)) {
			const b = await tx.booking.findUnique({ where: { id: e.aggregateId }, include: { hold: true } })
			if (b)
				add(
					b.hold.vendorId,
					e.type === 'BookingConfirmed'
						? 'booking_confirmed'
						: e.type === 'BookingCancelled'
							? 'booking_cancelled'
							: e.type === 'BookingCompleted'
								? 'booking_completed'
								: 'booking_no_show',
				)
		}
		return result
	}
	async project() {
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const rows = await tx.$queryRaw<
				Array<{ payload: Prisma.JsonValue }>
			>`SELECT e.payload FROM outbox_events e JOIN workspaces w ON w.id=e.workspace_id AND w.kind='real' LEFT JOIN analytics_projections p ON p.event_id=e.event_id WHERE p.event_id IS NULL ORDER BY e.occurred_at,e.id LIMIT 100`
			for (const r of rows) {
				const e = DomainEventSchema.parse(r.payload),
					day = new Date(e.occurredAt.slice(0, 10) + 'T00:00:00Z')
				for (const f of await this.facts(tx, e)) {
					const v = await tx.vendor.findFirst({ where: { id: f.vendorId, workspace: { kind: 'real' } } })
					if (v)
						await tx.analyticsEvent.upsert({
							where: { factKey: `${f.identity ?? `${e.type}:${e.aggregateId}:${e.aggregateVersion}`}:${f.vendorId}:${f.kind}` },
							create: {
								factKey: `${f.identity ?? `${e.type}:${e.aggregateId}:${e.aggregateVersion}`}:${f.vendorId}:${f.kind}`,
								eventId: e.eventId,
								vendorId: f.vendorId,
								kind: f.kind,
								day,
							},
							update: {},
						})
				}
				await tx.analyticsProjection.create({ data: { eventId: e.eventId } })
			}
			return { projected: rows.length }
		})
	}
	private async summary(tx: Tx, vendorIds: string[], days: number) {
		const now = this.deps.now(),
			today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
			from = new Date(today - (days - 1) * 86400000),
			until = new Date(today + 86400000)
		const groups = await tx.analyticsEvent.groupBy({
			by: ['day', 'kind'],
			where: { vendorId: { in: vendorIds }, day: { gte: from, lt: until } },
			_count: { _all: true },
			orderBy: [{ day: 'asc' }, { kind: 'asc' }],
		})
		return AnalyticsSummarySchema.parse({
			days,
			metrics: groups.map((g) => ({ day: g.day.toISOString().slice(0, 10), kind: g.kind, count: g._count._all })),
		})
	}
	async vendor(s: string | undefined, idInput: string, query: unknown) {
		const id = z.string().uuid().parse(idInput),
			q = AnalyticsQuerySchema.parse(query)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s, { allowRestrictedVendor: true }),
				v = await tx.vendor.findUnique({ where: { id } })
			if (!v || !engagementOwner(c, id, v.workspaceId)) throw new AccessDeniedError()
			return this.summary(tx, [id], q.days)
		})
	}
	async platform(s: string | undefined, query: unknown) {
		const q = AnalyticsQuerySchema.parse(query)
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.deps.derive(tx, s)
			if (c.activeVendorId || !c.capabilities.includes('platform:vendor:review')) throw new AccessDeniedError()
			const vendors = await tx.vendor.findMany({ where: { workspaceId: c.workspaceId }, select: { id: true } })
			return this.summary(
				tx,
				vendors.map((v) => v.id),
				q.days,
			)
		})
	}
}

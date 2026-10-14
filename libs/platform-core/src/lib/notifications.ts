import { type DomainEvent, DomainEventSchema, NotificationCommandSchema, NotificationHistorySchema, NotificationPreferenceUpdateSchema } from 'contracts'
import { z } from 'zod'

import { type Prisma } from '../../generated/prisma/index.js'
import { AccessDeniedError } from './access.js'
import { engagementLock } from './engagement-authority.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies } from './goods-support.js'

/** The provider must deduplicate this stable identity, including uncertain-result retries. */
export interface NotificationProvider {
	send(input: { idempotencyKey: string; email: string; text: string }): Promise<{ reference: string }>
}
export class LocalNotificationSink implements NotificationProvider {
	send(input: { idempotencyKey: string }) {
		return Promise.resolve({ reference: `local-sink:${input.idempotencyKey}` })
	}
}
type Tx = Prisma.TransactionClient
export class Notifications {
	constructor(private readonly deps: GoodsDependencies) {}
	private async scope(tx: Tx, s: string | undefined) {
		return this.deps.derive(tx, s, { allowRestrictedVendor: true })
	}
	async preference(s: string | undefined, input?: unknown) {
		const cmd = input === undefined ? undefined : NotificationPreferenceUpdateSchema.parse(input)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.scope(tx, s),
				where = { userId_workspaceId: { userId: c.actor.userId, workspaceId: c.workspaceId } }
			if (!cmd) {
				const r = await tx.notificationPreference.findUnique({ where })
				return { emailOptIn: r?.emailOptIn ?? false, updatesOptIn: r?.updatesOptIn ?? false }
			}
			const r = await tx.notificationPreference.upsert({ where, create: { ...where.userId_workspaceId, ...cmd }, update: cmd })
			await goodsAudit(tx, c.workspaceId, c.actor.userId, 'notification.preference', cmd)
			// Withdrawal suppresses queued optional messages immediately and prevents email retries.
			if (!cmd.emailOptIn || !cmd.updatesOptIn)
				await tx.notification.updateMany({
					where: {
						userId: c.actor.userId,
						workspaceId: c.workspaceId,
						state: { in: ['pending', 'failed'] },
						...(!cmd.emailOptIn ? {} : { optional: true }),
					},
					data: { state: 'suppressed' },
				})
			return NotificationPreferenceUpdateSchema.parse({ emailOptIn: r.emailOptIn, updatesOptIn: r.updatesOptIn })
		})
	}
	async history(s: string | undefined) {
		return this.deps.db.$transaction(async (tx) => {
			const c = await this.scope(tx, s)
			const rows = await tx.notification.findMany({
				where: { userId: c.actor.userId, workspaceId: c.workspaceId },
				orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
				take: 100,
				include: { deliveries: { orderBy: { attempt: 'asc' } } },
			})
			return NotificationHistorySchema.parse({
				notifications: rows.map((r) => ({
					...r,
					seenAt: r.seenAt?.toISOString() ?? null,
					deliveryTarget: r.providerReference ? (r.providerReference.startsWith('local-sink:') ? 'local_sink' : 'provider') : null,
					createdAt: r.createdAt.toISOString(),
					deliveries: r.deliveries.map((d) => ({ ...d, occurredAt: d.occurredAt.toISOString() })),
				})),
			})
		})
	}
	async command(s: string | undefined, idInput: string, input: unknown) {
		const id = z.string().uuid().parse(idInput),
			cmd = NotificationCommandSchema.parse(input)
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const c = await this.scope(tx, s),
				r = await tx.notification.findFirst({ where: { id, userId: c.actor.userId, workspaceId: c.workspaceId } })
			if (!r) throw new AccessDeniedError()
			if (cmd.action === 'seen') await tx.notification.update({ where: { id }, data: { seenAt: r.seenAt ?? this.deps.now() } })
			else {
				const p = await tx.notificationPreference.findUnique({ where: { userId_workspaceId: { userId: r.userId, workspaceId: r.workspaceId } } })
				if (!p?.emailOptIn || (r.optional && !p.updatesOptIn))
					throw new GoodsCheckoutConflictError('Enable the notification preference before retrying.')
				if (r.state === 'failed' && r.attempts < 3)
					await tx.notification.update({ where: { id }, data: { state: 'pending', availableAt: this.deps.now() } })
				else if (r.state !== 'pending') throw new GoodsCheckoutConflictError('This delivery cannot be retried. Open the related record.')
			}
			await goodsAudit(tx, c.workspaceId, c.actor.userId, 'notification.' + cmd.action, { notificationId: id })
			return { id, action: cmd.action }
		})
	}
	private async recipients(tx: Tx, e: DomainEvent) {
		const out: Array<{ userId: string; workspaceId: string; optional: boolean }> = []
		const owners = async (vendorId: string) => {
			const v = await tx.vendor.findUnique({ where: { id: vendorId } })
			if (v)
				for (const m of await tx.vendorMembership.findMany({ where: { vendorId, role: 'vendor_owner', revokedAt: null } }))
					out.push({ userId: m.userId, workspaceId: v.workspaceId, optional: false })
		}
		if (e.type === 'InquiryRecorded') {
			const r = await tx.offeringInquiry.findUnique({ where: { id: e.aggregateId } })
			const ev = r ? await tx.inquiryEvent.findUnique({ where: { inquiryId_version: { inquiryId: r.id, version: e.aggregateVersion } } }) : null
			if (r && ev && ['open', 'message', 'moderate', 'resolve_appeal'].includes(ev.action)) {
				if (ev.actorId !== r.customerId) out.push({ userId: r.customerId, workspaceId: r.customerWorkspaceId, optional: false })
				if (ev.actorRole !== 'vendor') await owners(r.vendorId)
			}
		} else if (e.type === 'VendorUpdateRecorded') {
			const r = await tx.vendorUpdate.findUnique({ where: { id: e.aggregateId } })
			const ev = r ? await tx.vendorUpdateEvent.findUnique({ where: { updateId_version: { updateId: r.id, version: e.aggregateVersion } } }) : null
			if (r?.state === 'published' && ev?.decision === 'publish')
				for (const f of await tx.vendorFollow.findMany({ where: { vendorId: r.vendorId } })) {
					const pref = await tx.notificationPreference.findMany({
						where: {
							userId: f.userId,
							workspaceId: (await tx.vendor.findUniqueOrThrow({ where: { id: r.vendorId } })).workspaceId,
							updatesOptIn: true,
							updatedAt: { lte: new Date(e.occurredAt) },
						},
					})
					for (const p of pref) out.push({ userId: f.userId, workspaceId: p.workspaceId, optional: true })
				}
		} else if (e.type.startsWith('Booking') && !e.type.includes('Hold') && !e.type.includes('Quote')) {
			const r = await tx.booking.findUnique({ where: { id: e.aggregateId }, include: { hold: true } })
			if (r) {
				out.push({ userId: r.hold.customerId, workspaceId: r.hold.workspaceId, optional: false })
				await owners(r.hold.vendorId)
			}
		} else if (e.type === 'GoodsPurchaseCommitted') {
			const r = await tx.goodsPurchase.findUnique({ where: { id: e.aggregateId }, include: { orders: true } })
			if (r) {
				out.push({ userId: r.customerId, workspaceId: r.workspaceId, optional: false })
				for (const o of r.orders) await owners(o.vendorId)
			}
		} else if (e.type === 'MixedPurchaseCommitted') {
			const r = await tx.mixedPurchase.findUnique({
				where: { id: e.aggregateId },
				include: { goods: { include: { orders: true } }, bookings: { include: { hold: true } } },
			})
			if (r) {
				out.push({ userId: r.customerId, workspaceId: r.workspaceId, optional: false })
				for (const o of r.goods?.orders ?? []) await owners(o.vendorId)
				for (const b of r.bookings) await owners(b.hold.vendorId)
			}
		} else if (e.type === 'ReviewRecorded') {
			const r = await tx.verifiedReview.findUnique({ where: { id: e.aggregateId } })
			if (r) out.push({ userId: r.customerId, workspaceId: r.customerWorkspaceId, optional: false })
		} else if (e.type.startsWith('Goods')) {
			const f = await tx.goodsFulfillment.findUnique({ where: { id: e.aggregateId } }),
				ret =
					e.type === 'GoodsReturnRecorded'
						? await tx.goodsReturnCase.findUnique({ where: { id: e.aggregateId }, include: { orderLine: true } })
						: null
			const id = typeof e.payload['orderId'] === 'string' ? e.payload['orderId'] : (f?.orderId ?? ret?.orderLine.orderId ?? e.aggregateId)
			const r = await tx.goodsVendorOrder.findUnique({ where: { id }, include: { purchase: true } })
			if (r) {
				out.push({ userId: r.purchase.customerId, workspaceId: r.purchase.workspaceId, optional: false })
				await owners(r.vendorId)
			}
		} else if (e.type === 'SupportCaseRecorded') {
			const r = await tx.supportCase.findUnique({ where: { id: e.aggregateId } })
			if (r) {
				out.push({ userId: r.customerId, workspaceId: r.customerWorkspaceId, optional: false })
				await owners(r.vendorId)
			}
		} else if (e.type === 'TrustDecisionRecorded') await owners(e.aggregateId)
		return out
	}
	/** Independent durable projection: channel errors cannot block source outbox/realtime acknowledgement. */
	async project() {
		return this.deps.db.$transaction(async (tx) => {
			await engagementLock(tx)
			const rows = await tx.$queryRaw<
				Array<{ payload: Prisma.JsonValue }>
			>`SELECT e.payload FROM outbox_events e JOIN workspaces w ON w.id=e.workspace_id AND w.kind='real' LEFT JOIN notification_projections p ON p.event_id=e.event_id WHERE p.event_id IS NULL ORDER BY e.occurred_at,e.id LIMIT 100`
			for (const row of rows) {
				const e = DomainEventSchema.parse(row.payload)
				for (const r of await this.recipients(tx, e)) {
					if (await tx.user.findFirst({ where: { id: r.userId, closedAt: { not: null } } })) continue
					const p = await tx.notificationPreference.findUnique({ where: { userId_workspaceId: { userId: r.userId, workspaceId: r.workspaceId } } })
					await tx.notification.upsert({
						where: { eventId_userId_workspaceId: { eventId: e.eventId, userId: r.userId, workspaceId: r.workspaceId } },
						create: {
							eventId: e.eventId,
							...r,
							kind: e.type,
							resourceId: e.aggregateId,
							state: p?.emailOptIn && p.updatedAt <= new Date(e.occurredAt) ? 'pending' : 'suppressed',
							createdAt: new Date(e.occurredAt),
						},
						update: {},
					})
				}
				await tx.notificationProjection.create({ data: { eventId: e.eventId } })
			}
			return { projected: rows.length }
		})
	}
	async deliver(provider?: NotificationProvider) {
		return this.deps.db.$transaction(
			async (tx) => {
				await engagementLock(tx)
				const r = await tx.notification.findFirst({
					where: { state: { in: ['pending', 'failed'] }, availableAt: { lte: this.deps.now() }, attempts: { lt: 3 } },
					orderBy: { createdAt: 'asc' },
				})
				if (!r) return { processed: false }
				const p = await tx.notificationPreference.findUnique({ where: { userId_workspaceId: { userId: r.userId, workspaceId: r.workspaceId } } })
				let outcome: 'accepted' | 'failed' | 'suppressed' = 'suppressed',
					reference: string | undefined
				const u = await tx.user.findUniqueOrThrow({ where: { id: r.userId } })
				if (!u.closedAt && p?.emailOptIn && (!r.optional || p.updatesOptIn)) {
					outcome = 'failed'
					try {
						if (!provider) throw new Error('Notification provider unavailable.')
						const result = await provider.send({
							idempotencyKey: r.id,
							email: u.email,
							text: 'Your Junction record has an update. Sign in to view it.',
						})
						reference = result.reference
						outcome = 'accepted'
					} catch {
						/* Unknown results retry under the same provider identity. */
					}
				}
				const attempt = r.attempts + 1
				await tx.notificationDelivery.create({ data: { notificationId: r.id, attempt, outcome, providerReference: reference } })
				await tx.notification.update({
					where: { id: r.id },
					data: { attempts: attempt, state: outcome, providerReference: reference, availableAt: new Date(this.deps.now().getTime() + 60_000) },
				})
				return { processed: true, outcome }
			},
			{ timeout: 15_000 },
		)
	}
}

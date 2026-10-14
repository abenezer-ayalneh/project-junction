import {
	type AccessContext,
	BookingSnapshotSchema,
	CaseOutcomeSchema,
	CaseResolutionCommandSchema,
	CaseTargetSchema,
	GoodsReturnActionCommandSchema,
} from 'contracts'
import { z } from 'zod'

import { type Prisma, type SupportCase } from '../../generated/prisma/index.js'
import { type Bookings } from './bookings.js'
import { type CaseEconomicSource } from './case-operations.js'
import { caseOutcomeFraction, goodsCaseEligibility } from './case-policy.js'
import { type GoodsCancellation } from './goods-cancellation.js'
import { goodsAudit, GoodsCheckoutConflictError, type GoodsDependencies, goodsEmit, goodsJson } from './goods-support.js'
import { GoodsUnitAccounting } from './goods-unit-accounting.js'
import { scaleGoodsRanges, withinGoodsRanges } from './goods-unit-funding.js'
import { proportionFunding } from './mixed-funding.js'
import { type MixedComponentRefunds } from './mixed-refunds.js'
type Tx = Prisma.TransactionClient
type Proposal = z.infer<typeof CaseResolutionCommandSchema> & { action: 'propose' }
const id = z.string().uuid()
const unit = z.object({
	customer: z.number().int().safe().nonnegative(),
	subsidy: z.number().int().safe().nonnegative(),
	commission: z.number().int().safe().nonnegative(),
	vendor: z.number().int().safe().nonnegative(),
})
const part = unit.extend({
	allocationId: id.nullable(),
	additionalCaptureId: id.nullable().optional(),
	offset: z.number().int().nonnegative(),
	quantity: z.number().int().positive(),
	numerator: z.number().int().nonnegative(),
	denominator: z.number().int().positive(),
	unitFunding: unit.optional(),
	kind: z.enum(['goods', 'delivery', 'booking']),
})
const snapshot = z.object({
	kind: z.enum(['goods', 'booking']),
	target: CaseTargetSchema,
	outcome: CaseOutcomeSchema,
	basis: z.string(),
	reason: z.string(),
	currency: z.literal('ETB'),
	policy: z.unknown(),
	funding: z.array(part),
	bindings: z.record(z.string(), z.unknown()),
	paymentId: id.nullable(),
	mixedPaymentId: id.nullable(),
	returnId: id.nullable(),
	returnState: z.string().nullable(),
	stockDisposition: z.enum(['restock', 'damaged', 'quarantine', 'lost']).nullable(),
	existingRefund: id.nullable(),
})
/** This is the owning compensation seam: financial evidence cannot manufacture a handoff or stock receipt. */
export class CaseSourceCompensation implements CaseEconomicSource {
	constructor(
		private readonly deps: GoodsDependencies,
		private readonly mixed: MixedComponentRefunds,
		private readonly cancellation: GoodsCancellation,
		private readonly bookings: Bookings,
	) {}
	async snapshot(tx: Tx, row: SupportCase, command: Proposal) {
		const target = CaseTargetSchema.parse(row.target),
			fraction = caseOutcomeFraction(command.outcome)
		const reservation = await tx.caseReservation.findUniqueOrThrow({ where: { caseId: row.id } })
		const history = await tx.supportCaseEvent.findMany({ where: { caseId: row.id }, orderBy: { version: 'asc' } })
		const considered = history
			.filter((e) => !['proposal', 'approval', 'denial'].includes(e.action))
			.map((e) => ({ version: e.version, action: e.action, actorRole: e.actorRole, evidence: e.payload }))
		if (target.type === 'goods_line') {
			const accounting = new GoodsUnitAccounting(),
				source = await accounting.source(tx, target.lineId)
			const order = await tx.goodsVendorOrder.findUniqueOrThrow({
				where: { id: source.line.orderId },
				include: {
					purchase: true,
					lines: { include: { cancellationLines: true } },
					fulfillment: { include: { handoff: true, delivery: { include: { handoff: true } } } },
					cancellations: { include: { returnCase: true } },
				},
			})
			const returned = row.returnId
				? await tx.goodsReturnCase.findUniqueOrThrow({ where: { id: row.returnId }, include: { events: { orderBy: { version: 'asc' } } } })
				: null
			const existingRefund = returned?.cancellationId
				? (await tx.goodsOrderCancellation.findUniqueOrThrow({ where: { id: returned.cancellationId } })).refundId
				: null
			const handoff = order.fulfillment?.handoff ?? order.fulfillment?.delivery?.handoff
			const sameBasis =
				returned &&
				(returned.reason === command.basis ||
					(command.basis === 'fault' && ['fault', 'wrong_item', 'material_misdescription'].includes(returned.reason)))
			const claimedAt = sameBasis ? returned.createdAt : row.createdAt
			if (command.basis === 'change_of_mind' && command.outcome.kind === 'partial_refund')
				throw new GoodsCheckoutConflictError('Unused change-of-mind returns have no restocking fee. Refund the remaining purchased value in full.')
			if (!['change_of_mind', 'fault', 'wrong_item', 'material_misdescription'].includes(command.basis))
				throw new GoodsCheckoutConflictError('Decision basis does not match goods policy.')
			if (row.kind === 'return' && !returned) throw new GoodsCheckoutConflictError('Return operations require an existing scoped ReturnCase.')
			if (row.kind === 'return' && fraction.numerator > 0 && !existingRefund && returned?.state !== 'inspected')
				throw new GoodsCheckoutConflictError('Receipt and inspection are required before a return refund.')
			let disposition: z.infer<typeof snapshot>['stockDisposition'] = null
			const inspection = returned?.events.find((e) => e.action === 'inspect')
			if (inspection) {
				const event = GoodsReturnActionCommandSchema.parse(inspection.evidence)
				if (event.action === 'inspect') disposition = event.stockDisposition
			}
			const reserved = z.array(z.object({ offset: z.number().int().nonnegative(), quantity: z.number().int().positive() })).parse(reservation.funding)
			const funding: z.infer<typeof snapshot>['funding'] = scaleGoodsRanges(
				withinGoodsRanges(source.ranges, reserved),
				fraction.numerator,
				fraction.denominator,
			).map((p) => ({
				...p,
				allocationId: source.allocation?.id ?? null,
				additionalCaptureId: null,
				kind: 'goods' as const,
			}))
			const fullGroup =
				order.lines.length === 1 &&
				target.quantity === source.snapshot.quantity &&
				command.basis !== 'change_of_mind' &&
				!order.cancellations.some((c) => c.returnCase?.reason === 'change_of_mind')
			if (fullGroup && fraction.numerator > 0 && !existingRefund) {
				const delivery = await accounting.remainingDelivery(tx, order.id)
				if (delivery.customer > 0)
					funding.push({
						...delivery,
						offset: 0,
						quantity: 1,
						numerator: 1,
						denominator: 1,
						unitFunding: { customer: delivery.customer, subsidy: delivery.subsidy, commission: delivery.commission, vendor: delivery.vendor },
						additionalCaptureId: null,
						kind: 'delivery',
					})
			}
			const eligibility =
				(existingRefund && !funding.some((p) => p.customer + p.subsidy > 0)) || command.outcome.kind === 'no_refund'
					? null
					: goodsCaseEligibility({
							policy: row.policySnapshot,
							handoffAt: handoff?.handedOffAt ?? null,
							claimedAt,
							basis: command.basis,
							unused: returned?.unused ?? false,
							lateFaultException: command.lateFaultException,
						})
			const mixedPaymentId = order.purchase.mixedPurchaseId
				? (await tx.mixedPurchase.findUniqueOrThrow({ where: { id: order.purchase.mixedPurchaseId } })).paymentId
				: null
			return snapshot.parse({
				kind: 'goods',
				target,
				outcome: command.outcome,
				basis: command.basis,
				reason: command.reason,
				currency: 'ETB',
				policy: row.policySnapshot,
				funding,
				paymentId: order.purchase.paymentId,
				mixedPaymentId,
				returnId: row.returnId,
				returnState: returned?.state ?? null,
				stockDisposition: disposition,
				existingRefund: existingRefund && !funding.some((p) => p.customer + p.subsidy > 0) ? existingRefund : null,
				bindings: {
					orderId: order.id,
					orderState: order.state,
					returnVersion: returned?.version ?? null,
					handoffAt: handoff?.handedOffAt.toISOString() ?? null,
					claimedAt: claimedAt.toISOString(),
					eligibleUntil: eligibility?.deadline.toISOString() ?? null,
					lateFault: eligibility?.lateFault ?? false,
					logisticsPayer: eligibility?.logisticsPayer ?? returned?.logisticsPayer ?? null,
					considered,
					refundSources:
						source.allocation?.refunds.map((f) => ({
							id: f.id,
							customer: f.customerMinorUnits,
							subsidy: f.subsidyMinorUnits,
							commission: f.commissionMinorUnits,
							vendor: f.vendorMinorUnits,
						})) ?? source.line.legacyUnitRefunds.map((f) => ({ id: f.id, amount: f.amountCents, offset: f.unitIndex, quantity: f.quantity })),
				},
			})
		}
		if (!['booking_contest', 'provider_failure'].includes(command.basis)) throw new GoodsCheckoutConflictError('Decision basis does not match the Booking.')
		const booking = await tx.booking.findUniqueOrThrow({
			where: { id: target.bookingId },
			include: { hold: true, payment: true, attendance: true, amendments: true },
		})
		const original = BookingSnapshotSchema.parse(booking.snapshot)
		if (command.basis === 'provider_failure' && command.outcome.kind !== 'full_refund')
			throw new GoodsCheckoutConflictError('Provider cancellation returns the remaining Booking value in full.')
		const customerEvidence = history.some((e) => e.actorRole === 'customer')
		if (booking.attendance?.contestUntil && !customerEvidence && this.deps.now() < booking.attendance.contestUntil)
			throw new GoodsCheckoutConflictError('The Customer response window is still open.')
		if (command.basis === 'booking_contest' && booking.attendance?.contestUntil && row.createdAt >= booking.attendance.contestUntil)
			throw new GoodsCheckoutConflictError('The original Booking contest window ended before this claim.')
		const values = await this.mixed.remainingBookingValues(tx, booking.id, fraction.numerator, fraction.denominator)
		let funding: z.infer<typeof snapshot>['funding']
		if (values) funding = values.map((v) => ({ ...v, kind: 'booking' as const }))
		else {
			if (!booking.payment) throw new GoodsCheckoutConflictError('Original Booking capture is missing.')
			const total = booking.payment.amountCents + booking.amendments.reduce((s, a) => s + Math.max(0, a.deltaCents), 0)
			const refunded = await tx.bookingRefund.aggregate({ where: { paymentId: booking.payment.id }, _sum: { amountCents: true } })
			const cash = total - (refunded._sum.amountCents ?? 0)
			const vector = proportionFunding({ customer: cash, subsidy: 0, commission: 0, vendor: cash }, fraction.numerator, fraction.denominator)
			funding = [{ allocationId: null, additionalCaptureId: null, offset: 0, quantity: 1, ...fraction, ...vector, kind: 'booking' }]
		}
		return snapshot.parse({
			kind: 'booking',
			target,
			outcome: command.outcome,
			basis: command.basis,
			reason: command.reason,
			currency: 'ETB',
			policy: row.policySnapshot,
			funding,
			paymentId: booking.paymentId,
			mixedPaymentId: booking.mixedPurchaseId ? (await tx.mixedPurchase.findUniqueOrThrow({ where: { id: booking.mixedPurchaseId } })).paymentId : null,
			returnId: null,
			returnState: null,
			stockDisposition: null,
			existingRefund: null,
			bindings: {
				bookingVersion: booking.version,
				bookingState: booking.state,
				originalStart: original.start,
				originalEnd: original.end,
				contestUntil: booking.attendance?.contestUntil?.toISOString() ?? null,
				completedAt: booking.attendance?.completedAt?.toISOString() ?? null,
				noShowReportedAt: booking.attendance?.noShowReportedAt?.toISOString() ?? null,
				considered,
				amendments: booking.amendments.map((a) => ({ id: a.id, delta: a.deltaCents })),
			},
		})
	}
	private async returnDecision(tx: Tx, row: SupportCase, actorId: string, reason: string) {
		if (!row.returnId) return
		const ret = await tx.goodsReturnCase.findUniqueOrThrow({ where: { id: row.returnId } })
		if (['declined', 'resolved_no_refund', 'refund_pending'].includes(ret.state)) return
		const action = ret.state === 'submitted' ? 'decline' : ret.state === 'inspected' ? 'no_refund' : null
		if (!action)
			throw new GoodsCheckoutConflictError('The physical return remains open. Receipt and inspection are required before a final no-refund decision.')
		const updated = await tx.goodsReturnCase.update({
			where: { id: ret.id },
			data: { state: action === 'decline' ? 'declined' : 'resolved_no_refund', version: { increment: 1 } },
		})
		await tx.goodsReturnEvent.create({
			data: {
				returnId: ret.id,
				version: updated.version,
				action,
				actorId,
				evidence: goodsJson({ action, evidence: reason.slice(0, 1000) }),
				occurredAt: this.deps.now(),
			},
		})
	}
	async stage(tx: Tx, row: SupportCase, approvalId: string, input: unknown, context: AccessContext, key: string) {
		const source = snapshot.parse(input),
			now = this.deps.now()
		if (source.existingRefund) {
			const prior = await tx.caseRefund.findUnique({ where: { goodsRefundId: source.existingRefund } })
			const refund = await tx.goodsRefundOperation.findUniqueOrThrow({ where: { id: source.existingRefund } })
			if (prior) {
				if (refund.state !== 'succeeded') throw new GoodsCheckoutConflictError('An existing financial case already tracks this pending refund.')
				return false
			}
			await tx.caseRefund.create({ data: { operationId: approvalId, goodsRefundId: refund.id, createdAt: now } })
			return refund.state === 'pending'
		}
		if (source.outcome.kind === 'no_refund') {
			await this.returnDecision(tx, row, context.actor.userId, source.reason)
			await this.resolveBooking(tx, source)
			return false
		}
		if (
			source.kind === 'goods' &&
			source.target.type === 'goods_line' &&
			source.returnState === 'inspected' &&
			source.returnId &&
			source.stockDisposition
		) {
			const result = await this.cancellation.cancelInTransaction(
				tx,
				context,
				key,
				String(source.bindings['orderId']),
				{
					note: source.reason.slice(0, 500),
					lines: [{ lineId: source.target.lineId, quantity: source.target.quantity, stockDisposition: source.stockDisposition }],
				},
				'platform',
				'return_inspection',
				source.basis !== 'change_of_mind',
				{ returnId: source.returnId, caseApprovalId: approvalId },
			)
			const cancelled = await tx.goodsOrderCancellation.findUniqueOrThrow({ where: { id: result.cancellationId } })
			await tx.caseRefund.create({ data: { operationId: approvalId, goodsRefundId: cancelled.refundId, createdAt: now } })
			const returned = await tx.goodsReturnCase.update({
				where: { id: source.returnId },
				data: { state: 'refund_pending', cancellationId: cancelled.id, version: { increment: 1 } },
			})
			await tx.goodsReturnEvent.create({
				data: {
					returnId: returned.id,
					version: returned.version,
					action: 'refund',
					actorId: context.actor.userId,
					evidence: goodsJson({ action: 'refund', evidence: source.reason.slice(0, 1000) }),
					occurredAt: now,
				},
			})
			return true
		}
		if (
			source.kind === 'booking' &&
			source.target.type === 'booking' &&
			source.basis === 'provider_failure' &&
			['confirmed', 'attendance_pending'].includes(String(source.bindings['bookingState']))
		) {
			await this.bookings.cancelInTransaction(tx, source.target.bookingId, null, true, source.reason, key)
			const refund = await tx.bookingRefund.findUniqueOrThrow({ where: { semanticKey: 'cancellation:' + source.target.bookingId } })
			await tx.caseRefund.create({ data: { operationId: approvalId, bookingRefundId: refund.id, createdAt: now } })
			return true
		}
		await this.resolveBooking(tx, source)
		if (!source.funding.some((p) => p.customer + p.subsidy > 0)) return false
		const amount = source.funding.reduce((s, p) => s + p.customer, 0)
		if (amount > 2147483647) throw new GoodsCheckoutConflictError('Refund amount exceeds the source operation Money limit.')
		let goodsRefundId: string | undefined, bookingRefundId: string | undefined
		if (source.kind === 'goods') {
			const refund = await tx.goodsRefundOperation.create({
				data: {
					paymentId: source.paymentId,
					mixedPaymentId: source.mixedPaymentId,
					semanticKey: 'case:' + approvalId,
					amountCents: amount,
					createdAt: now,
				},
			})
			goodsRefundId = refund.id
			await tx.caseRefund.create({ data: { operationId: approvalId, goodsRefundId, createdAt: now } })
			for (const p of source.funding)
				if (!p.allocationId && source.target.type === 'goods_line')
					await tx.legacyGoodsUnitRefund.create({
						data: {
							refundId: refund.id,
							lineId: source.target.lineId,
							kind: p.kind,
							unitIndex: p.offset,
							quantity: p.quantity,
							amountCents: p.customer,
							createdAt: now,
						},
					})
			if (source.paymentId) {
				const payment = await tx.goodsPaymentAttempt.findUniqueOrThrow({ where: { id: source.paymentId } })
				if (payment.state !== 'refund_pending') await tx.goodsPaymentAttempt.update({ where: { id: payment.id }, data: { state: 'refund_pending' } })
			}
		} else {
			const refund = await tx.bookingRefund.create({
				data: {
					paymentId: source.paymentId,
					mixedPaymentId: source.mixedPaymentId,
					semanticKey: 'case:' + approvalId,
					amountCents: amount,
					createdAt: now,
				},
			})
			bookingRefundId = refund.id
			await tx.caseRefund.create({ data: { operationId: approvalId, bookingRefundId, createdAt: now } })
		}
		for (const p of source.funding)
			if (p.allocationId) await this.mixed.stage(tx, { ...p, allocationId: p.allocationId }, { goodsRefundId, bookingRefundId })
		await goodsAudit(tx, row.vendorWorkspaceId, context.actor.userId, 'case.refund-requested', {
			caseId: row.id,
			approvalId,
			goodsRefundId: goodsRefundId ?? null,
			bookingRefundId: bookingRefundId ?? null,
		})
		await goodsEmit(tx, () => now, row.customerWorkspaceId, 'SupportCaseRecorded', row.id, row.version + 1, key, {
			caseId: row.id,
			approvalId,
			action: 'refund_requested',
		})
		return true
	}
	private async resolveBooking(tx: Tx, source: z.infer<typeof snapshot>) {
		if (source.target.type !== 'booking') return
		const booking = await tx.booking.findUniqueOrThrow({ where: { id: source.target.bookingId } })
		// An economic decision does not manufacture attendance or uphold a disputed Staff report.
		if (booking.state === 'contested') await tx.booking.update({ where: { id: booking.id }, data: { state: 'case_decided', version: { increment: 1 } } })
	}
}

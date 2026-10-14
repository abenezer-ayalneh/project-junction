import { CaseTargetSchema } from 'contracts'

import { type Prisma, type SupportCase } from '../../generated/prisma/index.js'
import { GoodsCheckoutConflictError, goodsJson } from './goods-support.js'
import { GoodsUnitAccounting } from './goods-unit-accounting.js'
import { totalGoodsRange, withinGoodsRanges } from './goods-unit-funding.js'
import { type MixedComponentRefunds } from './mixed-refunds.js'
type Tx = Prisma.TransactionClient
/** Exact reservations are original-source facts; they never reserve inventory or Staff. */
export class CaseReservations {
	constructor(
		private readonly refunds: MixedComponentRefunds,
		private readonly now: () => Date,
	) {}
	async reserve(tx: Tx, row: SupportCase) {
		if (row.kind === 'support') return null
		const prior = await tx.caseReservation.findUnique({ where: { caseId: row.id } })
		if (prior) return prior
		const target = CaseTargetSchema.parse(row.target)
		if (target.type === 'booking') {
			const active = await tx.caseReservation.findMany({
				where: { case: { target: { path: ['bookingId'], equals: target.bookingId }, state: { notIn: ['closed', 'refund_pending'] } } },
				include: { case: true },
			})
			if (
				active.some(
					(r) => CaseTargetSchema.parse(r.case.target).type === 'booking' && (r.case.target as { bookingId?: string }).bookingId === target.bookingId,
				)
			)
				throw new GoodsCheckoutConflictError('This Booking already has an open financial case.')
			const booking = await tx.booking.findUniqueOrThrow({ where: { id: target.bookingId }, include: { payment: true, amendments: true } })
			const allocation = await tx.mixedCommerceAllocation.findUnique({ where: { bookingId: booking.id } })
			const values = await this.refunds.remainingBookingValues(tx, booking.id, 1, 1)
			let funding: unknown = values
			if (!values) {
				if (!booking.payment) throw new GoodsCheckoutConflictError('Original Booking payment is missing.')
				const paid = booking.payment.amountCents + booking.amendments.reduce((sum, a) => sum + Math.max(0, a.deltaCents), 0)
				const refunded = await tx.bookingRefund.aggregate({ where: { paymentId: booking.payment.id }, _sum: { amountCents: true } })
				const remaining = paid - (refunded._sum.amountCents ?? 0)
				if (remaining < 0) throw new GoodsCheckoutConflictError('Booking refunds exceed the captured source.')
				funding = [
					{
						allocationId: null,
						additionalCaptureId: null,
						offset: 0,
						quantity: 1,
						numerator: 1,
						denominator: 1,
						customer: remaining,
						subsidy: 0,
						commission: 0,
						vendor: remaining,
					},
				]
			}
			return tx.caseReservation.create({
				data: { caseId: row.id, allocationId: allocation?.id ?? null, offset: 0, quantity: 1, funding: goodsJson(funding), createdAt: this.now() },
			})
		}
		const linked = row.returnId ? await tx.goodsReturnCase.findUniqueOrThrow({ where: { id: row.returnId } }) : null
		const open = row.returnId
			? await tx.caseReservation.findFirst({
					where: { caseId: { not: row.id }, case: { returnId: row.returnId, state: { not: 'closed' } } },
				})
			: null
		if (row.returnId && open) throw new GoodsCheckoutConflictError('This ReturnCase already has an open financial case.')
		const accounting = new GoodsUnitAccounting()
		let selected: Awaited<ReturnType<GoodsUnitAccounting['select']>>
		if (linked?.state === 'refund_pending') {
			const source = await accounting.source(tx, target.lineId)
			let ranges: { offset: number; quantity: number }[]
			if (linked.unitRanges) ranges = linked.unitRanges as { offset: number; quantity: number }[]
			else {
				const cancellation = await tx.goodsOrderCancellation.findUniqueOrThrow({
					where: { id: linked.cancellationId ?? '' },
					include: { refund: { include: { funding: true, legacyUnits: true } } },
				})
				const funded = cancellation.refund.funding.filter((f) => f.allocationId === source.allocation?.id)
				const legacy = cancellation.refund.legacyUnits.filter((f) => f.lineId === target.lineId && f.kind === 'goods')
				ranges = funded.length
					? funded.map((f) => ({ offset: f.offset, quantity: f.quantity }))
					: legacy.length
						? legacy.map((f) => ({ offset: f.unitIndex, quantity: f.quantity }))
						: [{ offset: 0, quantity: target.quantity }]
			}
			selected = { ...source, selected: withinGoodsRanges(source.ranges, ranges) }
		} else
			selected = await accounting.select(tx, target.lineId, target.quantity, {
				exceptCaseId: row.id,
				...(row.returnId ? { exceptReturnId: row.returnId } : {}),
				...(linked?.unitRanges ? { preferred: linked.unitRanges as { offset: number; quantity: number }[] } : {}),
			})

		const funding = selected.selected.map((range) => ({
			allocationId: selected.allocation?.id ?? null,
			additionalCaptureId: null,
			offset: range.offset,
			quantity: range.quantity,
			numerator: 1,
			denominator: 1,
			unitFunding: range.unit,
			...totalGoodsRange(range),
		}))
		return tx.caseReservation.create({
			data: {
				caseId: row.id,
				allocationId: selected.allocation?.id ?? null,
				offset: selected.selected[0].offset,
				quantity: target.quantity,
				funding: goodsJson(funding),
				createdAt: this.now(),
			},
		})
	}
}

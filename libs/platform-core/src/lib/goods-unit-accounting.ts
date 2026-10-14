import { EconomicAllocationSchema, GoodsQuoteSnapshotSchema } from 'contracts'
import { z } from 'zod'

import { type Prisma } from '../../generated/prisma/index.js'
import { economicUnitSegments } from './finance-allocation.js'
import { GoodsCheckoutConflictError } from './goods-support.js'
import { type GoodsRange, remainingGoodsRanges, selectGoodsRanges, withinGoodsRanges } from './goods-unit-funding.js'
import { type FundingVector } from './mixed-funding.js'

type Tx = Prisma.TransactionClient
const vector = z
	.object({
		customer: z.number().int().safe().nonnegative(),
		subsidy: z.number().int().safe().nonnegative(),
		commission: z.number().int().safe().nonnegative(),
		vendor: z.number().int().safe().nonnegative(),
	})
	.strict()
export class GoodsUnitAccounting {
	async source(tx: Tx, lineId: string) {
		const line = await tx.goodsOrderLine.findUniqueOrThrow({
			where: { id: lineId },
			include: {
				order: { include: { purchase: true } },
				mixedFunding: { include: { refunds: { include: { goodsRefund: { include: { cancellation: true } } } } } },
				cancellationLines: { include: { cancellation: { include: { refund: { include: { legacyUnits: true } } } } } },
				legacyUnitRefunds: { include: { refund: { include: { cancellation: true } } } },
			},
		})
		const snapshot = GoodsQuoteSnapshotSchema.shape.groups.element.shape.lines.element.parse(line.snapshot)
		const allocation = line.mixedFunding
		const original = allocation
			? EconomicAllocationSchema.parse(allocation.snapshot)
			: { quantity: snapshot.quantity, unitSegments: economicUnitSegments(snapshot.quantity, snapshot.unitPriceCents, 0n, 0n, 0n) }
		const physical: GoodsRange[] = [],
			recorded = []
		if (allocation) {
			for (const f of allocation.refunds) {
				const totals: FundingVector = {
					customer: f.customerMinorUnits,
					subsidy: f.subsidyMinorUnits,
					commission: f.commissionMinorUnits,
					vendor: f.vendorMinorUnits,
				}
				recorded.push({ offset: f.offset, quantity: f.quantity, totals, unitFunding: f.unitFunding === null ? null : vector.parse(f.unitFunding) })
				if (f.goodsRefund?.cancellation) physical.push({ offset: f.offset, quantity: f.quantity })
			}
		} else {
			const oldQuantity = line.cancellationLines
				.filter((c) => !c.cancellation.refund.legacyUnits.some((u) => u.kind === 'goods' && u.lineId === line.id))
				.reduce((sum, c) => sum + c.quantity, 0)
			if (oldQuantity) {
				physical.push({ offset: 0, quantity: oldQuantity })
				const cash = oldQuantity * snapshot.unitPriceCents
				recorded.push({ offset: 0, quantity: oldQuantity, totals: { customer: cash, subsidy: 0, commission: 0, vendor: cash }, unitFunding: null })
			}
			for (const f of line.legacyUnitRefunds.filter((f) => f.kind === 'goods')) {
				const cash = f.amountCents / f.quantity
				if (!Number.isInteger(cash)) throw new GoodsCheckoutConflictError('Historical unit cash does not reconcile.')
				recorded.push({
					offset: f.unitIndex,
					quantity: f.quantity,
					totals: { customer: f.amountCents, subsidy: 0, commission: 0, vendor: f.amountCents },
					unitFunding: { customer: cash, subsidy: 0, commission: 0, vendor: cash },
				})
				if (f.refund.cancellation) physical.push({ offset: f.unitIndex, quantity: f.quantity })
			}
		}
		return { line, snapshot, allocation, ranges: remainingGoodsRanges(original, recorded), physical }
	}
	async claimed(tx: Tx, lineId: string, source: Awaited<ReturnType<GoodsUnitAccounting['source']>>, exceptCaseId?: string, exceptReturnId?: string) {
		const claims = await tx.caseReservation.findMany({
			where: {
				case: {
					target: { path: ['lineId'], equals: lineId },
					state: { notIn: ['closed', 'refund_pending'] },
					...(exceptCaseId ? { id: { not: exceptCaseId } } : {}),
				},
			},
			include: { case: true },
		})
		const result: GoodsRange[] = []
		const linked = new Map<string, GoodsRange[]>()
		for (const claim of claims) {
			const ranges = z.array(z.object({ offset: z.number().int().nonnegative(), quantity: z.number().int().positive() })).parse(claim.funding)
			result.push(...ranges)
			if (claim.case.returnId) linked.set(claim.case.returnId, ranges)
		}
		const returns = await tx.goodsReturnCase.findMany({
			where: {
				orderLineId: lineId,
				state: { notIn: ['declined', 'resolved_no_refund', 'refund_pending'] },
				...(exceptReturnId ? { id: { not: exceptReturnId } } : {}),
			},
			orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
		})
		for (const ret of returns) {
			if (linked.has(ret.id)) continue
			const ranges = ret.unitRanges
				? z.array(z.object({ offset: z.number().int().nonnegative(), quantity: z.number().int().positive() })).parse(ret.unitRanges)
				: selectGoodsRanges(source.ranges, [...source.physical, ...result], ret.quantity).map(({ offset, quantity }) => ({ offset, quantity }))
			result.push(...ranges)
		}
		return result
	}
	async select(
		tx: Tx,
		lineId: string,
		quantity: number,
		options: { exceptCaseId?: string; exceptReturnId?: string; ignoreClaims?: boolean; preferred?: GoodsRange[] } = {},
	) {
		const source = await this.source(tx, lineId)
		const unavailable = [
			...source.physical,
			...(options.ignoreClaims ? [] : await this.claimed(tx, lineId, source, options.exceptCaseId, options.exceptReturnId)),
		]
		try {
			return {
				...source,
				selected: selectGoodsRanges(options.preferred ? withinGoodsRanges(source.ranges, options.preferred) : source.ranges, unavailable, quantity),
			}
		} catch (error) {
			if (error instanceof Error && error.message === 'Quantity exceeds remaining unclaimed physical units.')
				throw new GoodsCheckoutConflictError(error.message)
			throw error
		}
	}
	/** Delivery is its own original fee; physical and mediated refunds share one upper bound. */
	async remainingDelivery(tx: Tx, orderId: string) {
		const order = await tx.goodsVendorOrder.findUniqueOrThrow({
			where: { id: orderId },
			include: { cancellations: true, lines: { include: { legacyUnitRefunds: { where: { kind: 'delivery' } }, mixedFunding: true } } },
		})
		const group = GoodsQuoteSnapshotSchema.shape.groups.element.parse(order.snapshot)
		if (group.deliveryFeeCents === 0) return { allocationId: null, customer: 0, subsidy: 0, commission: 0, vendor: 0 }
		if (order.lines.some((l) => l.mixedFunding)) {
			const first = order.lines.find((l) => l.mixedFunding)?.mixedFunding
			if (!first) throw new GoodsCheckoutConflictError('Original delivery allocation is missing.')
			const delivery = await tx.mixedCommerceAllocation.findUniqueOrThrow({
				where: { purchaseId_key: { purchaseId: first.purchaseId, key: 'delivery:' + first.componentId } },
				include: { refunds: true },
			})
			const original = vector.extend({ quantity: z.literal(1) }).parse(delivery.snapshot)
			const remaining = { customer: original.customer, subsidy: original.subsidy, commission: original.commission, vendor: original.vendor }
			for (const refund of delivery.refunds) {
				remaining.customer -= refund.customerMinorUnits
				remaining.subsidy -= refund.subsidyMinorUnits
				remaining.commission -= refund.commissionMinorUnits
				remaining.vendor -= refund.vendorMinorUnits
			}
			return { allocationId: delivery.id, ...vector.parse(remaining) }
		}
		const physical = order.cancellations.reduce((s, c) => s + c.deliveryRefundCents, 0)
		const mediated = order.lines.flatMap((l) => l.legacyUnitRefunds).reduce((s, r) => s + r.amountCents, 0)
		const customer = group.deliveryFeeCents - physical - mediated
		if (customer < 0) throw new GoodsCheckoutConflictError('Delivery refunds exceed the original fee.')
		return { allocationId: null, customer, subsidy: 0, commission: 0, vendor: customer }
	}
}

import { type EconomicAllocation } from 'contracts'

import { type FundingVector, originalFunding } from './mixed-funding.js'

export interface GoodsRange {
	offset: number
	quantity: number
}
export interface GoodsFundingRange extends GoodsRange {
	unit: FundingVector
}
export interface RecordedGoodsRefund extends GoodsRange {
	totals: FundingVector
	unitFunding: FundingVector | null
}
const keys = ['customer', 'subsidy', 'commission', 'vendor'] as const
const equal = (a: FundingVector, b: FundingVector) => keys.every((k) => a[k] === b[k])
function vector(value: FundingVector) {
	if (
		keys.some((k) => !Number.isSafeInteger(value[k]) || value[k] < 0) ||
		BigInt(value.customer) + BigInt(value.subsidy) !== BigInt(value.commission) + BigInt(value.vendor)
	)
		throw new Error('Original unit funding must be nonnegative and conserved.')
	return value
}
export function totalGoodsRange(range: GoodsFundingRange): FundingVector {
	const result = { customer: 0, subsidy: 0, commission: 0, vendor: 0 }
	for (const key of keys) {
		const total = BigInt(range.unit[key]) * BigInt(range.quantity)
		if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unit funding exceeds safe integer Money.')
		result[key] = Number(total)
	}
	return vector(result)
}
function append(ranges: GoodsFundingRange[], range: GoodsFundingRange) {
	const last = ranges.at(-1)
	if (last && last.offset + last.quantity === range.offset && equal(last.unit, range.unit)) last.quantity += range.quantity
	else ranges.push({ ...range, unit: { ...range.unit } })
}
/** Split only at source boundaries. Runtime/memory depends on history, never Product quantity. */
export function remainingGoodsRanges(
	allocation: Pick<EconomicAllocation, 'quantity' | 'unitSegments'>,
	refunds: readonly RecordedGoodsRefund[],
): GoodsFundingRange[] {
	const cuts = new Set([0, allocation.quantity])
	let end = 0
	for (const segment of allocation.unitSegments) {
		end += segment.quantity
		cuts.add(end)
	}
	if (end !== allocation.quantity) throw new Error('Original unit segments are incomplete.')
	for (const refund of refunds) {
		if (
			!Number.isInteger(refund.offset) ||
			!Number.isInteger(refund.quantity) ||
			refund.offset < 0 ||
			refund.quantity <= 0 ||
			refund.offset + refund.quantity > allocation.quantity
		)
			throw new Error('Refund range exceeds original units.')
		vector(refund.totals)
		if (refund.unitFunding) {
			vector(refund.unitFunding)
			if (!equal(totalGoodsRange({ ...refund, unit: refund.unitFunding }), refund.totals))
				throw new Error('Refund totals must match exact homogeneous units.')
		} else if (!equal(originalFunding(allocation, refund.offset, refund.quantity), refund.totals))
			throw new Error('Historical full refund must match original range funding.')
		cuts.add(refund.offset)
		cuts.add(refund.offset + refund.quantity)
	}
	const points = [...cuts].sort((a, b) => a - b),
		result: GoodsFundingRange[] = []
	for (let i = 0; i < points.length - 1; i++) {
		const offset = points[i],
			quantity = points[i + 1] - offset
		const original = originalFunding(allocation, offset, 1),
			unit = { ...original }
		for (const refund of refunds)
			if (refund.offset <= offset && offset < refund.offset + refund.quantity) {
				const refunded = refund.unitFunding ?? original
				for (const key of keys) unit[key] -= refunded[key]
			}
		append(result, { offset, quantity, unit: vector(unit) })
	}
	return result
}
/** Physical cancellation and other open claims remove ranges; prior partial Money does not. */
export function selectGoodsRanges(ranges: readonly GoodsFundingRange[], unavailable: readonly GoodsRange[], quantity: number): GoodsFundingRange[] {
	if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('Select a positive original quantity.')
	for (const r of unavailable)
		if (!Number.isSafeInteger(r.offset) || !Number.isSafeInteger(r.quantity) || r.offset < 0 || r.quantity <= 0)
			throw new Error('Invalid unavailable original unit range.')
	const result: GoodsFundingRange[] = []
	let remaining = quantity
	for (const range of ranges) {
		const end = range.offset + range.quantity,
			cuts = new Set([range.offset, end])
		for (const r of unavailable) {
			if (r.offset > range.offset && r.offset < end) cuts.add(r.offset)
			const stop = r.offset + r.quantity
			if (stop > range.offset && stop < end) cuts.add(stop)
		}
		const points = [...cuts].sort((a, b) => a - b)
		for (let i = 0; i < points.length - 1 && remaining; i++) {
			const offset = points[i]
			if (unavailable.some((r) => r.offset <= offset && offset < r.offset + r.quantity)) continue
			const selected = Math.min(remaining, points[i + 1] - offset)
			append(result, { offset, quantity: selected, unit: range.unit })
			remaining -= selected
		}
		if (!remaining) break
	}
	if (remaining) throw new Error('Quantity exceeds remaining unclaimed physical units.')
	return result
}
/** Allocate exact aggregate fractions over compact homogeneous units. */
export function scaleGoodsRanges(ranges: readonly GoodsFundingRange[], numerator: number, denominator: number) {
	if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 0 || denominator <= 0 || numerator > denominator)
		throw new Error('Invalid refund fraction.')
	const totals = { customer: 0n, subsidy: 0n, commission: 0n, vendor: 0n }
	for (const r of ranges) for (const k of keys) totals[k] += BigInt(r.unit[k]) * BigInt(r.quantity)
	const target = (k: keyof FundingVector) => (totals[k] * BigInt(numerator)) / BigInt(denominator)
	const parts = ranges.map((r) => ({ ...r, refund: { customer: 0, subsidy: 0, commission: 0, vendor: 0 } }))
	function allocate(
		field: 'customer' | 'subsidy' | 'commission',
		amount: bigint,
		lower: (p: (typeof parts)[number]) => number,
		upper: (p: (typeof parts)[number]) => number,
	) {
		// Bounded weighted water filling; split a range only at a remainder boundary.
		let left = amount
		for (const p of parts) {
			p.refund[field] = lower(p)
			left -= BigInt(p.refund[field]) * BigInt(p.quantity)
		}
		if (left < 0n) throw new Error('Refund fraction cannot preserve original unit funding.')
		while (left > 0n) {
			const active = parts.filter((p) => p.refund[field] < upper(p))
			const weight = active.reduce((s, p) => s + BigInt(p.unit[field]) * BigInt(p.quantity), 0n)
			if (!active.length) throw new Error('Refund exceeds original funding capacity.')
			const ranked = active
				.map((p) => {
					const w = weight ? BigInt(p.unit[field]) : 1n
					const total = weight || active.reduce((s, r) => s + BigInt(r.quantity), 0n)
					const value = left * w
					return { p, floor: value / total, remainder: value % total }
				})
				.sort((a, b) => (a.remainder === b.remainder ? a.p.offset - b.p.offset : a.remainder > b.remainder ? -1 : 1))
			let used = 0n
			for (const e of ranked) {
				const add = Number(e.floor > BigInt(upper(e.p) - e.p.refund[field]) ? BigInt(upper(e.p) - e.p.refund[field]) : e.floor)
				e.p.refund[field] += add
				used += BigInt(add) * BigInt(e.p.quantity)
			}
			left -= used
			if (left === 0n) break
			const next: typeof parts = []
			for (const e of ranked) {
				if (left === 0n || e.p.refund[field] >= upper(e.p)) continue
				const count = Number(left < BigInt(e.p.quantity) ? left : BigInt(e.p.quantity))
				if (count === e.p.quantity) e.p.refund[field]++
				else {
					const tail = { ...e.p, offset: e.p.offset + count, quantity: e.p.quantity - count, unit: { ...e.p.unit }, refund: { ...e.p.refund } }
					e.p.quantity = count
					e.p.refund[field]++
					next.push(tail)
				}
				left -= BigInt(count)
			}
			parts.push(...next)
			parts.sort((a, b) => a.offset - b.offset)
		}
	}
	allocate(
		'customer',
		target('customer'),
		() => 0,
		(p) => p.unit.customer,
	)
	allocate(
		'subsidy',
		target('subsidy'),
		() => 0,
		(p) => p.unit.subsidy,
	)
	const minCommission = parts.reduce((s, p) => s + BigInt(Math.max(0, p.refund.customer + p.refund.subsidy - p.unit.vendor)) * BigInt(p.quantity), 0n)
	const maxCommission = parts.reduce((s, p) => s + BigInt(Math.min(p.unit.commission, p.refund.customer + p.refund.subsidy)) * BigInt(p.quantity), 0n)
	const desired = target('commission'),
		commission = desired < minCommission ? minCommission : desired > maxCommission ? maxCommission : desired
	allocate(
		'commission',
		commission,
		(p) => Math.max(0, p.refund.customer + p.refund.subsidy - p.unit.vendor),
		(p) => Math.min(p.unit.commission, p.refund.customer + p.refund.subsidy),
	)
	return parts.map((p) => {
		p.refund.vendor = p.refund.customer + p.refund.subsidy - p.refund.commission
		const unitFunding = vector(p.refund)
		return { ...p, unitFunding, numerator, denominator, ...totalGoodsRange({ ...p, unit: unitFunding }) }
	})
}

/** Retain a recorded case/return range while recalculating only its current residual value. */
export function withinGoodsRanges(ranges: readonly GoodsFundingRange[], allowed: readonly GoodsRange[]): GoodsFundingRange[] {
	const result: GoodsFundingRange[] = []
	for (const range of ranges) {
		const end = range.offset + range.quantity,
			cuts = new Set([range.offset, end])
		for (const r of allowed) {
			if (r.offset > range.offset && r.offset < end) cuts.add(r.offset)
			const stop = r.offset + r.quantity
			if (stop > range.offset && stop < end) cuts.add(stop)
		}
		const points = [...cuts].sort((a, b) => a - b)
		for (let i = 0; i < points.length - 1; i++)
			if (allowed.some((r) => r.offset <= points[i] && points[i] < r.offset + r.quantity))
				append(result, { offset: points[i], quantity: points[i + 1] - points[i], unit: range.unit })
	}
	return result
}

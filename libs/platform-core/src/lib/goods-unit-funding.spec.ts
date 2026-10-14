import { economicUnitSegments } from './finance-allocation.js'
import { remainingGoodsRanges, scaleGoodsRanges, selectGoodsRanges, totalGoodsRange } from './goods-unit-funding.js'
import { originalFunding } from './mixed-funding.js'
const source = (quantity: number, price = 1000, discount = 0n, subsidy = 0n, commission = 0n) => ({
	quantity,
	unitSegments: economicUnitSegments(quantity, price, discount, subsidy, commission),
})
describe('compact residual goods funding', () => {
	test('partial compensation leaves physical units with exactly the residual funding for a later return', () => {
		const a = source(2)
		const first = scaleGoodsRanges(selectGoodsRanges(remainingGoodsRanges(a, []), [], 1), 1, 2)[0]
		const remaining = remainingGoodsRanges(a, [{ offset: first.offset, quantity: first.quantity, unitFunding: first.unitFunding, totals: first }])
		expect(remaining).toEqual([
			{ offset: 0, quantity: 1, unit: { customer: 500, subsidy: 0, commission: 0, vendor: 500 } },
			{ offset: 1, quantity: 1, unit: { customer: 1000, subsidy: 0, commission: 0, vendor: 1000 } },
		])
		const returned = scaleGoodsRanges(selectGoodsRanges(remaining, [], 1), 1, 1)[0]
		expect(returned.customer).toBe(500)
		expect(
			remainingGoodsRanges(a, [
				{ offset: 0, quantity: 1, unitFunding: first.unitFunding, totals: first },
				{ offset: 0, quantity: 1, unitFunding: returned.unitFunding, totals: returned },
			])[0].unit.customer,
		).toBe(0)
	})
	test('old full aggregate refunds consume original varied promotional units without backfill', () => {
		const a = source(3, 2, 1n, 2n, 1n),
			original = originalFunding(a, 0, 2)
		const remaining = remainingGoodsRanges(a, [{ offset: 0, quantity: 2, totals: original, unitFunding: null }])
		expect(remaining[0].unit).toEqual({ customer: 0, subsidy: 0, commission: 0, vendor: 0 })
		expect(totalGoodsRange(remaining[remaining.length - 1])).toEqual(originalFunding(a, 2, 1))
	})
	test('disjoint physical cancellation and open claims preserve the unclaimed unit slices', () => {
		const selected = selectGoodsRanges(
			remainingGoodsRanges(source(10), []),
			[
				{ offset: 0, quantity: 2 },
				{ offset: 4, quantity: 2 },
			],
			5,
		)
		expect(selected.map(({ offset, quantity }) => ({ offset, quantity }))).toEqual([
			{ offset: 2, quantity: 2 },
			{ offset: 6, quantity: 3 },
		])
		expect(() => selectGoodsRanges(remainingGoodsRanges(source(10), []), [{ offset: 0, quantity: 10 }], 1)).toThrow()
	})
	test('overlapping refunds cannot exceed any original funding source or forge homogeneous totals', () => {
		const a = source(1),
			half = { customer: 500, subsidy: 0, commission: 0, vendor: 500 },
			refund = { offset: 0, quantity: 1, unitFunding: half, totals: half }
		expect(() => remainingGoodsRanges(a, [refund, refund, refund])).toThrow()
		expect(() => remainingGoodsRanges(a, [{ ...refund, totals: { ...half, customer: 600, vendor: 600 } }])).toThrow('totals')
	})
	test('maximum valid quantities remain compact and exact without per-unit expansion', () => {
		const a = source(2147483647, 1)
		const scaled = scaleGoodsRanges(remainingGoodsRanges(a, []), 1, 2)
		expect(scaled).toHaveLength(2)
		expect(scaled.reduce((s, p) => s + p.quantity, 0)).toBe(2147483647)
		expect(scaled.reduce((s, p) => s + p.customer, 0)).toBe(1073741823)
		const remaining = remainingGoodsRanges(a, [
			{
				offset: 0,
				quantity: 1,
				unitFunding: { customer: 1, subsidy: 0, commission: 0, vendor: 1 },
				totals: { customer: 1, subsidy: 0, commission: 0, vendor: 1 },
			},
		])
		expect(remaining).toHaveLength(2)
		expect(totalGoodsRange(remaining[1]).customer).toBe(2147483646)
	})
	test('seeded promotional fractions conserve exact aggregate cash/subsidy and bounded original unit sources', () => {
		let seed = 502
		const random = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			return seed
		}
		for (let n = 0; n < 300; n++) {
			const quantity = 1 + (random() % 100),
				price = 1 + (random() % 100),
				total = quantity * price,
				discount = random() % (total + 1),
				net = total - discount,
				subsidy = random() % (net + 1),
				commission = random() % (net + 1),
				denominator = 2 + (random() % 20),
				numerator = 1 + (random() % (denominator - 1))
			const a = source(quantity, price, BigInt(discount), BigInt(subsidy), BigInt(commission)),
				ranges = remainingGoodsRanges(a, []),
				original = originalFunding(a, 0, quantity),
				parts = scaleGoodsRanges(ranges, numerator, denominator)
			expect(parts.reduce((s, p) => s + p.customer, 0)).toBe(Number((BigInt(original.customer) * BigInt(numerator)) / BigInt(denominator)))
			expect(parts.reduce((s, p) => s + p.subsidy, 0)).toBe(Number((BigInt(original.subsidy) * BigInt(numerator)) / BigInt(denominator)))
			const remaining = remainingGoodsRanges(
				a,
				parts.map((p) => ({ offset: p.offset, quantity: p.quantity, unitFunding: p.unitFunding, totals: p })),
			)
			for (const r of remaining) expect(r.unit.customer + r.unit.subsidy).toBe(r.unit.commission + r.unit.vendor)
		}
	})
})

import { caseOutcomeFraction, goodsCaseEligibility } from './case-policy.js'

const handoffAt = new Date('2026-10-01T10:00:00Z')
const policy = (days: 7 | 14) => ({
	returnTemplate: days === 7 ? 'standard' : 'flexible',
	restockingFeeCents: 0,
	startsAt: 'verified_handoff',
	changeOfMindDays: days,
	faultProtectionDays: 30,
})
const claim = (days: 7 | 14, at: string, basis = 'change_of_mind', changes = {}) =>
	goodsCaseEligibility({ policy: policy(days), handoffAt, claimedAt: new Date(at), basis, unused: true, ...changes })
describe('case policy guards', () => {
	test.each([7, 14] as const)('original %i-day change-of-mind policy rejects the exact deadline', (days) => {
		const end = new Date(handoffAt)
		end.setUTCDate(end.getUTCDate() + days)
		expect(claim(days, new Date(end.getTime() - 1).toISOString()).logisticsPayer).toBe('customer')
		expect(() => claim(days, end.toISOString())).toThrow('window has ended')
	})
	test('mandatory fault protection is 30 days and accepted later fault is explicit', () => {
		expect(claim(7, '2026-10-31T09:59:59.999Z', 'fault').logisticsPayer).toBe('vendor')
		expect(() => claim(14, '2026-10-31T10:00:00Z', 'wrong_item')).toThrow('window has ended')
		expect(claim(7, '2026-11-01T10:00:00Z', 'fault', { lateFaultException: 'Explicit later fault acceptance evidence.' }).lateFault).toBe(true)
		expect(() => claim(7, '2026-10-09T10:00:00Z', 'change_of_mind', { lateFaultException: 'A fault exception cannot extend change-of-mind.' })).toThrow()
	})
	test('handoff, chronology, unused condition and goods-specific basis are mandatory', () => {
		for (const changes of [{ handoffAt: null }, { claimedAt: new Date('2026-10-01T09:59:59Z') }, { unused: false }, { basis: 'booking_contest' }])
			expect(() => claim(7, '2026-10-02T10:00:00Z', 'change_of_mind', changes)).toThrow()
	})
	test('outcomes accept only full, strict partial and zero fractions without caller Money', () => {
		expect(caseOutcomeFraction({ kind: 'full_refund' })).toEqual({ numerator: 1, denominator: 1 })
		expect(caseOutcomeFraction({ kind: 'no_refund' })).toEqual({ numerator: 0, denominator: 1 })
		expect(caseOutcomeFraction({ kind: 'partial_refund', numerator: 1, denominator: 2 })).toEqual({ numerator: 1, denominator: 2 })
		for (const input of [
			{ kind: 'partial_refund', numerator: 2, denominator: 2 },
			{ kind: 'partial_refund', numerator: 0, denominator: 2 },
			{ kind: 'full_refund', amountMinorUnits: 100 },
		])
			expect(() => caseOutcomeFraction(input)).toThrow()
	})
})

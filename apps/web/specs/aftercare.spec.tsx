import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ComponentAftercare } from '../src/components/component-aftercare'
import { PublicReputation } from '../src/components/public-reputation'
import { formatAftercareMoney } from '../src/lib/aftercare'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const line = {
	lineId: id(1),
	listingId: id(2),
	orderId: id(3),
	title: 'Purchased Product',
	quantity: 2,
	returnQuantity: 0,
	changeOfMindUntil: null,
	faultUntil: null,
	canReview: false,
	reviewId: null,
	returns: [],
}
beforeEach(() => {
	Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
it('shows only eligible Customer actions and preserves exact component evidence', async () => {
	const fetcher = jest.fn(() => Promise.resolve({ ok: false, status: 409 }))
	globalThis.fetch = fetcher as typeof fetch
	render(<ComponentAftercare target={{ type: 'goods_line', lineId: id(1) }} line={line} refresh={jest.fn()} />)
	expect(screen.queryByRole('button', { name: 'Cancel Booking' })).toBeNull()
	expect(screen.queryByRole('button', { name: 'Leave a review' })).toBeNull()
	expect(screen.queryByRole('button', { name: 'Request return' })).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Get help' }))
	fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'This exact Product arrived damaged.' } })
	fireEvent.change(screen.getByLabelText('Private evidence'), { target: { value: 'The packaging and Product are both damaged.' } })
	fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
	await screen.findByText('This component changed or the action is no longer eligible. Refresh the Purchase before trying again.')
	const init = fetcher.mock.calls[0] as unknown as [string, globalThis.RequestInit]
	expect(JSON.parse(String(init[1].body))).toMatchObject({
		kind: 'support',
		target: { type: 'goods_line', lineId: id(1), quantity: 1 },
		evidence: [{ category: 'customer_statement' }],
	})
	fireEvent.click(screen.getByRole('button', { name: 'Close form' }))
	fireEvent.click(screen.getByRole('button', { name: 'Get help' }))
	expect((screen.getByLabelText('Reason') as globalThis.HTMLTextAreaElement).value).toBe('This exact Product arrived damaged.')
})
it('blocks offline commands with recovery', async () => {
	Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
	globalThis.fetch = jest.fn()
	render(<ComponentAftercare target={{ type: 'goods_line', lineId: id(1) }} line={line} refresh={jest.fn()} />)
	fireEvent.click(screen.getByRole('button', { name: 'View Order' }))
	await screen.findByText('You are offline. Reconnect and refresh the Purchase before trying again.')
	expect(fetch).not.toHaveBeenCalled()
})
it('does not invent reputation for an empty moderated list', async () => {
	globalThis.fetch = jest.fn(() =>
		Promise.resolve({ ok: true, json: () => Promise.resolve({ reviews: [], reputation: { count: 0, qualityRating: null, vendorRating: null } }) }),
	) as typeof fetch
	render(<PublicReputation type="listings" id={id(2)} />)
	await screen.findByText('No published verified reviews.')
	expect(screen.queryByText(/Quality.*5/)).toBeNull()
})
it('offers reviews only on server entitlement and keeps Staff feedback off goods', async () => {
	render(<ComponentAftercare target={{ type: 'goods_line', lineId: id(1) }} line={{ ...line, canReview: true }} refresh={jest.fn()} />)
	fireEvent.click(screen.getByRole('button', { name: 'Leave a review' }))
	await waitFor(() => expect(screen.getByLabelText('Offering quality')).toBeTruthy())
	expect(screen.queryByLabelText('Private Staff feedback (optional)')).toBeNull()
})

it('keeps fractional minor-unit refund effects legible', () => {
	expect(formatAftercareMoney(750)).toMatch(/7\.50/)
	expect(formatAftercareMoney(751)).toMatch(/7\.51/)
})

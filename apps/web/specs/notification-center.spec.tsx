import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { NotificationCenter } from '../src/components/notification-center'
const id = '11111111-1111-4111-8111-111111111111'
afterEach(() => jest.restoreAllMocks())
it('exposes failed delivery recovery, explicit preferences, and no read claim', async () => {
	const calls: Array<[string, globalThis.RequestInit | undefined]> = []
	const mock = jest.fn((url: string, init?: globalThis.RequestInit) => {
		calls.push([url, init])
		const body = url.endsWith('/preference')
			? { emailOptIn: false, updatesOptIn: false }
			: url.endsWith('/commands')
				? { id, action: 'retry' }
				: {
						notifications: [
							{
								id,
								resourceId: id,
								kind: 'InquiryRecorded',
								optional: false,
								state: 'failed',
								attempts: 1,
								seenAt: null,
								createdAt: '2026-10-14T00:00:00.000Z',
								deliveries: [],
							},
						],
					}
		return Promise.resolve({ ok: true, json: () => Promise.resolve(body) } as Response)
	})
	globalThis.fetch = mock as typeof fetch
	render(<NotificationCenter />)
	fireEvent.click(screen.getByRole('button', { name: 'Load notifications' }))
	await screen.findByText('Email failed')
	expect((screen.getByLabelText('Email notifications') as globalThis.HTMLInputElement).checked).toBe(false)
	expect(screen.queryByText('Read')).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Retry email' }))
	await waitFor(() => expect(calls.some(([url, init]) => url.endsWith('/commands') && init?.body === '{"action":"retry"}')).toBe(true))
})
it('provides sign-in recovery on scope denial', async () => {
	globalThis.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) })) as typeof fetch
	render(<NotificationCenter />)
	fireEvent.click(screen.getByRole('button', { name: 'Load notifications' }))
	await screen.findByText('Sign in with the account that owns these notifications.')
})

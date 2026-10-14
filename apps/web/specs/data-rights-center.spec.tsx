import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { DataRightsCenter } from '../src/components/data-rights-center'
const id = '11111111-1111-4111-8111-111111111111'
const history = (requests: unknown[] = []) => ({ requests, policy: 'junction-retention-v1-draft', policyAdopted: false })
afterEach(() => jest.restoreAllMocks())
it('explains retained evidence and requires acknowledgement before deletion', async () => {
	globalThis.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(history()) })) as typeof fetch
	render(<DataRightsCenter />)
	fireEvent.click(screen.getByRole('button', { name: 'Load requests' }))
	const deletion = await screen.findByRole('button', { name: 'Request deletion' })
	expect((deletion as globalThis.HTMLButtonElement).disabled).toBe(true)
	fireEvent.click(screen.getByRole('checkbox'))
	expect((deletion as globalThis.HTMLButtonElement).disabled).toBe(false)
	expect(screen.getByText(/Minimum transaction, ledger, dispute and security evidence/)).toBeTruthy()
})
it('shows policy holds and sends a versioned retry', async () => {
	const mock = jest.fn(() =>
		Promise.resolve({
			ok: true,
			json: () =>
				Promise.resolve(
					history([
						{
							id,
							kind: 'deletion',
							state: 'blocked',
							version: 2,
							createdAt: '2026-10-14T00:00:00.000Z',
							expiresAt: null,
							blockers: ['governing_policy_not_adopted', 'preservation_hold'],
							evidence: {},
						},
					]),
				),
		}),
	)
	globalThis.fetch = mock as typeof fetch
	render(<DataRightsCenter />)
	fireEvent.click(screen.getByRole('button', { name: 'Load requests' }))
	await screen.findByText('A preservation hold must be reviewed.')
	fireEvent.click(screen.getByRole('button', { name: 'Retry review' }))
	await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(1))
	expect((mock.mock.calls as unknown as Array<[string, globalThis.RequestInit]>)[1][1].body).toBe('{"action":"retry","expectedVersion":2}')
})
it('provides sign-in recovery without claiming deletion succeeded', async () => {
	globalThis.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) })) as typeof fetch
	render(<DataRightsCenter />)
	fireEvent.click(screen.getByRole('button', { name: 'Load requests' }))
	await screen.findByText('Sign in again with the account that owns this request.')
	expect(screen.queryByText('completed')).toBeNull()
})

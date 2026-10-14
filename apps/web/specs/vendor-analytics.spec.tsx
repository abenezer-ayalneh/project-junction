import { fireEvent, render, screen } from '@testing-library/react'

import { VendorAnalytics } from '../src/components/vendor-analytics'
const id = '11111111-1111-4111-8111-111111111111'
it('loads daily counts using the current Vendor context without requesting customer identifiers', async () => {
	const paths: string[] = []
	globalThis.fetch = jest.fn((url: string) => {
		paths.push(url)
		return Promise.resolve({
			ok: true,
			json: () =>
				Promise.resolve(
					url.endsWith('/access-context')
						? { actor: { kind: 'user', userId: id }, workspaceId: id, activeVendorId: id, locationIds: [], capabilities: [] }
						: { days: 30, metrics: [{ day: '2026-10-14', kind: 'goods_purchased', count: 2 }] },
				),
		})
	}) as typeof fetch
	render(<VendorAnalytics />)
	fireEvent.click(screen.getByRole('button', { name: 'Load activity' }))
	await screen.findByText('Goods Purchases')
	expect(paths).toEqual(['/v1/access-context', `/v1/vendors/${id}/analytics?days=30`])
	expect(screen.getByRole('cell', { name: '2' })).toBeDefined()
})
it('shows context recovery instead of other Vendor data', async () => {
	globalThis.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 403 })) as typeof fetch
	render(<VendorAnalytics />)
	fireEvent.click(screen.getByRole('button', { name: 'Load activity' }))
	await screen.findByText('Select your Vendor Owner context, then try again.')
	expect(screen.queryByRole('table')).toBeNull()
})

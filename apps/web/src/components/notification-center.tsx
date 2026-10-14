'use client'
import { NotificationHistorySchema, NotificationPreferenceUpdateSchema } from 'contracts'
import Link from 'next/link'
import { useState } from 'react'
import { z } from 'zod'

import { Button } from '@/components/ui/button'
type History = z.infer<typeof NotificationHistorySchema>
type Preference = z.infer<typeof NotificationPreferenceUpdateSchema>
async function request(path: string, method = 'GET', body?: unknown) {
	const response = await fetch(`/v1${path}`, {
		method,
		cache: 'no-store',
		headers: body ? { 'content-type': 'application/json' } : {},
		...(body ? { body: JSON.stringify(body) } : {}),
	})
	const result: unknown = await response.json()
	if (!response.ok) throw new Error(response.status === 403 ? 'Sign in with the account that owns these notifications.' : 'The request failed. Try again.')
	return result
}
const labels: Record<string, string> = {
	pending: 'Email pending',
	accepted: 'Email accepted by delivery service',
	failed: 'Email failed',
	suppressed: 'Email disabled',
}
export function NotificationCenter() {
	const [history, setHistory] = useState<History | null>(null),
		[preference, setPreference] = useState<Preference | null>(null),
		[busy, setBusy] = useState(false),
		[message, setMessage] = useState('')
	async function load() {
		const [h, p] = await Promise.all([request('/notifications'), request('/notifications/preference')])
		setHistory(NotificationHistorySchema.parse(h))
		setPreference(NotificationPreferenceUpdateSchema.parse(p))
	}
	async function run(action: () => Promise<void>) {
		setBusy(true)
		setMessage('')
		try {
			await action()
		} catch (e) {
			setMessage(e instanceof Error ? e.message : 'The request failed. Try again.')
		} finally {
			setBusy(false)
		}
	}
	function update(p: Preference) {
		void run(async () => {
			await request('/notifications/preference', 'PUT', p)
			await load()
			setMessage('Preferences saved.')
		})
	}
	return (
		<div className="space-y-8">
			<Button disabled={busy} onClick={() => void run(load)}>
				{busy ? 'Loading…' : history ? 'Refresh' : 'Load notifications'}
			</Button>
			<p role="status" aria-live="polite" className="text-sm">
				{message}
			</p>
			{!history && (
				<p className="text-sm text-muted-foreground">
					Sign in from your{' '}
					<Link href="/account" className="underline">
						account
					</Link>
					, then load notifications.
				</p>
			)}
			{preference && (
				<fieldset disabled={busy} className="space-y-4">
					<legend className="mb-4 w-full text-lg font-semibold">Preferences</legend>
					<label className="flex items-center justify-center gap-3">
						<input type="checkbox" checked={preference.emailOptIn} onChange={(e) => update({ ...preference, emailOptIn: e.target.checked })} />
						Email notifications
					</label>
					<label className="flex items-center justify-center gap-3">
						<input type="checkbox" checked={preference.updatesOptIn} onChange={(e) => update({ ...preference, updatesOptIn: e.target.checked })} />
						Updates from followed Vendors
					</label>
					<p className="text-sm text-muted-foreground">Both are off by default. Transaction updates remain available here.</p>
				</fieldset>
			)}
			{history && (
				<section aria-label="Notification history" className="space-y-4">
					{!history.notifications.length ? (
						<p>No notifications.</p>
					) : (
						<ul className="divide-y">
							{history.notifications.map((n) => (
								<li key={n.id} className="space-y-3 py-5">
									<h2 className="font-medium">{n.kind.replace(/([a-z])([A-Z])/g, '$1 $2')}</h2>
									<p className="text-sm">{n.deliveryTarget === 'local_sink' ? 'Email accepted by local sink' : labels[n.state]}</p>
									<p className="text-sm text-muted-foreground">
										{n.seenAt ? 'Seen' : 'Not marked seen'} · {n.attempts} email attempts
									</p>
									{n.state === 'failed' && (
										<p className="text-sm">
											Delivery failed. Your transaction is unchanged. {n.attempts >= 3 ? 'The retry limit was reached.' : ''}
										</p>
									)}
									<div className="flex flex-wrap justify-center gap-3">
										{!n.seenAt && (
											<Button
												variant="outline"
												disabled={busy}
												onClick={() =>
													void run(async () => {
														await request(`/notifications/${n.id}/commands`, 'POST', { action: 'seen' })
														await load()
													})
												}>
												Mark seen
											</Button>
										)}
										{n.state === 'failed' && n.attempts < 3 && (
											<Button
												variant="outline"
												disabled={busy}
												onClick={() =>
													void run(async () => {
														await request(`/notifications/${n.id}/commands`, 'POST', { action: 'retry' })
														await load()
													})
												}>
												Retry email
											</Button>
										)}
									</div>
								</li>
							))}
						</ul>
					)}
				</section>
			)}
		</div>
	)
}

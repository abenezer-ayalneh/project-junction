'use client'

import { RightsHistorySchema } from 'contracts'
import Link from 'next/link'
import { useRef, useState } from 'react'
import type { z } from 'zod'

import { Button } from '@/components/ui/button'
const blockers: Record<string, string> = {
	retained_content_requires_review: 'Your published or private content needs retention review.',
	processing_failed: 'Processing failed. No partial deletion committed. Retry review.',
	active_mixed_hold: 'An active Cart hold needs resolution.',
	pending_payment_or_refund: 'A pending payment or refund needs resolution.',
	governing_policy_not_adopted: 'The retention policy needs approval before deletion can proceed.',
	preservation_hold: 'A preservation hold must be reviewed.',
	active_vendor_relationship: 'Active Vendor access needs review before account closure.',
	staff_relationship_requires_review: 'Your Staff relationship needs review.',
	open_case: 'An open support, return or dispute case needs resolution.',
	open_booking: 'An open Booking needs resolution.',
	open_order: 'An open Order needs resolution.',
	active_booking_hold: 'An active Booking hold needs resolution.',
	active_goods_hold: 'An active goods hold needs resolution.',
	media_disposal_requires_policy: 'Media disposal needs an approved retention policy.',
}
async function request(path: string, method = 'GET', body?: unknown, key?: string) {
	const response = await fetch(`/v1/privacy${path}`, {
		method,
		cache: 'no-store',
		headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
	})
	let value: unknown
	try {
		value = await response.json()
	} catch {
		throw new Error('The data service is unavailable. Refresh and try again.')
	}
	if (!response.ok)
		throw new Error(
			response.status === 403
				? 'Sign in again with the account that owns this request.'
				: response.status === 409
					? 'Refresh the request history, then try again.'
					: 'The request failed. Refresh to check its status before retrying.',
		)
	return value
}
export function DataRightsCenter() {
	const [history, setHistory] = useState<z.infer<typeof RightsHistorySchema> | null>(null),
		[busy, setBusy] = useState(false),
		[message, setMessage] = useState(''),
		[ack, setAck] = useState(false)
	const pendingKey = useRef<{ kind: string; key: string } | null>(null)
	async function load() {
		const loaded = RightsHistorySchema.parse(await request('/requests'))
		setHistory(loaded)
		if (loaded.requests.some((r) => ['pending', 'blocked', 'ready'].includes(r.state))) pendingKey.current = null
	}
	async function run(action: () => Promise<void>) {
		setBusy(true)
		setMessage('')
		try {
			await action()
		} catch (e) {
			setMessage(e instanceof Error ? e.message : 'The request failed. Refresh and try again.')
		} finally {
			setBusy(false)
		}
	}
	function create(kind: 'export' | 'deletion') {
		void run(async () => {
			if (pendingKey.current && pendingKey.current.kind !== kind) throw new Error('Refresh to check the previous request before starting another.')
			pendingKey.current ??= { kind, key: crypto.randomUUID() }
			await request(
				'/requests',
				'POST',
				{ kind, reason: kind === 'export' ? 'Self-service account export request.' : 'Self-service account deletion request.' },
				pendingKey.current.key,
			)
			pendingKey.current = null
			setAck(false)
			await load()
			setMessage('Request received. Refresh to check progress.')
		})
	}
	const active = history?.accountRequestPendingElsewhere || history?.requests.some((r) => ['pending', 'blocked', 'ready'].includes(r.state))
	return (
		<div className="space-y-8">
			<p className="text-sm text-muted-foreground">Exports cover your current workspace. Account deletion affects all your workspaces.</p>
			<Button disabled={busy} onClick={() => void run(load)}>
				{busy ? 'Working…' : history ? 'Refresh requests' : 'Load requests'}
			</Button>
			<p role="status" aria-live="polite" className="text-sm">
				{message}
			</p>
			{!history ? (
				<p className="text-sm">
					Sign in from your{' '}
					<Link href="/account" className="underline">
						account
					</Link>
					, then load your requests.
				</p>
			) : (
				<>
					{history.accountRequestPendingElsewhere && (
						<p className="text-sm">A data request is active in another workspace. Switch to that workspace to finish or cancel it.</p>
					)}
					<section className="space-y-4" aria-labelledby="export-heading">
						<h2 id="export-heading" className="text-xl font-semibold">
							Export
						</h2>
						<p className="text-sm text-muted-foreground">
							Download your profile, relationships, preferences and scoped activity as JSON. Credentials, provider secrets and other people’s
							private data are excluded. Downloads expire after 15 minutes.
						</p>
						<Button disabled={busy || active} onClick={() => create('export')}>
							Request export
						</Button>
					</section>
					<section className="space-y-4 border-t pt-8" aria-labelledby="deletion-heading">
						<h2 id="deletion-heading" className="text-xl font-semibold">
							Account deletion
						</h2>
						<p className="text-sm">
							Deletion is blocked until the retention policy is approved. Open transactions, cases and preservation holds also require review.
						</p>
						<p className="text-sm text-muted-foreground">
							When permitted, account closure revokes access and removes unnecessary profile and optional activity data. Minimum transaction,
							ledger, dispute and security evidence is retained under restricted access or pseudonymized. Backup and processor erasure must be
							verified separately.
						</p>
						<label className="flex items-start justify-center gap-3 text-sm">
							<input type="checkbox" checked={ack} disabled={busy || active} onChange={(e) => setAck(e.target.checked)} className="mt-1" />I
							understand that account closure ends access and some evidence must be retained.
						</label>
						<Button variant="outline" disabled={busy || active || !ack} onClick={() => create('deletion')}>
							Request deletion
						</Button>
					</section>
					<section className="border-t pt-8" aria-label="Data request history">
						<h2 className="mb-4 text-xl font-semibold">Requests</h2>
						{!history.requests.length ? (
							<p>No data requests.</p>
						) : (
							<ul className="divide-y">
								{history.requests.map((r) => (
									<li key={r.id} className="space-y-3 py-5">
										<h3 className="font-medium">
											{r.kind === 'export' ? 'Export' : 'Account deletion'} · {r.state}
										</h3>
										<p className="text-sm text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</p>
										{r.blockers.length > 0 && (
											<ul className="space-y-2 text-sm">
												{r.blockers.map((b) => (
													<li key={b}>{blockers[b] ?? 'This request needs review before it can proceed.'}</li>
												))}
											</ul>
										)}
										<div className="flex flex-wrap justify-center gap-3">
											{r.state === 'ready' && r.expiresAt && new Date(r.expiresAt) > new Date() && (
												<a
													className="inline-flex min-h-10 items-center rounded-md border px-4 text-sm underline"
													href={`/v1/privacy/requests/${r.id}/download`}>
													Download JSON
												</a>
											)}
											{r.state === 'blocked' && (
												<Button
													variant="outline"
													disabled={busy}
													onClick={() =>
														void run(async () => {
															await request(`/requests/${r.id}/commands`, 'POST', { action: 'retry', expectedVersion: r.version })
															await load()
														})
													}>
													Retry review
												</Button>
											)}
											{['pending', 'blocked', 'ready'].includes(r.state) && (
												<Button
													variant="outline"
													disabled={busy}
													onClick={() =>
														void run(async () => {
															await request(`/requests/${r.id}/commands`, 'POST', {
																action: 'cancel',
																expectedVersion: r.version,
															})
															pendingKey.current = null
															await load()
														})
													}>
													Cancel request
												</Button>
											)}
										</div>
									</li>
								))}
							</ul>
						)}
					</section>
				</>
			)}
		</div>
	)
}

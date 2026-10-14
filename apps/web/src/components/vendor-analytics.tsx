'use client'
import { AccessContextResponseSchema, AnalyticsSummarySchema } from 'contracts'
import Link from 'next/link'
import { useState } from 'react'
import { z } from 'zod'

import { Button } from '@/components/ui/button'
const labels: Record<string, string> = {
	listing_saved: 'Listings saved',
	listing_removed: 'Saved listings removed',
	vendor_followed: 'Vendor followed',
	vendor_unfollowed: 'Vendor unfollowed',
	goods_quoted: 'Goods quotes',
	goods_held: 'Goods holds',
	goods_purchased: 'Goods Purchases',
	goods_cancelled: 'Goods cancellations',
	goods_collected: 'Goods collections',
	goods_delivered: 'Goods deliveries',
	goods_returned: 'Goods returns received',
	booking_quoted: 'Booking quotes',
	booking_held: 'Booking holds',
	booking_confirmed: 'Bookings confirmed',
	booking_cancelled: 'Bookings cancelled',
	booking_completed: 'Bookings completed',
	booking_no_show: 'Final no-shows',
	stock_moved: 'Inventory movements',
	listing_published: 'Listings published',
}
async function request(path: string): Promise<unknown> {
	const response = await fetch(`/v1${path}`, { cache: 'no-store' })
	if (!response.ok) throw new Error('Select your Vendor Owner context, then try again.')
	const result: unknown = await response.json()
	return result
}
export function VendorAnalytics() {
	const [summary, setSummary] = useState<z.infer<typeof AnalyticsSummarySchema> | null>(null),
		[days, setDays] = useState('30'),
		[busy, setBusy] = useState(false),
		[message, setMessage] = useState('')
	async function load() {
		setBusy(true)
		setSummary(null)
		setMessage('')
		try {
			const c = AccessContextResponseSchema.parse(await request('/access-context'))
			if (!c.activeVendorId) throw new Error('Select your Vendor Owner context, then try again.')
			setSummary(AnalyticsSummarySchema.parse(await request(`/vendors/${c.activeVendorId}/analytics?days=${days}`)))
		} catch (e) {
			setMessage(e instanceof Error ? e.message : 'The request failed. Try again.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="space-y-6">
			<p className="text-sm text-muted-foreground">Daily counts from saved items and marketplace transactions. Counts can lag recent activity.</p>
			<div className="flex flex-wrap items-center justify-center gap-3">
				<label htmlFor="analytics-period">Period</label>
				<select
					id="analytics-period"
					className="rounded-md border bg-background p-2 text-sm"
					value={days}
					disabled={busy}
					onChange={(e) => {
						setDays(e.target.value)
						setSummary(null)
					}}>
					<option value="7">Last 7 days</option>
					<option value="30">Last 30 days</option>
					<option value="90">Last 90 days</option>
				</select>
				<Button disabled={busy} onClick={() => void load()}>
					{busy ? 'Loading…' : 'Load activity'}
				</Button>
			</div>
			<p role="status" className="text-sm">
				{message}
			</p>
			{summary &&
				(summary.metrics.length ? (
					<div className="overflow-x-auto">
						<table className="w-full text-center text-sm">
							<caption className="mb-3 text-muted-foreground">Daily activity · UTC</caption>
							<thead>
								<tr className="border-b">
									<th scope="col" className="p-3">
										Date
									</th>
									<th scope="col" className="p-3">
										Activity
									</th>
									<th scope="col" className="p-3">
										Count
									</th>
								</tr>
							</thead>
							<tbody>
								{summary.metrics.map((m) => (
									<tr key={`${m.day}:${m.kind}`} className="border-b">
										<td className="p-3 tabular-nums">{m.day}</td>
										<td className="p-3">{labels[m.kind]}</td>
										<td className="p-3 tabular-nums">{m.count}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : (
					<p>No activity in this period.</p>
				))}
			<Link href="/vendor-workspace" className="inline-block text-sm underline">
				Vendor workspace
			</Link>
		</div>
	)
}

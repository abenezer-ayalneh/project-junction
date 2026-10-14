'use client'

import { MixedPurchaseReadSchema, PurchaseAftercareSchema } from 'contracts'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { z } from 'zod'

import { CheckoutReview } from '@/components/checkout-review'
import { ComponentAftercare } from '@/components/component-aftercare'
import { Button } from '@/components/ui/button'
import { aftercareRequest, formatAftercareMoney } from '@/lib/aftercare'
import { appointmentDate, appointmentTime } from '@/lib/appointment-intents'

export function PurchaseDetail({ purchaseId }: { purchaseId: string }) {
	const [purchase, setPurchase] = useState<z.infer<typeof MixedPurchaseReadSchema> | null>(null)
	const [aftercare, setAftercare] = useState<z.infer<typeof PurchaseAftercareSchema> | null>(null)
	const [message, setMessage] = useState('Loading Purchase…')
	const [busy, setBusy] = useState(false)
	const load = useCallback(async () => {
		setBusy(true)
		try {
			const [p, a] = await Promise.all([
				aftercareRequest(`customer/purchases/${purchaseId}`, (v) => MixedPurchaseReadSchema.parse(v)),
				aftercareRequest(`customer/purchases/${purchaseId}/aftercare`, (v) => PurchaseAftercareSchema.parse(v)),
			])
			setPurchase(p)
			setAftercare(a)
			setMessage('')
		} catch (error) {
			setPurchase(null)
			setAftercare(null)
			setMessage(error instanceof Error ? error.message : 'Purchase could not be read. Retry.')
		} finally {
			setBusy(false)
		}
	}, [purchaseId])
	useEffect(() => {
		void load()
	}, [load])
	return (
		<div className="space-y-6 text-center">
			<p role="status">{message}</p>
			<Button variant="outline" disabled={busy} onClick={() => void load()}>
				Refresh Purchase
			</Button>
			{purchase && purchase.purchaseId === purchaseId ? (
				<fieldset disabled={busy} className="min-w-0 space-y-6">
					<p className="break-words">Purchase reference: {purchase.purchaseId}</p>
					<p>Sandbox payment confirmed · {new Date(purchase.paidAt).toLocaleString()}</p>
					<dl className="space-y-3">
						<div>
							<dt>Captured</dt>
							<dd>{formatAftercareMoney(purchase.capturedMinorUnits)}</dd>
						</div>
						<div>
							<dt>Refunded</dt>
							<dd>{formatAftercareMoney(purchase.refundedMinorUnits)}</dd>
						</div>
						<div>
							<dt>Refund pending</dt>
							<dd>{formatAftercareMoney(purchase.pendingRefundMinorUnits)}</dd>
						</div>
					</dl>
					<h2 className="text-xl font-semibold">Orders and Bookings</h2>
					<p>Each component has its own fulfillment, cancellation and refund status.</p>
					{purchase.orders.map((order) => (
						<section key={order.orderId} className="space-y-2 border-t pt-5">
							<h3 className="font-semibold break-words">Order {order.orderId}</h3>
							<p>{order.state.replaceAll('_', ' ')}</p>
							<p>
								{order.lines.reduce((sum, l) => sum + l.quantity, 0)} items · {order.lines.reduce((sum, l) => sum + l.cancelledQuantity, 0)}{' '}
								cancelled
							</p>
							{aftercare?.orders
								.find((o) => o.orderId === order.orderId)
								?.lines.map((line) => (
									<div key={line.lineId} className="space-y-3 pt-4">
										<h4 className="break-words font-medium">{line.title}</h4>
										<p>{line.quantity} purchased units</p>
										<ComponentAftercare
											target={{ type: 'goods_line', lineId: line.lineId }}
											line={{ ...line, orderId: order.orderId }}
											refresh={load}
										/>
									</div>
								))}
						</section>
					))}
					{purchase.bookings.map((booking) => (
						<section key={booking.bookingId} className="space-y-2 border-t pt-5">
							<h3 className="font-semibold">
								{booking.snapshot.serviceTitle} · {booking.snapshot.optionLabel}
							</h3>
							<p className="break-words">Booking {booking.bookingId}</p>
							<p>{booking.state.replaceAll('_', ' ')}</p>
							<p>{booking.snapshot.mode === 'online' ? 'Online' : booking.snapshot.locationLabel}</p>
							<p>
								{appointmentDate(booking.snapshot.start, booking.snapshot.timezone)} ·{' '}
								{appointmentTime(booking.snapshot.start, booking.snapshot.end, booking.snapshot.timezone)} · {booking.snapshot.timezone}
							</p>
							{aftercare?.bookings.find((b) => b.bookingId === booking.bookingId) && (
								<ComponentAftercare
									target={{ type: 'booking', bookingId: booking.bookingId }}
									booking={booking}
									eligibility={aftercare.bookings.find((b) => b.bookingId === booking.bookingId)}
									refresh={load}
								/>
							)}
						</section>
					))}
					{purchase.addenda.map((a) => (
						<p key={a.additionId}>
							Appointment adjustment: {formatAftercareMoney(a.customerMinorUnits)} · {new Date(a.createdAt).toLocaleString()}
						</p>
					))}
					<h2 className="text-xl font-semibold">Original non-tax receipt</h2>
					<CheckoutReview snapshot={purchase.receipt.snapshot} />
					{purchase.invoices.length ? (
						<section className="space-y-3">
							<h2 className="text-xl font-semibold">Vendor invoices</h2>
							{purchase.invoices.map((invoice) => (
								<p key={invoice.invoiceId}>
									<a className="underline" href={invoice.documentUrl} target="_blank" rel="noopener noreferrer">
										Invoice {invoice.invoiceNumber} (external document)
									</a>
								</p>
							))}
						</section>
					) : null}
				</fieldset>
			) : null}
			<div className="flex flex-wrap justify-center gap-5">
				<Link href="/#customer-discovery-title" className="inline-block underline">
					Personalization controls
				</Link>
				<Link href="/cart" className="inline-block underline">
					Return to Cart
				</Link>
			</div>
		</div>
	)
}

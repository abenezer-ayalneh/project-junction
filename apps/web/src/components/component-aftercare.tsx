'use client'
import {
	BookingAmendmentResultSchema,
	BookingCancellationResultSchema,
	BookingJoinResultSchema,
	CaseIntakeSchema,
	CaseListSchema,
	CaseReadSchema,
	CaseResultSchema,
	GoodsCustomerPickupReadSchema,
	GoodsReturnReadSchema,
	GoodsReturnResultSchema,
	GoodsReturnSubmitCommandSchema,
	type MixedPurchaseReadSchema,
	PublicListingDetailSchema,
	type PurchaseAftercareSchema,
	ReviewReadSchema,
	ReviewResultSchema,
	ReviewSubmitSchema,
	type ReviewTargetSchema,
} from 'contracts'
import Link from 'next/link'
import { useRef, useState } from 'react'
import { z } from 'zod'

import { ServiceSelection } from '@/components/service-selection'
import { Button } from '@/components/ui/button'
import { aftercareRequest, formatAftercareMoney } from '@/lib/aftercare'

type Target = z.infer<typeof ReviewTargetSchema>
type Aftercare = z.infer<typeof PurchaseAftercareSchema>
type Booking = z.infer<typeof MixedPurchaseReadSchema>['bookings'][number]
function evidenceText(value: unknown): string {
	if (typeof value === 'string') return value
	if (Array.isArray(value)) return value.map(evidenceText).filter(Boolean).join(' · ')
	if (value && typeof value === 'object')
		return Object.entries(value)
			.filter(([key]) => ['statement', 'reason', 'evidence', 'instructions', 'note'].includes(key))
			.map(([, v]) => evidenceText(v))
			.filter(Boolean)
			.join(' · ')
	return ''
}
const field = 'mx-auto block w-full max-w-lg rounded-md border bg-background p-3 text-center'
export function ComponentAftercare({
	target,
	line,
	booking,
	eligibility,
	refresh,
}: {
	target: Target
	line?: Aftercare['orders'][number]['lines'][number] & { orderId: string }
	booking?: Booking
	eligibility?: Aftercare['bookings'][number]
	refresh: () => Promise<void>
}) {
	const [action, setAction] = useState(''),
		[busy, setBusy] = useState(false),
		[message, setMessage] = useState('')
	const [text, setText] = useState(''),
		[evidence, setEvidence] = useState(''),
		[quantity, setQuantity] = useState(1)
	const [reason, setReason] = useState<'change_of_mind' | 'fault' | 'wrong_item' | 'material_misdescription'>('fault'),
		[unused, setUnused] = useState(false)
	const [quality, setQuality] = useState(5),
		[vendor, setVendor] = useState(5),
		[staff, setStaff] = useState('')
	const [detail, setDetail] = useState<z.infer<typeof GoodsCustomerPickupReadSchema> | null>(null),
		[review, setReview] = useState<z.infer<typeof ReviewReadSchema> | null>(null)
	const [returned, setReturned] = useState<z.infer<typeof GoodsReturnReadSchema> | null>(null),
		[listing, setListing] = useState<z.infer<typeof PublicListingDetailSchema> | null>(null)
	const [joinUri, setJoinUri] = useState('')
	const running = useRef(false),
		retryKeys = useRef(new Map<string, string>())
	async function run(fn: () => Promise<void>) {
		if (running.current) return
		running.current = true
		setBusy(true)
		setMessage('')
		setJoinUri('')
		try {
			await fn()
		} catch (e) {
			setMessage(e instanceof Error ? e.message : 'Refresh this Purchase before retrying.')
		} finally {
			running.current = false
			setBusy(false)
		}
	}
	async function submit(event: React.FormEvent) {
		event.preventDefault()
		await run(async () => {
			const signature = JSON.stringify({ action, target, text, evidence, quantity, reason, unused, quality, vendor, staff, version: booking?.version })
			const key = retryKeys.current.get(signature) ?? crypto.randomUUID()
			retryKeys.current.set(signature, key)
			if (action === 'help' || action === 'dispute') {
				const body = CaseIntakeSchema.parse({
					kind: action === 'help' ? 'support' : 'dispute',
					target: target.type === 'goods_line' ? { ...target, quantity } : target,
					reason: text,
					evidence: [{ category: 'customer_statement', statement: evidence }],
				})
				const result = await aftercareRequest('cases', (v) => CaseResultSchema.parse(v), body, key)
				setMessage(`Case ${result.id}: ${result.state}. View case history below.`)
				setCaseId(result.id)
			} else if (action === 'review') {
				const body = ReviewSubmitSchema.parse({
					target,
					qualityRating: quality,
					vendorRating: vendor,
					text,
					...(booking && staff.trim() ? { staffFeedback: staff } : {}),
				})
				setReview(await aftercareRequest('reviews', (v) => ReviewResultSchema.parse(v), body, key))
				setMessage('Review submitted for moderation.')
			} else if (action === 'return' && line) {
				const body = GoodsReturnSubmitCommandSchema.parse({ lineId: line.lineId, quantity, reason, unused, evidence })
				setReturned(await aftercareRequest(`customer/goods/orders/${line.orderId}/returns`, (v) => GoodsReturnResultSchema.parse(v), body, key))
				setMessage('Return requested. Follow the approved instructions before shipping.')
			} else if (action === 'cancel' && booking) {
				const result = await aftercareRequest(
					`customer/bookings/${booking.bookingId}/cancel`,
					(v) => BookingCancellationResultSchema.parse(v),
					{ expectedVersion: booking.version, reason: text },
					key,
				)
				setMessage(`Booking cancelled. Refund ${formatAftercareMoney(result.refundCents)}; refresh for settlement status.`)
			}
			setAction('')
			await refresh()
		})
	}
	const [caseId, setCaseId] = useState(''),
		[cases, setCases] = useState<z.infer<typeof CaseListSchema>['cases']>([]),
		[caseDetail, setCaseDetail] = useState<z.infer<typeof CaseReadSchema> | null>(null)
	const canReview = line?.canReview ?? eligibility?.canReview
	const reviewId = line?.reviewId ?? eligibility?.reviewId
	return (
		<div className="space-y-4">
			<div className="flex flex-wrap justify-center gap-3">
				<Button
					variant="outline"
					disabled={busy}
					onClick={() =>
						void run(async () => {
							if (line)
								setDetail(
									await aftercareRequest(`customer/goods/orders/${line.orderId}/fulfillment`, (v) => GoodsCustomerPickupReadSchema.parse(v)),
								)
							if (booking)
								setMessage(
									`Booking ${booking.bookingId}: ${booking.state}. Original policy: ${booking.snapshot.policy.template}. ${booking.customerAmendments ?? 0} amendments used.`,
								)
						})
					}>
					{line ? 'View Order' : 'View Booking'}
				</Button>
				<Button variant="outline" disabled={busy} onClick={() => setAction('help')}>
					Get help
				</Button>
				<Button variant="outline" disabled={busy} onClick={() => setAction('dispute')}>
					Open dispute
				</Button>
				{line && line.returnQuantity > 0 && (
					<Button variant="outline" disabled={busy} onClick={() => setAction('return')}>
						Request return
					</Button>
				)}
				{eligibility?.canCancel && (
					<Button variant="outline" disabled={busy} onClick={() => setAction('cancel')}>
						Cancel Booking
					</Button>
				)}
				{eligibility?.canAmend && booking && (
					<Button
						variant="outline"
						disabled={busy}
						onClick={() =>
							void run(async () => {
								setListing(await aftercareRequest(`public/listings/${booking.snapshot.listingId}`, (v) => PublicListingDetailSchema.parse(v)))
								setAction('amend')
							})
						}>
						Amend Booking
					</Button>
				)}
				{eligibility?.canJoin && booking && (
					<Button
						disabled={busy}
						onClick={() =>
							void run(async () => {
								const r = await aftercareRequest(
									`customer/bookings/${booking.bookingId}/join`,
									(v) => BookingJoinResultSchema.parse(v),
									{ expectedVersion: booking.version },
									crypto.randomUUID(),
								)
								setJoinUri(r.uri)
							})
						}>
						Join appointment
					</Button>
				)}
				{canReview && (
					<Button variant="outline" disabled={busy} onClick={() => setAction('review')}>
						Leave a review
					</Button>
				)}
				{reviewId && (
					<Button
						variant="outline"
						disabled={busy}
						onClick={() => void run(async () => setReview(await aftercareRequest(`reviews/${reviewId}`, (v) => ReviewReadSchema.parse(v))))}>
						View review
					</Button>
				)}
			</div>
			{line?.changeOfMindUntil && (
				<p className="text-sm">
					Unused change-of-mind goods: before {new Date(line.changeOfMindUntil).toLocaleString()}. Fault protection: before{' '}
					{new Date(line.faultUntil ?? '').toLocaleString()}. Exchanges require a return/refund and a fresh Purchase.
				</p>
			)}
			{eligibility && (
				<p className="text-sm">
					Staff: {eligibility.staffName}
					{eligibility.meetingState ? ` · Meeting: ${eligibility.meetingState.replaceAll('_', ' ')}` : ''}
				</p>
			)}
			{joinUri &&
				(/^https:\/\//.test(joinUri) ? (
					<a className="underline" href={joinUri} target="_blank" rel="noopener noreferrer">
						Open appointment
					</a>
				) : (
					<p>Appointment join recorded. Local meeting reference: {joinUri}</p>
				))}
			{message && (
				<p role="status" className="break-words">
					{message}
				</p>
			)}
			{action && action !== 'amend' && (
				<form
					onSubmit={(e) => void submit(e)}
					className="space-y-4"
					aria-label={`${action} for ${target.type === 'booking' ? target.bookingId : target.lineId}`}>
					<h4 className="font-semibold">
						{action === 'cancel'
							? 'Confirm cancellation'
							: action === 'review'
								? 'Review this component'
								: action === 'return'
									? 'Return this goods line'
									: 'Component support'}
					</h4>
					{action === 'cancel' && (
						<p>
							This cancels only this Booking and releases its appointment. Current original-policy refund:{' '}
							{formatAftercareMoney(eligibility?.cancellationRefundCents ?? 0)}. Other Orders and Bookings remain unchanged.
						</p>
					)}
					{line && ['help', 'dispute', 'return'].includes(action) && (
						<label className="block">
							Quantity
							<input
								className={field}
								type="number"
								min={1}
								max={action === 'return' ? line.returnQuantity : line.quantity}
								value={quantity}
								onChange={(e) => setQuantity(Number(e.target.value))}
								required
							/>
						</label>
					)}
					{action === 'return' ? (
						<>
							<label className="block">
								Return reason
								<select className={field} value={reason} onChange={(e) => setReason(e.target.value as typeof reason)}>
									<option value="fault">Fault</option>
									<option value="wrong_item">Wrong item</option>
									<option value="material_misdescription">Material misdescription</option>
									{line?.changeOfMindUntil && Date.now() < Date.parse(line.changeOfMindUntil) && (
										<option value="change_of_mind">Change of mind</option>
									)}
								</select>
							</label>
							<label className="block">
								<input type="checkbox" checked={unused} onChange={(e) => setUnused(e.target.checked)} /> Goods are unused
							</label>
						</>
					) : (
						<label className="block">
							{action === 'review' ? 'Review text' : 'Reason'}
							<textarea
								aria-label={action === 'review' ? 'Review text' : 'Reason'}
								className={field}
								value={text}
								onChange={(e) => setText(e.target.value)}
								minLength={action === 'cancel' ? 1 : 10}
								maxLength={action === 'cancel' ? 500 : 4000}
								required
							/>
						</label>
					)}
					{['help', 'dispute', 'return'].includes(action) && (
						<label className="block">
							Private evidence
							<textarea
								className={field}
								value={evidence}
								onChange={(e) => setEvidence(e.target.value)}
								minLength={10}
								maxLength={4000}
								required
							/>
						</label>
					)}
					{action === 'review' && (
						<>
							<p>Public reviews require moderation. Ratings apply to this offering and Vendor.</p>
							{[
								['Offering quality', quality, setQuality],
								['Vendor rating', vendor, setVendor],
							].map(([label, value, setter]) => (
								<label className="block" key={String(label)}>
									{String(label)}
									<select className={field} value={Number(value)} onChange={(e) => (setter as typeof setQuality)(Number(e.target.value))}>
										{[1, 2, 3, 4, 5].map((n) => (
											<option key={n} value={n}>
												{n} / 5
											</option>
										))}
									</select>
								</label>
							))}
							{booking && (
								<label className="block">
									Private Staff feedback (optional)
									<textarea className={field} value={staff} minLength={10} maxLength={4000} onChange={(e) => setStaff(e.target.value)} />
								</label>
							)}
						</>
					)}
					<div className="flex justify-center gap-3">
						<Button disabled={busy} type="submit">
							{busy ? 'Submitting…' : action === 'cancel' ? 'Confirm cancellation' : 'Submit'}
						</Button>
						<Button type="button" variant="ghost" disabled={busy} onClick={() => setAction('')}>
							Close form
						</Button>
					</div>
				</form>
			)}
			{action === 'amend' && listing && booking && (
				<>
					<p>
						Choose the replacement appointment. The original policy allows {booking.snapshot.policy.amendmentLimit} amendments. Current price:{' '}
						{formatAftercareMoney(booking.snapshot.priceCents)}.
					</p>
					<ServiceSelection
						listing={listing}
						amendment={{
							originalPrice: booking.snapshot.priceCents,
							confirm: async (selection) => {
								await aftercareRequest(
									`customer/bookings/${booking.bookingId}/amend`,
									(v) => BookingAmendmentResultSchema.parse(v),
									{ expectedVersion: booking.version, selection, extraPaymentOutcome: 'succeeded' },
									crypto.randomUUID(),
								)
								setAction('')
								await refresh()
							},
						}}
					/>
					<Button variant="ghost" onClick={() => setAction('')}>
						Close amendment
					</Button>
				</>
			)}
			{detail && (
				<div className="space-y-2">
					<p>Fulfillment: {detail.state.replaceAll('_', ' ')}</p>
					{detail.collectionProof && (
						<>
							<p>Private collection code: {detail.collectionProof.code}</p>
							<img className="mx-auto size-40" src={detail.collectionProof.qrSvgDataUri} alt="Private pickup QR code" />
						</>
					)}
					<Button variant="ghost" onClick={() => setDetail(null)}>
						Hide Order details
					</Button>
				</div>
			)}
			{line?.returns.map((r) => (
				<Button
					key={r.returnId}
					variant="outline"
					disabled={busy}
					onClick={() =>
						void run(async () => setReturned(await aftercareRequest(`customer/goods/returns/${r.returnId}`, (v) => GoodsReturnReadSchema.parse(v))))
					}>
					View return: {r.state.replaceAll('_', ' ')}
				</Button>
			))}
			{returned && (
				<div className="space-y-2">
					<p>
						Return: {returned.state.replaceAll('_', ' ')} · {returned.quantity} units · Logistics paid by {returned.logisticsPayer}
					</p>
					{returned.events.map((e) => (
						<p key={e.version} className="break-words">
							{e.action}: {evidenceText(e.evidence)}
						</p>
					))}
					{returned.refund && (
						<p>
							Refund {formatAftercareMoney(returned.refund.amountCents)}: {returned.refund.state}
						</p>
					)}
					{returned.state === 'approved' && (
						<Button
							disabled={busy}
							onClick={() =>
								void run(async () => {
									if (evidence.trim().length < 10) throw new Error('Enter shipping evidence (at least 10 characters).')
									setReturned(
										await aftercareRequest(
											`customer/goods/returns/${returned.returnId}/actions`,
											(v) => GoodsReturnResultSchema.parse(v),
											{ action: 'ship', evidence },
											crypto.randomUUID(),
										),
									)
									await refresh()
								})
							}>
							Confirm return shipped
						</Button>
					)}
					{returned.state === 'approved' && (
						<label className="block">
							Shipping evidence
							<textarea className={field} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
						</label>
					)}
				</div>
			)}
			{review && (
				<div>
					<p>
						Review: {review.state} · Appeal: {review.appealState}
					</p>
					<p>{review.text}</p>
					{review.staffFeedback && <p>Private Staff feedback: {review.staffFeedback}</p>}
					{['hidden', 'rejected'].includes(review.state) && review.appealState === 'none' && (
						<>
							<label className="block">
								Appeal reason
								<textarea className={field} value={text} onChange={(e) => setText(e.target.value)} />
							</label>
							<Button
								disabled={busy}
								onClick={() =>
									void run(async () => {
										if (text.trim().length < 10) throw new Error('Enter an appeal reason (at least 10 characters).')
										setReview(
											await aftercareRequest(
												`reviews/${review.id}/commands`,
												(v) => ReviewResultSchema.parse(v),
												{ action: 'appeal', expectedVersion: review.version, reason: text },
												crypto.randomUUID(),
											),
										)
									})
								}>
								Appeal review decision
							</Button>
						</>
					)}
				</div>
			)}
			<Button
				variant="outline"
				disabled={busy}
				onClick={() =>
					void run(async () => {
						const result = await aftercareRequest('cases', (v) => CaseListSchema.parse(v))
						setCases(
							result.cases.filter(
								(c) =>
									c.target.type === target.type &&
									(c.target.type === 'goods_line' && target.type === 'goods_line'
										? c.target.lineId === target.lineId
										: c.target.type === 'booking' && target.type === 'booking' && c.target.bookingId === target.bookingId),
							),
						)
						if (!result.cases.length) setMessage('No cases in the current account scope.')
					})
				}>
				Load component cases
			</Button>
			{cases.map((c) => (
				<Button
					key={c.id}
					variant="outline"
					disabled={busy}
					onClick={() =>
						void run(async () => {
							setCaseId(c.id)
							setCaseDetail(await aftercareRequest(`cases/${c.id}`, (v) => CaseReadSchema.parse(v)))
						})
					}>
					View {c.kind} case: {c.state.replaceAll('_', ' ')}
				</Button>
			))}

			{caseId && (
				<Button
					variant="outline"
					disabled={busy}
					onClick={() => void run(async () => setCaseDetail(await aftercareRequest(`cases/${caseId}`, (v) => CaseReadSchema.parse(v))))}>
					View case history
				</Button>
			)}
			{caseDetail && (
				<div>
					<p>Case: {caseDetail.state}</p>
					{caseDetail.events.map((e) => (
						<p className="break-words" key={e.version}>
							{e.actorRole} · {e.action}: {evidenceText(e.payload)}
						</p>
					))}
				</div>
			)}
			<Link href="/notifications" className="inline-block underline">
				Notifications and opt-in controls
			</Link>
		</div>
	)
}

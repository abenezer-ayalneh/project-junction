'use client'
import { ReviewPublicListSchema } from 'contracts'
import { useEffect, useState } from 'react'
import { z } from 'zod'

import { Button } from '@/components/ui/button'
import { aftercareRequest } from '@/lib/aftercare'

export function PublicReputation({ type, id }: { type: 'listings' | 'vendors'; id: string }) {
	const [data, setData] = useState<z.infer<typeof ReviewPublicListSchema> | null>(null)
	const [message, setMessage] = useState('Loading reviews…'),
		[attempt, setAttempt] = useState(0)
	useEffect(() => {
		let current = true
		setData(null)
		void aftercareRequest(`${type}/${id}/reviews`, (v) => ReviewPublicListSchema.parse(v))
			.then((v) => {
				if (current) {
					setData(v)
					setMessage('')
				}
			})
			.catch(() => {
				if (current) setMessage('Reviews could not be loaded.')
			})
		return () => {
			current = false
		}
	}, [type, id, attempt])
	return (
		<section className="space-y-4 text-center" aria-label="Verified reviews">
			<h2 className="text-xl font-semibold">Verified reviews</h2>
			{message && <p role="status">{message}</p>}
			{!data && (
				<Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
					Refresh reviews
				</Button>
			)}
			{data &&
				(data.reputation.count ? (
					<p>
						{data.reputation.count} verified reviews · {type === 'listings' && <>Quality {data.reputation.qualityRating?.toFixed(1)} / 5 · </>}
						Vendor {data.reputation.vendorRating?.toFixed(1)} / 5
					</p>
				) : (
					<p>No published verified reviews.</p>
				))}
			{data?.reviews.map((r) => (
				<article key={r.id} className="space-y-2 border-t pt-4">
					<p>
						Verified completed purchase · Quality {r.qualityRating} / 5 · Vendor {r.vendorRating} / 5
					</p>
					<p className="whitespace-pre-wrap break-words">{r.text}</p>
				</article>
			))}
		</section>
	)
}

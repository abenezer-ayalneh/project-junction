export async function aftercareRequest<T>(path: string, parse: (value: unknown) => T, body?: unknown, key?: string): Promise<T> {
	if (!navigator.onLine) throw new Error('You are offline. Reconnect and refresh the Purchase before trying again.')
	let response: Response
	try {
		response = await fetch(`/v1/${path}`, {
			cache: 'no-store',
			credentials: 'same-origin',
			...(body === undefined
				? {}
				: { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) }),
		})
	} catch {
		throw new Error('The result could not be confirmed. Refresh the Purchase before retrying.')
	}
	if (!response.ok)
		throw new Error(
			response.status === 401 || response.status === 403
				? 'Sign in with the Customer account that owns this Purchase.'
				: response.status === 409
					? 'This component changed or the action is no longer eligible. Refresh the Purchase before trying again.'
					: 'The result could not be confirmed. Refresh the Purchase before retrying.',
		)
	return parse(await response.json())
}

export function formatAftercareMoney(minorUnits: number): string {
	return new Intl.NumberFormat('en-ET', { style: 'currency', currency: 'ETB', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minorUnits / 100)
}

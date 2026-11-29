import type { ConfigError } from './errors'

const CANONICAL_HEADER_NAMES: Record<string, string> = {
	'content-type': 'Content-Type',
	authorization: 'Authorization',
	accept: 'Accept',
	'user-agent': 'User-Agent',
	'x-request-id': 'X-Request-Id',
	'x-correlation-id': 'X-Correlation-Id'
}

const REQUEST_ID_HEADERS = [
	'x-request-id',
	'x-correlation-id',
	'request-id',
	'cf-ray',
	'x-amzn-requestid',
	'x-trace-id'
] as const

// Matches application/json, text/json and RFC 6839 +json subtypes (e.g. application/vnd.api+json).
const JSON_CONTENT_TYPE_RE = /\b(?:application|text)\/(?:[\w.+-]+\+)?json\b/i

/**
 * Normalize headers to canonical case so lookups are deterministic. Later
 * occurrences of the same header (case-insensitive) win.
 */
export function normalizeHeaders(
	headers: Record<string, string>
): Record<string, string> {
	const result: Record<string, string> = {}
	const lowerToCanonical = new Map<string, string>()
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.toLowerCase()
		const canonical = CANONICAL_HEADER_NAMES[lower] ?? key
		const existing = lowerToCanonical.get(lower)
		if (existing && existing !== canonical) delete result[existing]
		lowerToCanonical.set(lower, canonical)
		result[canonical] = value
	}
	return result
}

export function getHeader(
	headers: Record<string, string>,
	name: string
): string | undefined {
	const lower = name.toLowerCase()
	const canonical = CANONICAL_HEADER_NAMES[lower]
	if (canonical !== undefined && headers[canonical] !== undefined) {
		return headers[canonical]
	}
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === lower) return v
	}
	return undefined
}

export function extractRequestId(
	headers: Record<string, string>
): string | undefined {
	for (const name of REQUEST_ID_HEADERS) {
		const value = getHeader(headers, name)
		if (value) return value
	}
	return undefined
}

export function hasJsonContentType(headers: Record<string, string>): boolean {
	const ct = getHeader(headers, 'content-type') ?? ''
	return JSON_CONTENT_TYPE_RE.test(ct)
}

export function buildFetchBody(
	body: unknown,
	headers: Record<string, string>,
	configError?: (msg: string) => ConfigError
): RequestInit['body'] {
	if (body === undefined || body === null) return undefined
	if (
		body instanceof FormData ||
		body instanceof Blob ||
		body instanceof URLSearchParams
	) {
		return body
	}
	if (hasJsonContentType(headers)) return JSON.stringify(body)
	const isJsonLike =
		Array.isArray(body) ||
		(typeof body === 'object' &&
			(Object.getPrototypeOf(body) === Object.prototype ||
				Object.getPrototypeOf(body) === null))
	// Objects and arrays default to JSON when no Content-Type was chosen.
	if (isJsonLike && getHeader(headers, 'content-type') === undefined) {
		headers['Content-Type'] = 'application/json'
		return JSON.stringify(body)
	}
	if (isJsonLike && configError) {
		throw configError(
			'Request body is a plain object but Content-Type is not application/json'
		)
	}
	return body as RequestInit['body']
}

export function getHeadersAsObject(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {}
	headers.forEach((value, key) => {
		result[key] = value
	})
	return result
}

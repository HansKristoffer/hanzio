import type { ApiErrorContext } from './shared'

const SENSITIVE_HEADER_KEYS = new Set([
	'authorization',
	'proxy-authorization',
	'cookie',
	'set-cookie',
	'api-key',
	'x-api-key',
	'x-api-secret',
	'x-auth-token',
	'x-access-token',
	'x-secret-key'
])

const SENSITIVE_BODY_KEYS = new Set([
	'password',
	'token',
	'accesstoken',
	'access_token',
	'refreshtoken',
	'refresh_token',
	'secret',
	'client_secret',
	'clientsecret',
	'apikey',
	'api_key'
])

// Query strings also carry API keys and presigned-URL signatures.
const SENSITIVE_QUERY_KEYS = new Set([
	...SENSITIVE_BODY_KEYS,
	'key',
	'code',
	'sig',
	'signature',
	'x-amz-signature',
	'x-amz-credential',
	'x-amz-security-token'
])

export function redactHeaders(
	headers: Record<string, string> | undefined
): Record<string, string> | undefined {
	if (!headers) return undefined
	const out: Record<string, string> = {}
	for (const [k, v] of Object.entries(headers)) {
		if (SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
			out[k] = '[REDACTED]'
		} else {
			out[k] = v
		}
	}
	return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false
	}
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

/** Recursively replaces sensitive keys in plain objects, arrays and URLSearchParams. */
export function redactValue(
	value: unknown,
	seen: WeakSet<object> = new WeakSet()
): unknown {
	if (value === null || typeof value !== 'object') return value
	if (value instanceof URLSearchParams) {
		const out = new URLSearchParams()
		for (const [k, v] of value.entries()) {
			out.append(k, SENSITIVE_BODY_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : v)
		}
		return out
	}
	if (seen.has(value)) return value
	if (Array.isArray(value)) {
		seen.add(value)
		return value.map((item) => redactValue(item, seen))
	}
	if (!isPlainObject(value)) return value

	seen.add(value)
	const out: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(value)) {
		if (SENSITIVE_BODY_KEYS.has(key.toLowerCase())) {
			out[key] = '[REDACTED]'
		} else {
			out[key] = redactValue(item, seen)
		}
	}
	return out
}

export function isSensitivePath(
	path: readonly (string | number)[],
	target?: 'body' | 'query' | 'params' | 'headers' | 'input'
): boolean {
	for (const segment of path) {
		if (typeof segment !== 'string') continue
		const lower = segment.toLowerCase()
		if (target === 'headers' && SENSITIVE_HEADER_KEYS.has(lower)) return true
		if (target === 'query' && SENSITIVE_QUERY_KEYS.has(lower)) return true
		if (SENSITIVE_BODY_KEYS.has(lower) || SENSITIVE_HEADER_KEYS.has(lower)) {
			return true
		}
	}
	return false
}

/** Replaces values of sensitive query parameters (`?api_key=…`) in a URL. */
export function redactUrl(url: string): string {
	const queryStart = url.indexOf('?')
	if (queryStart === -1) return url

	const hashStart = url.indexOf('#', queryStart)
	const queryEnd = hashStart === -1 ? url.length : hashStart
	const query = url.slice(queryStart + 1, queryEnd)
	const redacted = query
		.split('&')
		.map((pair) => {
			const [key = ''] = pair.split('=', 1)
			return SENSITIVE_QUERY_KEYS.has(decodeKey(key).toLowerCase())
				? `${key}=[REDACTED]`
				: pair
		})
		.join('&')

	const prefix = url.slice(0, queryStart + 1)
	const fragment = hashStart === -1 ? '' : url.slice(hashStart)
	return `${prefix}${redacted}${fragment}`
}

// Query keys are form-encoded, so a `+` in a key stands for a space.
function decodeKey(key: string): string {
	try {
		return decodeURIComponent(key.replace(/\+/g, ' '))
	} catch {
		// A malformed escape is kept as written, so the raw key is what gets checked.
		return key
	}
}

export function defaultRedactContext(ctx: ApiErrorContext): ApiErrorContext {
	return {
		...ctx,
		url: redactUrl(ctx.url),
		requestHeaders: redactHeaders(ctx.requestHeaders),
		requestBody: redactValue(ctx.requestBody),
		meta: ctx.meta
	}
}

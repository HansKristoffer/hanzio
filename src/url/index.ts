export type UrlQueryValue = string | number | boolean | null | undefined
export type UrlQueryParams = Record<
	string,
	UrlQueryValue | readonly UrlQueryValue[]
>

const SCHEME_RE = /^[a-z][a-z\d+.-]*:\/\//i
const RETRY_AFTER_SECONDS_RE = /^-?(?:\d+\.?\d*|\.\d+)$/

/**
 * Serializes query params. Arrays repeat the key (`a=1&a=2`); `null` and
 * `undefined` are skipped. Returns the string without a leading `?`.
 */
export function buildQueryString<
	T extends object & {
		[K in keyof T]: UrlQueryValue | readonly UrlQueryValue[]
	}
>(params: T, options: { encode?: boolean | undefined } = {}): string {
	const record = params as Record<
		string,
		UrlQueryValue | readonly UrlQueryValue[]
	>
	if (options.encode === false) {
		let out = ''
		for (const key of Object.keys(record)) {
			const value = record[key]
			if (Array.isArray(value)) {
				const items = value as readonly UrlQueryValue[]
				for (let i = 0; i < items.length; i++) {
					const item = items[i]
					if (item != null) {
						out += out ? `&${key}=${String(item)}` : `${key}=${String(item)}`
					}
				}
			} else if (value != null) {
				out += out ? `&${key}=${String(value)}` : `${key}=${String(value)}`
			}
		}
		return out
	}

	const search = new URLSearchParams()
	for (const key of Object.keys(record)) {
		const value = record[key]
		if (Array.isArray(value)) {
			const items = value as readonly UrlQueryValue[]
			for (let i = 0; i < items.length; i++) {
				const item = items[i]
				if (item != null) search.append(key, String(item))
			}
		} else if (value != null) {
			search.append(key, String(value))
		}
	}
	return search.toString()
}

/**
 * Replaces `:name` placeholders with encoded values. Throws when a placeholder
 * has no value. Only `:` followed by a letter or `_` counts, so ports like
 * `:8080` are left alone.
 */
export function replacePathParams(
	path: string,
	params: Record<string, string | number | boolean | undefined> = {}
): string {
	return path.replace(/:([A-Za-z_]\w*)/g, (_, key: string) => {
		const value = Object.hasOwn(params, key) ? params[key] : undefined
		if (value === undefined) {
			throw new Error(`Missing required path parameter: ${key}`)
		}
		return encodeURIComponent(String(value))
	})
}

/** Joins base and path with exactly one `/`, fills `:params`, appends query. */
export function buildUrl<
	Q extends object & {
		[K in keyof Q]: UrlQueryValue | readonly UrlQueryValue[]
	} = UrlQueryParams
>(
	base: string,
	path = '',
	options: {
		params?: Record<string, string | number | boolean | undefined> | undefined
		query?: Q | undefined
	} = {}
): string {
	let joined: string
	if (path) {
		const baseHashIdx = base.indexOf('#')
		const baseWithoutHash =
			baseHashIdx === -1 ? base : base.slice(0, baseHashIdx)
		const baseHash = baseHashIdx === -1 ? '' : base.slice(baseHashIdx)
		const cleanPath = path.replace(/^\/+/, '')
		joined = `${trimTrailingSlash(baseWithoutHash)}/${cleanPath}${cleanPath.includes('#') ? '' : baseHash}`
	} else {
		joined = base
	}
	const url = replacePathParams(joined, options.params)
	const query = options.query ? buildQueryString(options.query) : ''
	if (!query) return url
	const hashIdx = url.indexOf('#')
	const beforeHash = hashIdx === -1 ? url : url.slice(0, hashIdx)
	const hash = hashIdx === -1 ? '' : url.slice(hashIdx)
	return `${beforeHash}${beforeHash.includes('?') ? '&' : '?'}${query}${hash}`
}

/**
 * Normalizes a domain or URL to its origin: adds `https://` when no scheme is
 * given and strips any path, query or trailing slash.
 */
export function normalizeDomain(input: string): string {
	const trimmed = input.trim()
	if (trimmed.length === 0) {
		throw new TypeError(`Invalid domain or URL: ${JSON.stringify(input)}`)
	}
	const withScheme = SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`
	const { origin } = new URL(withScheme)
	if (origin === 'null') {
		throw new TypeError(`Invalid domain or URL: ${JSON.stringify(input)}`)
	}
	return origin
}

/** Accepts a bare domain (`example.com`) or a full URL. */
export function getDomainFaviconUrl(domainOrUrl: string, size = 128): string {
	const trimmed = domainOrUrl.trim()
	let domain = trimmed
	try {
		const { hostname } = new URL(
			SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`
		)
		if (hostname) domain = hostname
	} catch {
		// Not a URL; use the input as-is.
	}
	return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(
		domain
	)}&sz=${size}`
}

/** Removes trailing slashes: `'https://x.com/a/'` → `'https://x.com/a'`. */
export function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, '')
}

/** Prefixes `/` unless the path already starts with one. */
export function ensureLeadingSlash(path: string): string {
	return path.startsWith('/') ? path : `/${path}`
}

type MailtoRecipients = string | readonly string[]

/**
 * Builds a `mailto:` link. Spaces become `%20` (not `+`, which mail clients
 * show literally) and body line breaks become `%0D%0A`.
 */
export function buildMailto(options: {
	to?: MailtoRecipients | undefined
	cc?: MailtoRecipients | undefined
	bcc?: MailtoRecipients | undefined
	subject?: string | undefined
	body?: string | undefined
}): string {
	const { to, cc, bcc, subject, body } = options
	let headers = ''
	const append = (key: string, value: string) => {
		if (!value) return
		headers += headers ? `&${key}=${value}` : `${key}=${value}`
	}
	if (cc) append('cc', recipients(cc))
	if (bcc) append('bcc', recipients(bcc))
	if (subject) append('subject', encodeURIComponent(subject))
	if (body) append('body', encodeURIComponent(body.replace(/\r?\n/g, '\r\n')))
	const toPart = to ? recipients(to) : ''
	return headers ? `mailto:${toPart}?${headers}` : `mailto:${toPart}`
}

function recipients(value: MailtoRecipients): string {
	if (typeof value === 'string') {
		const trimmed = value.trim()
		return trimmed ? encodeURIComponent(trimmed).replace(/%40/g, '@') : ''
	}
	let out = ''
	for (let i = 0; i < value.length; i++) {
		const trimmed = value[i]!.trim()
		if (!trimmed) continue
		const encoded = encodeURIComponent(trimmed).replace(/%40/g, '@')
		out += out ? `,${encoded}` : encoded
	}
	return out
}

/**
 * Milliseconds to wait from a `Retry-After` header: delta-seconds (fractions
 * allowed) or an HTTP date relative to `now`. Past dates and negative values
 * give `0`; a missing or invalid value gives `undefined`.
 */
export function parseRetryAfter(
	value: string | null | undefined,
	now = Date.now()
): number | undefined {
	const trimmed = value?.trim()
	if (!trimmed) return undefined
	if (RETRY_AFTER_SECONDS_RE.test(trimmed)) {
		const ms = Number(trimmed) * 1000
		return Number.isFinite(ms) ? Math.max(0, ms) : undefined
	}
	const date = Date.parse(trimmed)
	const ms = date - now
	return Number.isFinite(ms) ? Math.max(0, ms) : undefined
}

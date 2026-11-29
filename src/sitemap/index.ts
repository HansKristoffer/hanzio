import PQueue from '../p-queue'
import { anySignal } from '../promise'
import { normalizeDomain } from '../url'

/** Substring, RegExp, or predicate. */
export type SitemapUrlFilter = string | RegExp | ((url: string) => boolean)

export interface SitemapOptions {
	/** Only follow nested sitemaps (from a `<sitemapindex>`) that match. */
	filterIndexes?: SitemapUrlFilter | undefined
	/** Only keep page URLs (from a `<urlset>`) that match. */
	filterUrls?: SitemapUrlFilter | undefined
	concurrency?: number | undefined
	maxDepth?: number | undefined
	/** Stop once this many URLs have been collected. */
	maxUrls?: number | undefined
	/** Per-request timeout in ms. */
	timeout?: number | undefined
	userAgent?: string | undefined
	fetch?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined
	/** Called for failed robots.txt/sitemap requests. Defaults to `console.warn`. */
	onError?: ((url: string, error: unknown) => void) | undefined
	/** Drop page URLs that robots.txt disallows for `userAgent`. Defaults to `false`. */
	respectRobots?: boolean | undefined
}

/** The robots.txt rules that apply to one user agent. */
export interface RobotsRules {
	allow: string[]
	disallow: string[]
	/** Every `Sitemap:` line, whatever group it is in. */
	sitemaps: string[]
	crawlDelaySec?: number
}

export interface SitemapEntry {
	loc: string
	lastmod?: string
}

type RequestFn = (url: string, method?: string) => Promise<Response>

const COMMON_LOCATIONS = [
	'/sitemap.xml',
	'/sitemap_index.xml',
	'/sitemap/',
	'/sitemaps.xml',
	'/sitemap/sitemap.xml'
]

const XML_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'"
}

const XML_COMMENT_RE = /<!--[\s\S]*?-->/g
const SITEMAP_INDEX_RE = /<(?:[\w-]+:)?sitemapindex[\s>]/i
const ENTRY_BLOCK_RE =
	/<((?:[\w-]+:)?(?:url|sitemap))(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/\1\s*>/gi
const LOC_RE =
	/<(loc)(?:\s[^>]*)?(?<!\/)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1\s*>/i
const PREFIXED_LOC_RE =
	/<((?:[\w-]+:)?loc)(?:\s[^>]*)?(?<!\/)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1\s*>/i
const LASTMOD_RE =
	/<(lastmod)(?:\s[^>]*)?(?<!\/)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1\s*>/i
const PREFIXED_LASTMOD_RE =
	/<((?:[\w-]+:)?lastmod)(?:\s[^>]*)?(?<!\/)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1\s*>/i

// The regex only captures the five named entities above or a numeric reference.
const decodeEntity = (entity: string) => {
	if (entity[0] !== '#') return XML_ENTITIES[entity]!

	const isHex = entity[1] === 'x' || entity[1] === 'X'
	const codePoint = isHex
		? Number.parseInt(entity.slice(2), 16)
		: Number(entity.slice(1))
	if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
		return `&${entity};`
	}
	return String.fromCodePoint(codePoint)
}

const decodeXml = (value: string) =>
	value.replace(
		/&(#[xX][\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
		(_, entity: string) => decodeEntity(entity)
	)

const extractTagText = (
	block: string,
	plainRe: RegExp,
	prefixedRe: RegExp
): string | undefined => {
	const match = plainRe.exec(block) ?? prefixedRe.exec(block)
	if (!match) return undefined
	return (match[2] ?? decodeXml(match[3]!)).trim()
}

const isHttpUrl = (candidate: string): boolean => {
	try {
		const { protocol } = new URL(candidate)
		return protocol === 'http:' || protocol === 'https:'
	} catch {
		return false
	}
}

const matchesFilter = (filter: SitemapUrlFilter | undefined, url: string) => {
	if (filter === undefined) return true
	if (typeof filter === 'string') return url.includes(filter)
	if (typeof filter === 'function') return filter(url)
	return url.search(filter) !== -1
}

const defaultOnError = (url: string, error: unknown) =>
	console.warn(
		`Failed to fetch ${url}:`,
		error instanceof Error ? error.message : 'Unknown error'
	)

let textDecoder: TextDecoder | undefined

/** Reads a response as text, gunzipping it if the body is still gzip (e.g. `.xml.gz`). */
const readBody = async (response: Response): Promise<string> => {
	const bytes = new Uint8Array(await response.arrayBuffer())
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
		textDecoder ??= new TextDecoder()
		return textDecoder.decode(bytes)
	}
	return new Response(
		new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
	).text()
}

/** Parses `<url>`/`<sitemap>` entries and whether the document is a sitemap index. */
const parseSitemap = (xml: string) => {
	const stripped = xml.replace(XML_COMMENT_RE, '')
	const isIndex = SITEMAP_INDEX_RE.test(stripped)
	const entries: SitemapEntry[] = []

	for (const match of stripped.matchAll(ENTRY_BLOCK_RE)) {
		const block = match[2]!
		const loc = extractTagText(block, LOC_RE, PREFIXED_LOC_RE)
		if (!loc) continue
		const lastmod = extractTagText(block, LASTMOD_RE, PREFIXED_LASTMOD_RE)
		entries.push(lastmod ? { loc, lastmod } : { loc })
	}

	return { isIndex, entries }
}

type RobotsGroup = Omit<RobotsRules, 'sitemaps'> & { agents: string[] }

// RFC 9309 product token: `Googlebot/2.1` and `googlebot` both match `googlebot`.
const productToken = (userAgent: string) =>
	userAgent.trim() === '*'
		? '*'
		: (/^[a-z_-]+/i.exec(userAgent.trim())?.[0].toLowerCase() ?? '')

/**
 * Parses robots.txt for one user agent (RFC 9309): the groups naming its
 * product token (case-insensitive, versions ignored), else the `*` groups.
 * Several matching groups are merged. Empty `Allow`/`Disallow` values are dropped.
 */
export function parseRobotsTxt(body: string, userAgent = '*'): RobotsRules {
	const groups: RobotsGroup[] = []
	const sitemaps = new Set<string>()
	let group: RobotsGroup | undefined
	let inRules = false

	for (const line of body.split(/\r\n|\r|\n/)) {
		const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(line.replace(/#.*/, ''))
		if (!match) continue
		const field = match[1]!.toLowerCase()
		const value = match[2]!

		if (field === 'sitemap') {
			if (value) sitemaps.add(value)
		} else if (field === 'user-agent') {
			// A user-agent line after rules starts a new group.
			if (!group || inRules) {
				group = { agents: [], allow: [], disallow: [] }
				groups.push(group)
				inRules = false
			}
			const agentToken = productToken(value)
			if (agentToken) group.agents.push(agentToken)
		} else if (group && (field === 'allow' || field === 'disallow')) {
			inRules = true
			if (value) group[field].push(value)
		} else if (group && field === 'crawl-delay') {
			inRules = true
			const seconds = Number(value)
			if (value && Number.isFinite(seconds) && seconds >= 0) {
				group.crawlDelaySec ??= seconds
			}
		}
	}

	const token = productToken(userAgent)
	const named = token ? groups.filter((g) => g.agents.includes(token)) : []
	const selected =
		named.length > 0 ? named : groups.filter((g) => g.agents.includes('*'))
	const crawlDelaySec = selected.find(
		(g) => g.crawlDelaySec !== undefined
	)?.crawlDelaySec
	return {
		allow: selected.flatMap((g) => g.allow),
		disallow: selected.flatMap((g) => g.disallow),
		sitemaps: [...sitemaps],
		...(crawlDelaySec === undefined ? {} : { crawlDelaySec })
	}
}

/**
 * Matches a robots.txt pattern (`*` wildcards, optional trailing `$` end anchor)
 * against a URL path + query in linear time without regex backtracking.
 */
const matchesRobotsPattern = (pattern: string, path: string): boolean => {
	const anchored = pattern.endsWith('$')
	const body = anchored ? pattern.slice(0, -1) : pattern
	const parts = body.split('*')

	const first = parts[0]!
	if (parts.length === 1) {
		return anchored ? path === first : path.startsWith(first)
	}
	if (!path.startsWith(first)) return false

	let cursor = first.length
	for (let index = 1; index < parts.length - 1; index += 1) {
		const segment = parts[index]!
		if (!segment) continue
		const found = path.indexOf(segment, cursor)
		if (found === -1) return false
		cursor = found + segment.length
	}

	const last = parts[parts.length - 1]!
	if (anchored) {
		return path.length - last.length >= cursor && path.endsWith(last)
	}
	return !last || path.indexOf(last, cursor) !== -1
}

/**
 * Whether `url` (absolute, or a path) may be crawled under `rules` (RFC 9309):
 * the longest matching pattern wins and `Allow` wins a tie. Patterns support
 * `*` and a trailing `$`, and match the path plus query string.
 */
export function isAllowedByRobots(
	rules: Pick<RobotsRules, 'allow' | 'disallow'>,
	url: string
): boolean {
	let path: string
	try {
		const parsed = new URL(url, 'http://localhost')
		path = parsed.pathname + parsed.search
	} catch {
		return true
	}
	if (path === '/robots.txt') return true

	// Allows go first, so a disallow of the same length can't replace one.
	// Starting at 0 also skips empty patterns, which match nothing under RFC 9309.
	let best: { allow: boolean; length: number } | undefined
	for (const [allow, patterns] of [
		[true, rules.allow],
		[false, rules.disallow]
	] as const) {
		for (const pattern of patterns) {
			if (
				pattern.length > (best?.length ?? 0) &&
				matchesRobotsPattern(pattern, path)
			) {
				best = { allow, length: pattern.length }
			}
		}
	}
	return best?.allow ?? true
}

const fetchRobots = async (
	origin: string,
	request: RequestFn,
	userAgent: string,
	onError: (url: string, error: unknown) => void
): Promise<RobotsRules | undefined> => {
	const robotsUrl = `${origin}/robots.txt`
	try {
		const response = await request(robotsUrl)
		if (response.ok) return parseRobotsTxt(await response.text(), userAgent)
		void response.body?.cancel().catch(() => {})
	} catch (error) {
		onError(robotsUrl, error)
	}
	return undefined
}

/** The first common sitemap location that answers a HEAD request. */
const probeSitemapLocations = async (
	origin: string,
	request: RequestFn
): Promise<string[]> => {
	for (const location of COMMON_LOCATIONS) {
		try {
			const response = await request(`${origin}${location}`, 'HEAD')
			void response.body?.cancel().catch(() => {})
			if (response.ok) return [`${origin}${location}`]
		} catch {
			// Probes are expected to fail
		}
	}

	return []
}

/**
 * Gets all entries (`loc` + optional `lastmod`) from a domain by discovering and crawling its sitemaps
 * @param domain - The root domain (e.g., 'example.com' or 'https://example.com')
 * @throws When no sitemap can be discovered
 */
export const getDomainSitemapEntries = async (
	domain: string,
	options: SitemapOptions = {}
): Promise<SitemapEntry[]> => {
	const {
		filterIndexes,
		filterUrls,
		concurrency = 10,
		maxDepth = 5,
		maxUrls = Number.POSITIVE_INFINITY,
		timeout = 10000,
		userAgent = 'SitemapCrawler/1.0',
		fetch: fetchFn = globalThis.fetch,
		onError = defaultOnError,
		respectRobots = false
	} = options

	const crawlAbort = new AbortController()
	const maxUrlsReason = Symbol('maxUrls')

	const request: RequestFn = (url, method = 'GET') =>
		fetchFn(url, {
			method,
			headers: { 'User-Agent': userAgent },
			signal: anySignal(AbortSignal.timeout(timeout), crawlAbort.signal)
		})

	const origin = normalizeDomain(domain)
	const robots = await fetchRobots(origin, request, userAgent, onError)
	const robotsSitemaps = robots?.sitemaps.filter(isHttpUrl) ?? []
	const sitemapUrls = robotsSitemaps.length
		? robotsSitemaps
		: await probeSitemapLocations(origin, request)
	if (sitemapUrls.length === 0) {
		throw new Error('No sitemaps found for the domain')
	}

	const keepUrl = (url: string) =>
		matchesFilter(filterUrls, url) &&
		(!respectRobots || !robots || isAllowedByRobots(robots, url))

	const queue = new PQueue({ concurrency })
	const entries = new Map<string, SitemapEntry>()
	const visited = new Set<string>()
	let hasFatalError = false
	let fatalError: unknown

	const abortCrawl = (reason: unknown) => {
		if (!crawlAbort.signal.aborted) {
			crawlAbort.abort(reason)
		}
		queue.clear()
	}

	const recordFatalError = (error: unknown) => {
		if (!hasFatalError) {
			hasFatalError = true
			fatalError = error
			abortCrawl(error)
		}
	}

	const enqueue = (sitemapUrl: string, depth: number) => {
		const task = queue.add(() => processSitemap(sitemapUrl, depth))
		task.catch(recordFatalError)
	}

	const processSitemap = async (sitemapUrl: string, depth = 0) => {
		if (
			depth > maxDepth ||
			visited.has(sitemapUrl) ||
			entries.size >= maxUrls ||
			crawlAbort.signal.aborted
		) {
			return
		}
		visited.add(sitemapUrl)

		try {
			const response = await request(sitemapUrl)
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw new Error(`HTTP error! status: ${response.status}`)
			}
			if (crawlAbort.signal.aborted || entries.size >= maxUrls) {
				void response.body?.cancel().catch(() => {})
				return
			}

			const { isIndex, entries: found } = parseSitemap(await readBody(response))
			if (crawlAbort.signal.aborted || entries.size >= maxUrls) return

			for (const entry of found) {
				if (isIndex) {
					if (
						depth + 1 <= maxDepth &&
						isHttpUrl(entry.loc) &&
						!visited.has(entry.loc) &&
						matchesFilter(filterIndexes, entry.loc)
					) {
						enqueue(entry.loc, depth + 1)
					}
				} else if (entries.size >= maxUrls) {
					abortCrawl(maxUrlsReason)
					return
				} else if (keepUrl(entry.loc) && !entries.has(entry.loc)) {
					// The first occurrence wins, so its lastmod is the one kept.
					entries.set(entry.loc, entry)
					if (entries.size >= maxUrls) {
						abortCrawl(maxUrlsReason)
						return
					}
				}
			}
		} catch (error) {
			if (crawlAbort.signal.aborted) return
			try {
				onError(sitemapUrl, error)
			} catch (handlerError) {
				recordFatalError(handlerError)
			}
		}
	}

	for (const sitemapUrl of sitemapUrls) {
		if (!visited.has(sitemapUrl)) enqueue(sitemapUrl, 0)
	}
	await queue.onIdle()

	if (hasFatalError) throw fatalError
	return [...entries.values()]
}

/**
 * Gets all URLs from a domain by discovering and crawling its sitemaps
 * @param domain - The root domain (e.g., 'example.com' or 'https://example.com')
 * @returns Array of unique URLs found in the sitemap
 */
export const getDomainSitemap = async (
	domain: string,
	options: SitemapOptions = {}
): Promise<string[]> =>
	(await getDomainSitemapEntries(domain, options)).map((entry) => entry.loc)

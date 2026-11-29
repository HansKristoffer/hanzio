import { HttpResponseError, ResponseValidationError } from './errors'
import { isPlainObject } from './infer-schema'
import type { InspectRecord } from './inspect'
import { redactValue } from './redaction'
import { previewValue } from './zod-issues'

export type ReportEntry = {
	endpoint: string
	/** `METHOD /path/:template`, when known. */
	route?: string
	records: readonly InspectRecord[]
	samples: readonly unknown[]
	stub: string
}

const ERROR_PREVIEW = 160
const MAX_HEADER_VALUE = 120
const MAX_FAILURES = 3

const NOTABLE_HEADER_RE =
	/^(link|location|retry-after|x-total[\w-]*|x-ratelimit-[\w-]+|x-rate-limit-[\w-]+|ratelimit[\w-]*|x-next[\w-]*|x-page[\w-]*|x-per-page|x-pagination[\w-]*)$/

const ENVELOPE_DATA_KEYS = new Set([
	'data',
	'result',
	'results',
	'items',
	'records',
	'value',
	'payload',
	'entries'
])

// Keys normalized by `normalizeKey`. Strong ones point at a next page on their own.
const STRONG_PAGINATION_KEYS = new Set([
	'next',
	'nextcursor',
	'cursor',
	'endcursor',
	'nextpagetoken',
	'pagetoken',
	'hasmore',
	'hasnextpage',
	'nextpage',
	'nexturl',
	'nextlink',
	'nextpageurl',
	'page',
	'currentpage',
	'lastpage',
	'totalpages',
	'pagecount',
	'offset',
	'startingafter'
])
const WEAK_PAGINATION_KEYS = new Set([
	'total',
	'totalcount',
	'totalresults',
	'count',
	'limit',
	'perpage',
	'pagesize'
])
const PAGINATION_CONTAINERS = new Set([
	'meta',
	'metadata',
	'pagination',
	'paging',
	'links',
	'pageinfo'
])
const ENVELOPE_SIBLING_KEYS = new Set([
	...PAGINATION_CONTAINERS,
	...STRONG_PAGINATION_KEYS,
	...WEAK_PAGINATION_KEYS,
	'success',
	'ok',
	'status',
	'errors',
	'error',
	'message',
	'messages',
	'code',
	'requestid',
	'warnings'
])

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[_-]/g, '')
}

function clip(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max)}…` : value
}

/** One-line preview of why a request failed, safe to log. */
export function formatErrorHint(error: unknown): string {
	if (error instanceof HttpResponseError) {
		const body =
			error.bodyJson !== undefined
				? previewValue(redactValue(error.bodyJson), ERROR_PREVIEW)
				: error.body.replace(/\s+/g, ' ').trim()
		return body ? ` · ${clip(body, ERROR_PREVIEW)}` : ''
	}
	if (error instanceof ResponseValidationError) {
		const first = error.issues[0]
		return first ? ` · ${first.path}: ${first.message}` : ''
	}
	if (error instanceof Error) return ` · ${clip(error.message, ERROR_PREVIEW)}`
	return ''
}

function describeEnvelope(sample: unknown): string | undefined {
	if (!isPlainObject(sample)) return undefined
	const keys = Object.keys(sample)
	const dataKey = keys.find((key) => {
		const value = sample[key]
		return (
			ENVELOPE_DATA_KEYS.has(key.toLowerCase()) &&
			(Array.isArray(value) || isPlainObject(value))
		)
	})
	if (!dataKey) return undefined
	const siblings = keys.filter((key) => key !== dataKey)
	if (!siblings.every((key) => ENVELOPE_SIBLING_KEYS.has(normalizeKey(key)))) {
		return undefined
	}
	const kind = Array.isArray(sample[dataKey]) ? 'array' : 'object'
	const rest = siblings.length > 0 ? ` + ${siblings.join(', ')}` : ''
	return `${dataKey} (${kind})${rest} → client unwrapResponse, or model the wrapper in resSchema`
}

function collectPaginationKeys(
	sample: unknown,
	strong: Set<string>,
	weak: Set<string>
): void {
	if (!isPlainObject(sample)) return
	const visit = (object: Record<string, unknown>, prefix: string) => {
		for (const [key, value] of Object.entries(object)) {
			const normalized = normalizeKey(key)
			const path = `${prefix}${key}`
			if (STRONG_PAGINATION_KEYS.has(normalized)) strong.add(path)
			else if (WEAK_PAGINATION_KEYS.has(normalized)) weak.add(path)
			if (
				!prefix &&
				PAGINATION_CONTAINERS.has(normalized) &&
				isPlainObject(value)
			) {
				visit(value, `${key}.`)
			}
		}
	}
	visit(sample, '')
}

function describePagination(
	samples: readonly unknown[],
	headers: Record<string, string>
): string | undefined {
	const strong = new Set<string>()
	const weak = new Set<string>()
	for (const sample of samples) collectPaginationKeys(sample, strong, weak)
	const headerSignals: string[] = []
	if (headers.link && /rel="?next"?/.test(headers.link)) {
		headerSignals.push('Link rel="next" header')
	}
	for (const name of Object.keys(headers)) {
		if (/^x-(next|page|total-pages|pagination)/.test(name)) {
			headerSignals.push(`${name} header`)
		}
	}
	if (strong.size === 0 && headerSignals.length === 0) return undefined
	const parts = [...strong, ...weak, ...headerSignals]
	return `${parts.join(', ')} → paginate(...)`
}

function countBy(values: readonly string[]): string {
	const counts = new Map<string, number>()
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
	return [...counts]
		.map(([value, count]) => (count > 1 ? `${value} ×${count}` : value))
		.join(', ')
}

function reportEntry(entry: ReportEntry): string {
	const { records, samples } = entry
	const title = entry.route
		? `### ${entry.endpoint} · ${entry.route}`
		: `### ${entry.endpoint}`
	const lines = [title]

	const statuses = records.map((record) =>
		record.status === undefined ? 'no response' : String(record.status)
	)
	const contentTypes = [
		...new Set(records.flatMap((record) => record.contentType ?? []))
	]
	const summary = [
		`${records.length} call${records.length === 1 ? '' : 's'}`,
		countBy(statuses),
		...contentTypes,
		`${samples.length} sample${samples.length === 1 ? '' : 's'} merged`
	]
	lines.push(summary.join(' · '))

	// Latest value wins, so a rate-limit counter shows where it ended up.
	const headers: Record<string, string> = {}
	for (const record of records) Object.assign(headers, record.responseHeaders)
	const notable = Object.entries(headers).filter(([name]) =>
		NOTABLE_HEADER_RE.test(name)
	)
	if (notable.length > 0) {
		lines.push(
			`headers: ${notable.map(([name, value]) => `${name}: ${clip(value, MAX_HEADER_VALUE)}`).join(' · ')}`
		)
	}

	const envelope = describeEnvelope(samples[0])
	if (envelope) lines.push(`envelope: ${envelope}`)
	const pagination = describePagination(samples, headers)
	if (pagination) lines.push(`pagination: ${pagination}`)

	const unmodeled = [...new Set(records.flatMap((r) => r.unmodeledKeys))]
	if (unmodeled.length > 0) {
		lines.push(`unmodeled keys: ${unmodeled.sort().join(', ')}`)
	}

	const failures = [
		...new Set(
			records
				.filter((record) => record.error !== undefined)
				.map(
					(record) =>
						`${record.status ?? 'no response'} ${record.method} ${record.url}${formatErrorHint(record.error)}`
				)
		)
	]
	for (const failure of failures.slice(0, MAX_FAILURES)) {
		lines.push(`failed: ${failure}`)
	}
	if (failures.length > MAX_FAILURES) {
		lines.push(`failed: …and ${failures.length - MAX_FAILURES} more`)
	}

	lines.push('', '```ts', entry.stub, '```')
	return lines.join('\n')
}

export function buildReport(entries: readonly ReportEntry[]): string {
	if (entries.length === 0) return 'No requests recorded yet.'
	return entries.map(reportEntry).join('\n\n')
}

function differenceScore(a: unknown, b: unknown): number {
	if (!isPlainObject(a) || !isPlainObject(b)) return a === b ? 0 : 1
	let score = 0
	for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
		const inA = Object.hasOwn(a, key)
		const inB = Object.hasOwn(b, key)
		if (inA !== inB || (a[key] === null) !== (b[key] === null)) score++
	}
	return score
}

/**
 * Trims every array to its first item plus the item that differs from it
 * most (missing keys, nulls), so a fixture stays small but covers variants.
 */
export function trimFixture(
	value: unknown,
	seen: WeakSet<object> = new WeakSet()
): unknown {
	if (typeof value !== 'object' || value === null || seen.has(value)) {
		return value
	}
	if (Array.isArray(value)) {
		seen.add(value)
		let kept: unknown[] = value
		if (value.length > 2) {
			let best = value[1]
			let bestScore = differenceScore(value[0], best)
			for (const item of value.slice(2)) {
				const score = differenceScore(value[0], item)
				if (score > bestScore) {
					best = item
					bestScore = score
				}
			}
			kept = [value[0], best]
		}
		return kept.map((item) => trimFixture(item, seen))
	}
	if (!isPlainObject(value)) return value
	seen.add(value)
	const out: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(value)) {
		out[key] = trimFixture(item, seen)
	}
	return out
}

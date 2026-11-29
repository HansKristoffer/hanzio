import { ZodError } from 'zod'
import { redactValue } from './redaction'

export type FormattedZodIssue = {
	path: string
	pathArray: (string | number)[]
	code: string
	message: string
	expected?: string
	received?: string
	value?: unknown
	valuePreview?: string
	/** Sibling keys on the parent object when a required property is missing. */
	availableKeys?: string[]
	/** Concrete suggestion for resolving a response schema mismatch. */
	hint?: string
	extra?: Record<string, unknown>
}

export type FormatZodIssuesOptions = {
	mode?: 'request' | 'response'
	redactPath?: (path: readonly (string | number)[]) => boolean
}

const MAX_AVAILABLE_KEYS = 12
const MAX_RENDERED_ISSUES = 10

// The keys Zod sets itself. Anything else on an issue is kept as `extra`.
const KNOWN_ISSUE_KEYS = new Set([
	'code',
	'path',
	'message',
	'expected',
	'received',
	'fatal',
	'input'
])

export function formatZodIssues(
	error: ZodError,
	rawData: unknown,
	options: FormatZodIssuesOptions = {}
): FormattedZodIssue[] {
	return error.issues.map((issue) => {
		const pathArray = [...issue.path] as (string | number)[]
		const path = formatIssuePath(pathArray)
		const redacted = options.redactPath?.(pathArray) ?? false
		const rawValue = getValueAtPath(rawData, pathArray)
		const value = redacted ? '[REDACTED]' : rawValue
		const valuePreview =
			value === undefined
				? undefined
				: redacted
					? '[REDACTED]'
					: previewValue(redactValue(value))

		const raw = issue as unknown as Record<string, unknown>
		const expected = typeof raw.expected === 'string' ? raw.expected : undefined

		// Prefer the type Zod reports; without one, describe the value that was found.
		let received: string | undefined
		if (typeof raw.received === 'string') {
			received = raw.received
		} else if (rawValue !== undefined) {
			received = typeofVerbose(rawValue)
		} else if (issue.code === 'invalid_type') {
			received = 'undefined'
		}

		let message = issue.message
		const extra: Record<string, unknown> = {}
		if (issue.code === 'invalid_union' && Array.isArray(raw.errors)) {
			const summary = summarizeUnionErrors(raw.errors, received)
			if (summary) message = summary
		} else {
			for (const [k, v] of Object.entries(raw)) {
				if (!KNOWN_ISSUE_KEYS.has(k) && v !== undefined) extra[k] = v
			}
		}

		const availableKeys =
			rawValue === undefined
				? getAvailableSiblingKeys(rawData, pathArray)
				: undefined

		const hint =
			options.mode === 'response'
				? buildResponseHint({
						code: issue.code,
						expected,
						received,
						rawValue,
						pathArray,
						availableKeys
					})
				: undefined

		return {
			path,
			pathArray,
			code: issue.code,
			message,
			expected,
			received,
			value,
			valuePreview,
			availableKeys,
			hint,
			extra: Object.keys(extra).length > 0 ? extra : undefined
		}
	})
}

export function renderIssueSummary(
	issues: FormattedZodIssue[],
	options: { maxIssues?: number } = {}
): string {
	if (issues.length === 0) return '(no issues reported)'

	const maxIssues = options.maxIssues ?? MAX_RENDERED_ISSUES
	const grouped = groupRepeatedArrayIssues(issues)
	const visible = grouped.slice(0, maxIssues)
	const omitted = grouped.length - visible.length

	const rendered = visible.map(({ issue, extraCount, pattern }, idx) => {
		const parts: string[] = []
		const suffix =
			extraCount > 0 ? ` (+${extraCount} more matching ${pattern})` : ''
		parts.push(`  [${idx + 1}] ${issue.path}: ${issue.message}${suffix}`)

		if (
			(issue.expected || issue.received) &&
			!messageAlreadyNamesTypes(issue.message, issue.expected, issue.received)
		) {
			const exp = issue.expected ? `expected ${issue.expected}` : ''
			const rec = issue.received ? `received ${issue.received}` : ''
			parts.push(`      (${[exp, rec].filter(Boolean).join(', ')})`)
		}
		if (issue.valuePreview !== undefined) {
			parts.push(`      value: ${issue.valuePreview}`)
		}
		if (issue.availableKeys && issue.availableKeys.length > 0) {
			parts.push(`      available keys: ${issue.availableKeys.join(', ')}`)
		}
		if (issue.hint) {
			parts.push(`      hint: ${issue.hint}`)
		}
		if (issue.extra) {
			for (const [k, v] of Object.entries(issue.extra)) {
				parts.push(`      ${k}: ${previewValue(v, 120)}`)
			}
		}
		return parts.join('\n')
	})

	if (omitted > 0) {
		rendered.push(`  … and ${omitted} more issue(s)`)
	}
	return rendered.join('\n')
}

function groupRepeatedArrayIssues(issues: FormattedZodIssue[]): {
	issue: FormattedZodIssue
	extraCount: number
	pattern: string
}[] {
	const groups: {
		key: string
		issue: FormattedZodIssue
		extraCount: number
		pattern: string
	}[] = []
	const byKey = new Map<string, (typeof groups)[number]>()

	for (const issue of issues) {
		const hasIndex = issue.pathArray.some((s) => typeof s === 'number')
		if (!hasIndex) {
			groups.push({ key: '', issue, extraCount: 0, pattern: issue.path })
			continue
		}
		const pattern = formatIssuePath(
			issue.pathArray.map((s) => (typeof s === 'number' ? '*' : s))
		)
		const key = `${pattern}\0${issue.code}\0${issue.message}`
		const existing = byKey.get(key)
		if (existing) {
			existing.extraCount++
		} else {
			const entry = { key, issue, extraCount: 0, pattern }
			byKey.set(key, entry)
			groups.push(entry)
		}
	}

	return groups
}

function messageAlreadyNamesTypes(
	message: string,
	expected: string | undefined,
	received: string | undefined
): boolean {
	const lower = message.toLowerCase()
	if (expected && !lower.includes(`expected ${expected.toLowerCase()}`)) {
		return false
	}
	if (received && !lower.includes(`received ${received.toLowerCase()}`)) {
		return false
	}
	return Boolean(expected || received)
}

function summarizeUnionErrors(
	rawBranches: unknown[],
	received: string | undefined
): string | undefined {
	const branchSummaries: string[] = []
	const expectedTypes: string[] = []
	let allSimpleTypes = true

	for (const branch of rawBranches) {
		if (!Array.isArray(branch) || branch.length === 0) continue
		const first = branch[0] as Record<string, unknown> | undefined
		if (!first) continue
		if (
			branch.length === 1 &&
			first.code === 'invalid_type' &&
			typeof first.expected === 'string' &&
			Array.isArray(first.path) &&
			first.path.length === 0
		) {
			expectedTypes.push(first.expected)
		} else {
			allSimpleTypes = false
		}
		const subPath =
			Array.isArray(first.path) && first.path.length > 0
				? `${formatIssuePath(first.path as (string | number)[])}: `
				: ''
		const subMsg =
			typeof first.message === 'string' ? first.message : String(first.code)
		branchSummaries.push(`${subPath}${subMsg}`)
	}

	if (branchSummaries.length === 0) return undefined
	if (allSimpleTypes && expectedTypes.length > 0) {
		const unique = [...new Set(expectedTypes)]
		const rec = received ? `, received ${received}` : ''
		return `Invalid union: expected ${unique.join(' | ')}${rec}`
	}
	const preview = branchSummaries
		.slice(0, 4)
		.map((s, i) => `(${i + 1}) ${s}`)
		.join('; ')
	const more =
		branchSummaries.length > 4 ? ` (+${branchSummaries.length - 4} more)` : ''
	return `None of ${branchSummaries.length} union variants matched: ${preview}${more}`
}

function getAvailableSiblingKeys(
	rawData: unknown,
	pathArray: (string | number)[]
): string[] | undefined {
	if (pathArray.length === 0) return undefined
	const last = pathArray[pathArray.length - 1]
	if (typeof last !== 'string') return undefined
	const parent = getValueAtPath(rawData, pathArray.slice(0, -1))
	if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) {
		return undefined
	}
	if (Object.hasOwn(parent, last)) return undefined
	const keys = Object.keys(parent)
	if (keys.length === 0) return undefined
	return keys.length > MAX_AVAILABLE_KEYS
		? [
				...keys.slice(0, MAX_AVAILABLE_KEYS),
				`…+${keys.length - MAX_AVAILABLE_KEYS}`
			]
		: keys
}

function buildResponseHint(params: {
	code: string
	expected?: string
	received?: string
	rawValue: unknown
	pathArray: (string | number)[]
	availableKeys?: string[]
}): string | undefined {
	const { code, expected, received, rawValue, pathArray, availableKeys } =
		params

	if (received === 'null') {
		return 'field was null — try .nullable() or .nullish()'
	}
	if (rawValue === undefined && availableKeys && availableKeys.length > 0) {
		const missingKey = pathArray[pathArray.length - 1]
		if (typeof missingKey === 'string') {
			const normalized = normalizeKeyName(missingKey)
			const match = availableKeys.find(
				(k) => !k.startsWith('…+') && normalizeKeyName(k) === normalized
			)
			if (match) {
				return `did you mean "${match}"? Otherwise try .optional()`
			}
		}
		return 'key was missing — check field name or try .optional()'
	}
	if (
		expected === 'number' &&
		received === 'string' &&
		typeof rawValue === 'string' &&
		rawValue.trim() !== '' &&
		Number.isFinite(Number(rawValue))
	) {
		return 'API returned a numeric string — try z.coerce.number()'
	}
	if (
		expected === 'boolean' &&
		(rawValue === 'true' ||
			rawValue === 'false' ||
			rawValue === 0 ||
			rawValue === 1)
	) {
		return `API returned ${JSON.stringify(rawValue)} — try a coerce or transform`
	}
	if (code === 'invalid_value') {
		return 'unexpected enum/literal value — add it or widen with .or(z.string())'
	}
	return undefined
}

function normalizeKeyName(key: string): string {
	return key.toLowerCase().replace(/[-_]/g, '')
}

function formatIssuePath(pathArray: (string | number)[]): string {
	if (pathArray.length === 0) return '<root>'
	let out = ''
	for (const segment of pathArray) {
		if (typeof segment === 'number' || segment === '*') {
			out += `[${segment}]`
		} else if (/^[A-Za-z_$][\w$]*$/.test(segment)) {
			out += out === '' ? segment : `.${segment}`
		} else {
			out += `[${JSON.stringify(segment)}]`
		}
	}
	return out
}

function getValueAtPath(
	data: unknown,
	pathArray: (string | number)[]
): unknown {
	let current: unknown = data
	for (const segment of pathArray) {
		if (typeof current !== 'object' || current === null) return undefined
		current = (current as Record<string | number, unknown>)[segment]
	}
	return current
}

function typeofVerbose(value: unknown): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	return typeof value
}

export function previewValue(value: unknown, maxLen = 200): string {
	let str: string
	try {
		// JSON.stringify returns undefined for undefined, functions and symbols.
		str = JSON.stringify(value) ?? String(value)
	} catch {
		// BigInt and circular values make JSON.stringify throw.
		str = String(value)
	}

	if (str.length > maxLen) str = `${str.slice(0, maxLen)}…`
	return str
}

export function makeJsonParseZodError(error: unknown, text: string): ZodError {
	const message =
		error instanceof Error
			? `Response body was not valid JSON: ${error.message}`
			: 'Response body was not valid JSON'
	const preview = text.length > 200 ? `${text.slice(0, 200)}…` : text
	return new ZodError([
		{
			code: 'custom',
			path: [],
			message: `${message} (body preview: ${JSON.stringify(preview)})`,
			input: text
		}
	])
}

export function makeFormatterZodError(error: unknown): ZodError {
	const message =
		error instanceof Error
			? `resFormatter threw: ${error.message}`
			: `resFormatter threw: ${String(error)}`
	return new ZodError([
		{
			code: 'custom',
			path: [],
			message
		}
	])
}

export function tryParseJson(body: string): unknown {
	if (!body) return undefined
	try {
		return JSON.parse(body)
	} catch {
		return undefined
	}
}

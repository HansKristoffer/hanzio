import type { Result } from '../promise'

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonObject
	| JsonArray
export type JsonObject = { [key: string]: JsonValue | undefined }
export type JsonArray = JsonValue[]

type ReadonlyJsonValue =
	| string
	| number
	| boolean
	| null
	| ReadonlyJsonObject
	| readonly ReadonlyJsonValue[]
type ReadonlyJsonObject = {
	readonly [key: string]: ReadonlyJsonValue | undefined
}

// First number-like token. A thousands separator (or horizontal space) only
// counts when exactly three digits follow it, so '12,5' reads as 12, not 125.
const DOT_DECIMAL_NUMBER =
	/-?(?:\d+(?:[, \u00a0\u202f]\d{3}(?!\d))*(?:\.\d+)?|\.\d+)/
const COMMA_DECIMAL_NUMBER =
	/-?(?:\d+(?:[. \u00a0\u202f]\d{3}(?!\d))*(?:,\d+)?|,\d+)/

/**
 * Parses the first number-like token in a string. Only a `-` directly before
 * the digits is a sign, so `'2024-01-05'` gives `2024`. Horizontal spaces and
 * the separator that isn't `decimalSeparator` are treated as thousands
 * separators: `'1,234.56'` gives `1234.56`, and `'1.234,56'` with
 * `decimalSeparator: ','` gives `1234.56`.
 */
export function extractNumber(
	value: string | null | undefined,
	options: { decimalSeparator?: '.' | ',' | undefined } = {}
): number | undefined {
	if (!value) return undefined
	const { decimalSeparator = '.' } = options
	const pattern =
		decimalSeparator === '.' ? DOT_DECIMAL_NUMBER : COMMA_DECIMAL_NUMBER
	const token = value.match(pattern)?.[0]
	if (!token) return undefined

	const normalized =
		decimalSeparator === '.'
			? token.replace(/[, \u00a0\u202f]/g, '')
			: token.replace(/[. \u00a0\u202f]/g, '').replace(',', '.')
	const parsedNumber = Number.parseFloat(normalized)
	return Number.isNaN(parsedNumber) ? undefined : parsedNumber
}

/**
 * A stable, short, non-cryptographic hash key (31-bit, 8 hex chars) for
 * JSON-like input. Object key order and query-string parameter order don't
 * matter. Collisions become likely above ~10k distinct inputs; use `sha256Id`
 * where that matters.
 */
export function generateId(input: ReadonlyJsonValue | undefined): string {
	const data = normalizeIdInput(input)
	let hash = 0

	for (let index = 0; index < data.length; index++) {
		const char = data.charCodeAt(index)
		hash = (hash << 5) - hash + char
		hash |= 0
	}

	return Math.abs(hash).toString(16).padStart(8, '0')
}

let textEncoder: TextEncoder | undefined

/** Like `generateId`, but a SHA-256 hex digest truncated to `length` chars. */
export async function sha256Id(
	input: ReadonlyJsonValue | undefined,
	length = 16
): Promise<string> {
	if (!Number.isInteger(length) || length < 1 || length > 64) {
		throw new Error(`Length must be an integer between 1 and 64, got ${length}`)
	}
	textEncoder ??= new TextEncoder()
	const digest = await crypto.subtle.digest(
		'SHA-256',
		textEncoder.encode(normalizeIdInput(input))
	)
	const bytes = new Uint8Array(digest)
	const byteCount = Math.ceil(length / 2)
	let hex = ''
	for (let index = 0; index < byteCount; index++) {
		hex += bytes[index]!.toString(16).padStart(2, '0')
	}
	return length % 2 === 0 ? hex : hex.slice(0, length)
}

// Letters that NFKD doesn't split into a base letter plus a combining mark.
const UNDECOMPOSED_LETTERS: Record<string, string> = {
	æ: 'ae',
	Æ: 'AE',
	ø: 'o',
	Ø: 'O',
	œ: 'oe',
	Œ: 'OE',
	ß: 'ss',
	ẞ: 'SS',
	đ: 'd',
	Đ: 'D',
	ł: 'l',
	Ł: 'L',
	þ: 'th',
	Þ: 'TH',
	ð: 'd',
	Ð: 'D'
}

const UNDECOMPOSED_PATTERN = /[æÆøØœŒßẞđĐłŁþÞðÐ]/g

/** Removes accents and spells out letters like `æ`, `ø` and `ß` in ASCII. */
function stripAccents(value: string): string {
	return value
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.replace(
			UNDECOMPOSED_PATTERN,
			(letter) => UNDECOMPOSED_LETTERS[letter] ?? ''
		)
}

export type SlugifyOptions = {
	/** Placed between words (default `'-'`). */
	separator?: string | undefined
	/** Default `true`. */
	lowercase?: boolean | undefined
	/** Cuts the slug to at most this many characters, without a trailing separator. */
	maxLength?: number | undefined
}

/**
 * Turns text into a URL slug: strips accents, turns `&` into `and`, splits
 * words on whitespace and `-_/,:;·`, and drops every other non-ASCII-alphanumeric
 * character.
 */
export function slugify(value: string, options: SlugifyOptions = {}): string {
	const { separator = '-', lowercase = true, maxLength } = options
	if (maxLength !== undefined && !(maxLength > 0)) return ''
	const slug = stripAccents(value)
		.replace(/&/g, ' and ')
		.replace(/[\s\-_/,:;·]+/g, ' ')
		.replace(/[^a-zA-Z0-9 ]/g, '')
		.trim()
		.split(/ +/)
		.join(separator)
	const cased = lowercase ? slug.toLowerCase() : slug

	if (maxLength === undefined || cased.length <= maxLength) return cased
	// Words are alphanumeric, so anything non-alphanumeric at the end is
	// (part of) a separator.
	return cased.slice(0, maxLength).replace(/[^a-zA-Z0-9]+$/, '')
}

/**
 * JSON.stringify with sorted object keys, so `{ a, b }` and `{ b, a }` produce
 * the same string. Use it for cache and dedupe keys. Unlike JSON, a `Map` is
 * `{"$map":[…entries]}`, a `Set` is `{"$set":[…values]}` (both in insertion
 * order), a `bigint` is `"10n"`, and top-level `undefined`, functions and
 * symbols return the string `'undefined'`.
 */
export function stableStringify(value: unknown): string {
	if (value === null) return 'null'
	switch (typeof value) {
		case 'string':
			return JSON.stringify(value)
		case 'number':
			return Number.isFinite(value) ? String(value) : 'null'
		case 'boolean':
			return value ? 'true' : 'false'
		case 'bigint':
			return `"${value}n"`
		case 'undefined':
		case 'function':
		case 'symbol':
			return 'undefined'
	}

	return (
		JSON.stringify(value, (_key, item: unknown) => {
			if (typeof item === 'bigint') return `${item}n`
			if (item instanceof Map) return { $map: [...item.entries()] }
			if (item instanceof Set) return { $set: [...item] }
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				const record = item as Record<string, unknown>
				const keys = Object.keys(record)
				if (keys.length <= 1) return record
				keys.sort()
				const sorted: Record<string, unknown> = Object.create(null)
				for (let index = 0; index < keys.length; index++) {
					const key = keys[index]!
					sorted[key] = record[key]
				}
				return sorted
			}
			return item
		}) ?? 'undefined'
	)
}

/**
 * Cuts text to at most `maxLength` user-visible characters, ellipsis included.
 * With `countEllipsis: false`, keeps up to `maxLength` characters of text and
 * appends the ellipsis after them. Never splits an emoji or accented letter,
 * and drops whitespace before the ellipsis. With `wordBoundary`, cuts at the
 * last space unless that would leave nothing.
 */
export function truncate(
	text: string,
	maxLength: number,
	options: {
		ellipsis?: string | undefined
		wordBoundary?: boolean | undefined
		countEllipsis?: boolean | undefined
	} = {}
): string {
	if (!(maxLength > 0)) return ''
	if (text.length <= maxLength) return text
	const limit = Math.floor(maxLength)
	if (limit <= 0) return ''

	const { ellipsis = '…', wordBoundary = false, countEllipsis = true } = options
	const characters = takeGraphemes(text, limit + 1)
	if (characters.length <= limit) return text

	let room = limit
	if (countEllipsis) {
		const ellipsisCharacters = takeGraphemes(ellipsis, limit + 1)
		room -= ellipsisCharacters.length
		if (room <= 0) return ellipsisCharacters.slice(0, limit).join('')
	}

	let cut = characters.slice(0, room).join('')
	if (wordBoundary && !/^\s/.test(characters[room] ?? '')) {
		const lastSpace = cut.search(/\s\S*$/)
		if (lastSpace > 0 && /\S/.test(cut.slice(0, lastSpace))) {
			cut = cut.slice(0, lastSpace)
		}
	}
	return cut.trimEnd() + ellipsis
}

/** Collapses every whitespace run (NBSP and newlines included) to one space and trims. */
export function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ').trim()
}

/**
 * Escapes text for literal use in a `RegExp` pattern (including `u` and `v`
 * flags). `-` becomes `\x2d` so simple character-class interpolation like
 * `[${escapeRegExp(chars)}]` does not create an unintended range.
 */
export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/-/g, '\\x2d')
}

/** Lowercases and strips accents, so `'Ærø Café'` becomes `'aero cafe'`. */
export function foldForSearch(text: string): string {
	return stripAccents(text).toLowerCase()
}

/**
 * True when every whitespace-separated query term appears in at least one
 * field, ignoring case and accents. An empty query matches everything.
 */
export function matchesSearch(
	query: string,
	...fields: (string | null | undefined)[]
): boolean {
	const foldedQuery = foldForSearch(query).trim()
	if (!foldedQuery) return true
	const haystack = foldForSearch(fields.filter(Boolean).join('\n'))
	return foldedQuery.split(/\s+/).every((term) => haystack.includes(term))
}

const HAS_LETTER = /\p{L}/u

/**
 * Up to `max` (default 2) uppercase letters for an avatar, or `''` when the
 * value has no letters (phone numbers, `'-'`). One word gives its first
 * letters (`'Ada'` → `'AD'`), several give first and last (`'Hans Kristoffer
 * Hansen'` → `'HH'`). An email is read as its local part without the `+tag`:
 * `'ada.lovelace+news@x.com'` → `'AL'`.
 */
export function initials(
	name: string | null | undefined,
	options: { max?: number | undefined } = {}
): string {
	const { max = 2 } = options
	if (!(max > 0)) return ''
	const limit = Number.isFinite(max)
		? Math.floor(max)
		: Number.POSITIVE_INFINITY
	if (limit === 0) return ''

	const trimmed = name?.trim() ?? ''
	const isEmail = /^[^\s@]+@[^\s@]+$/.test(trimmed)
	const localPart = trimmed.split('@')[0] ?? ''
	const source = isEmail
		? localPart.replace(/\+.*$/, '').replace(/[._-]+/g, ' ')
		: trimmed
	const words = source.split(/\s+/).filter((word) => HAS_LETTER.test(word))
	const first = words[0]
	if (!first) return ''
	if (words.length === 1) return fromFirstLetter(first, limit).toUpperCase()

	// Keep the last word (the surname) when there are more words than letters.
	const head = words.slice(0, Math.max(1, limit - 1))
	const picked =
		words.length > limit
			? [...head, words.at(-1) ?? first].slice(0, limit)
			: words
	return picked
		.map((word) => fromFirstLetter(word, 1))
		.join('')
		.toUpperCase()
}

/** `JSON.parse` that returns a `Result` instead of throwing. */
export function safeJsonParse<T = unknown>(
	text: string
): Result<T, SyntaxError> {
	try {
		return { ok: true, data: JSON.parse(text) as T, error: null }
	} catch (error) {
		return { ok: false, data: null, error: error as SyntaxError }
	}
}

// `count` characters from the word's first letter, so brackets around a name
// are skipped but digits after it are kept (`'R2D2'` → `'R2'`).
function fromFirstLetter(word: string, count: number): string {
	const characters = graphemes(word)
	const start = characters.findIndex((character) => HAS_LETTER.test(character))
	if (start === -1) return ''
	return characters.slice(start, start + count).join('')
}

let segmenter: Intl.Segmenter | undefined

// Grapheme clusters when `Intl.Segmenter` exists, otherwise code points.
function graphemes(text: string): string[] {
	if (typeof Intl === 'undefined' || !('Segmenter' in Intl)) return [...text]
	segmenter ??= new Intl.Segmenter()
	return Array.from(segmenter.segment(text), ({ segment }) => segment)
}

function takeGraphemes(text: string, limit: number): string[] {
	const result: string[] = []
	if (typeof Intl === 'undefined' || !('Segmenter' in Intl)) {
		for (const char of text) {
			result.push(char)
			if (result.length >= limit) break
		}
		return result
	}
	segmenter ??= new Intl.Segmenter()
	for (const { segment } of segmenter.segment(text)) {
		result.push(segment)
		if (result.length >= limit) break
	}
	return result
}

function normalizeIdInput(input: ReadonlyJsonValue | undefined): string {
	if (input === undefined) return 'undefined'
	if (input === null) return 'null'
	if (typeof input === 'string') {
		return safeDecodeURIComponent(input).split('&').sort().join('&')
	}
	if (typeof input === 'number' || typeof input === 'boolean') {
		return input.toString()
	}
	return JSON.stringify(sortJsonValue(input))
}

function sortJsonValue(value: ReadonlyJsonValue | undefined): JsonValue | null {
	if (value === undefined) return null

	if (Array.isArray(value)) {
		return value.map((item) => sortJsonValue(item))
	}

	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, itemValue]) => itemValue !== undefined)
				// Code-unit order, so ids don't depend on the runtime's locale data.
				.sort(([leftKey], [rightKey]) =>
					leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
				)
				.map(([key, itemValue]) => [key, sortJsonValue(itemValue)])
		)
	}

	return value
}

function safeDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}

const HTML_ESCAPE_PATTERN = /[&<>"']/g

/**
 * Escapes `& < > " '` for HTML or XML text and attribute values. `null` and
 * `undefined` render as `''`, like a missing value in a template; anything
 * else goes through `String()`.
 */
export function escapeHtml(value: unknown): string {
	const text = value == null ? '' : String(value)
	return text.replace(HTML_ESCAPE_PATTERN, (char) => {
		switch (char) {
			case '&':
				return '&amp;'
			case '<':
				return '&lt;'
			case '>':
				return '&gt;'
			case '"':
				return '&quot;'
			default:
				return '&#39;'
		}
	})
}

/**
 * Whole emoji sequences: subdivision flags (🏴 plus tag characters), keycaps
 * (`1️⃣`), regional-indicator flags, and pictographs with an optional skin tone
 * or emoji variation selector, chained by zero-width joiners. A joiner is only
 * removed inside an emoji sequence, so Arabic and Indic text that uses it to
 * shape letters survives. Bare digits, `#` and `*` are ordinary text.
 */
const EMOJI_PATTERN =
	/\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|[0-9#*]\u{FE0F}?\u{20E3}|[\u{1F1E6}-\u{1F1FF}]{1,2}|\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?(?:\u{200D}\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?)*/gu

/**
 * Removes emoji and tidies the spacing they leave, so `'Hi there 👋, welcome'`
 * becomes `'Hi there, welcome'`. Use it for text that is spoken (TTS drops
 * emoji from the audio but not from the transcript). Text without emoji is
 * returned unchanged.
 */
export function stripEmoji(text: string): string {
	const stripped = text.replace(EMOJI_PATTERN, '')
	if (stripped === text) return text
	return stripped
		.replace(/ {2,}/g, ' ')
		.replace(/ +([,.!?;:])/g, '$1')
		.trim()
}

/**
 * Lowercased extension of a file name or path, without the dot. `undefined`
 * when there is none; like `path.extname`, a leading dot (`.env`) is not one.
 */
export function fileExtension(filename: string): string | undefined {
	const name = filename.slice(
		Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1
	)
	const dot = name.lastIndexOf('.')
	if (dot <= 0 || dot === name.length - 1) return undefined
	return name.slice(dot + 1).toLowerCase()
}

/**
 * Normalizes a value the way a JSON round trip does: `undefined` properties
 * are dropped, `Date`s become ISO strings and `NaN` becomes `null`. Top-level
 * `undefined` becomes `null`. Use it before storing loosely typed data in a
 * JSON column. Throws on `bigint` and circular references.
 */
export function toJsonValue(value: unknown): JsonValue {
	if (value === null || value === undefined) return null
	switch (typeof value) {
		case 'string':
		case 'boolean':
			return value
		case 'number':
			return Number.isFinite(value) ? (value === 0 ? 0 : value) : null
	}
	// JSON.stringify returns undefined for non-serializable values like functions/symbols.
	const text = JSON.stringify(value)
	return text === undefined ? null : (JSON.parse(text) as JsonValue)
}

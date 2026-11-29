// Locale-aware formatting on top of `Intl`. Every function takes the locale
// (a BCP-47 tag) explicitly, and everything that reads the clock takes `now`.

export type DateInput = Date | string | number

const MAX_CACHED_FORMATTERS = 100

// Flat-object cache key for `Intl.*Options`: skips `undefined`, treats `{}` and
// `undefined` identically as `''`, and is order-independent.
function optionsKey(options: object | undefined): string {
	if (!options) return ''
	const keys = Object.keys(options)
	if (keys.length === 0) return ''
	if (keys.length === 1) {
		const k = keys[0]!
		const v = (options as Record<string, unknown>)[k]
		return v === undefined ? '' : `${k}=${typeof v}:${String(v)}`
	}
	keys.sort()
	let out = ''
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i]!
		const v = (options as Record<string, unknown>)[k]
		if (v === undefined) continue
		if (out) out += '\0'
		out += `${k}=${typeof v}:${String(v)}`
	}
	return out
}

// ponytail: one LRU per formatter kind, 100 entries each; raise if an app
// really cycles through more (locale, options) pairs than that. `scope` adds
// state outside the arguments that the formatter bakes in at creation.
function memoize<O extends object, F>(
	create: (locale: string, options?: O) => F,
	scope?: (options?: O) => string
): (locale: string, options?: O) => F {
	const cache = new Map<string, F>()
	let lastKey: string | undefined
	let lastValue: F | undefined
	return (locale, options) => {
		const optsKey = optionsKey(options)
		let key = optsKey ? `${locale}\0${optsKey}` : locale
		if (scope) key += `\0@${scope(options)}`
		if (key === lastKey) return lastValue as F
		let formatter = cache.get(key)
		if (formatter !== undefined) {
			cache.delete(key)
		} else {
			formatter = create(locale, options)
			if (cache.size >= MAX_CACHED_FORMATTERS) {
				const oldest = cache.keys().next().value
				if (oldest !== undefined) cache.delete(oldest)
			}
		}
		cache.set(key, formatter)
		lastKey = key
		lastValue = formatter
		return formatter
	}
}

/** Cached `Intl.NumberFormat`, one instance per (locale, options). */
export const getNumberFormat = /* @__PURE__ */ memoize(
	(locale, options?: Intl.NumberFormatOptions) =>
		new Intl.NumberFormat(locale, options)
)

let janRef: Date | undefined
let julRef: Date | undefined

// A formatter without `timeZone` keeps the default zone it was created in, and
// that default changes when a server or test sets `process.env.TZ` at runtime.
// The zone's winter and summer offsets name it closely enough to tell cached
// formatters apart, for a few nanoseconds instead of a `resolvedOptions()`.
function defaultZoneKey(options?: Intl.DateTimeFormatOptions): string {
	if (options?.timeZone !== undefined) return ''
	if (!janRef) {
		janRef = new Date(1767225600000) // 2026-01-01T00:00:00Z
		julRef = new Date(1782864000000) // 2026-07-01T00:00:00Z
	}
	return `${janRef.getTimezoneOffset()},${julRef!.getTimezoneOffset()}`
}

/**
 * Cached `Intl.DateTimeFormat`, one instance per (locale, options), and per
 * default time zone when `options` has no `timeZone`.
 */
export const getDateTimeFormat = /* @__PURE__ */ memoize(
	(locale, options?: Intl.DateTimeFormatOptions) =>
		new Intl.DateTimeFormat(locale, options),
	defaultZoneKey
)

/** Cached `Intl.RelativeTimeFormat`, one instance per (locale, options). */
export const getRelativeTimeFormat = /* @__PURE__ */ memoize(
	(locale, options?: Intl.RelativeTimeFormatOptions) =>
		new Intl.RelativeTimeFormat(locale, options)
)

/** Cached `Intl.ListFormat`, one instance per (locale, options). */
export const getListFormat = /* @__PURE__ */ memoize(
	(locale, options?: Intl.ListFormatOptions) =>
		new Intl.ListFormat(locale, options)
)

/** Cached `Intl.PluralRules`, one instance per (locale, options). */
export const getPluralRules = /* @__PURE__ */ memoize(
	(locale, options?: Intl.PluralRulesOptions) =>
		new Intl.PluralRules(locale, options)
)

function toTime(value: DateInput): number {
	return value instanceof Date ? value.getTime() : new Date(value).getTime()
}

// ─── Numbers ────────────────────────────────────────────────────────────────

const PERCENT_OPTS = {
	style: 'percent'
} as const satisfies Intl.NumberFormatOptions

const WHOLE_UNIT_OPTS = {
	minimumFractionDigits: 0,
	maximumFractionDigits: 0
} as const satisfies Intl.NumberFormatOptions

const COMPACT_OPTS = {
	notation: 'compact'
} as const satisfies Intl.NumberFormatOptions

export function formatNumber(
	value: number,
	locale: string,
	options?: Intl.NumberFormatOptions
): string {
	return getNumberFormat(locale, options).format(value)
}

/** A fraction (`0.25`) as a percentage (`"25%"`). */
export function formatPercent(
	value: number,
	locale: string,
	options?: Intl.NumberFormatOptions
): string {
	return formatNumber(
		value,
		locale,
		options ? { ...options, style: 'percent' } : PERCENT_OPTS
	)
}

/**
 * An amount in whole currency units (`12.5`, not cents). Pass
 * `{ maximumFractionDigits: 0 }` for whole-unit prices.
 */
export function formatCurrency(
	amount: number,
	currency: string,
	locale: string,
	options?: Intl.NumberFormatOptions
): string {
	return formatNumber(amount, locale, {
		...options,
		style: 'currency',
		currency
	})
}

/**
 * A price: whole amounts without minor units (`'2.500 kr.'`), fractional ones
 * with the currency's usual digits (`'199,95 kr.'`) instead of rounding them
 * into a price nobody charges.
 */
export function formatPrice(
	amount: number,
	currency: string,
	locale: string
): string {
	return formatCurrency(
		amount,
		currency,
		locale,
		Number.isInteger(amount) ? WHOLE_UNIT_OPTS : undefined
	)
}

/** Short compact notation: `1234` -> `"1.2K"` (en-US), `"1,2 t"` (da-DK). */
export function formatCompactNumber(value: number, locale: string): string {
	return formatNumber(value, locale, COMPACT_OPTS)
}

export type FormatBytesOptions = {
	/** Default `'en-US'`. */
	locale?: string | undefined
	/** Fraction digits (trailing zeros dropped). Default 0 for KB, 1 above. */
	decimals?: number | undefined
	/** Keep trailing zeros, like `toFixed`: `"2.0 MB"`. Default `false`. */
	fixed?: boolean | undefined
	/** `false` drops the thousands separator: `"1023 B"`, not `"1,023 B"`. */
	grouping?: boolean | undefined
	/** 1 KB = 1024 B when true (default), 1000 B when false. */
	binary?: boolean | undefined
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const

/**
 * Human-readable file size: `"512 B"`, `"12 KB"`, `"3.4 MB"`. Unit labels are
 * not localized; the number is. Non-finite input returns `''`.
 */
export function formatBytes(
	bytes: number,
	options: FormatBytesOptions = {}
): string {
	if (!Number.isFinite(bytes)) return ''
	const {
		locale = 'en-US',
		decimals,
		fixed = false,
		grouping = true,
		binary = true
	} = options
	const base = binary ? 1024 : 1000
	const last = BYTE_UNITS.length - 1
	let exponent = 0
	while (Math.abs(bytes) >= base ** (exponent + 1) && exponent < last) {
		exponent++
	}
	const digitsAt = (e: number) => decimals ?? (e <= 1 ? 0 : 1)
	// 1023.9 B rounds to "1024 B"; print it as the next unit instead.
	const rounding = 10 ** digitsAt(exponent)
	const rounded =
		Math.round((Math.abs(bytes) / base ** exponent) * rounding) / rounding
	if (rounded >= base && exponent < last) exponent++
	const scaled = bytes === 0 ? 0 : bytes / base ** exponent
	const digits = digitsAt(exponent)
	// Only non-default keys, so the default output (and cache key) is unchanged:
	// `useGrouping: true` would differ from the locale's own 'auto' in es-ES.
	const numberOptions: Intl.NumberFormatOptions = {
		maximumFractionDigits: digits
	}
	if (fixed) numberOptions.minimumFractionDigits = digits
	if (!grouping) numberOptions.useGrouping = false
	const value = formatNumber(scaled, locale, numberOptions)
	return `${value} ${BYTE_UNITS[exponent]}`
}

// ─── Durations ──────────────────────────────────────────────────────────────

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export type DurationParts = {
	days: number
	hours: number
	minutes: number
	seconds: number
	milliseconds: number
}

/** Break milliseconds into whole units. Negative or non-finite input is 0. */
export function splitDuration(ms: number): DurationParts {
	const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0
	return {
		days: Math.floor(total / DAY_MS),
		hours: Math.floor((total % DAY_MS) / HOUR_MS),
		minutes: Math.floor((total % HOUR_MS) / MINUTE_MS),
		seconds: Math.floor((total % MINUTE_MS) / SECOND_MS),
		milliseconds: total % SECOND_MS
	}
}

/**
 * Stopwatch style: `"1:05:09"` from an hour up, `"5:09"` below. Negative input
 * is `"0:00"`; NaN and Infinity return `''`, like the other formatters, so a
 * broken timer shows up as missing (`|| EM_DASH`) instead of a real zero.
 */
export function formatClockDuration(ms: number): string {
	if (!Number.isFinite(ms)) return ''
	const { days, hours, minutes, seconds } = splitDuration(ms)
	const totalHours = days * 24 + hours
	const pad = (n: number) => String(n).padStart(2, '0')
	return totalHours > 0
		? `${totalHours}:${pad(minutes)}:${pad(seconds)}`
		: `${minutes}:${pad(seconds)}`
}

export type FormatDurationOptions = {
	/** `'long'` "1 hour, 5 minutes", `'short'` "1 hr, 5 min" (default), `'narrow'` "1h 5m". */
	style?: 'long' | 'short' | 'narrow' | undefined
	/** Adjacent units shown, starting at the largest non-zero one. Default 2. */
	maxUnits?: number | undefined
}

const DURATION_UNITS = [
	['days', 'day'],
	['hours', 'hour'],
	['minutes', 'minute'],
	['seconds', 'second'],
	['milliseconds', 'millisecond']
] as const

/**
 * Localized duration, truncated (never rounded up). Units are adjacent: with
 * the default `maxUnits: 2`, 1 day 0 h 5 min reads "1 day", not "1 day, 5 min".
 */
export function formatDuration(
	ms: number,
	locale: string,
	options: FormatDurationOptions = {}
): string {
	const { style = 'short', maxUnits = 2 } = options
	if (!Number.isInteger(maxUnits) || maxUnits < 1) {
		throw new RangeError(
			`maxUnits must be an integer >= 1, got ${String(maxUnits)}`
		)
	}
	const parts = splitDuration(ms)
	const unit = (value: number, name: string) =>
		formatNumber(value, locale, {
			style: 'unit',
			unit: name,
			unitDisplay: style
		})
	const first = DURATION_UNITS.findIndex(([key]) => parts[key] > 0)
	if (first === -1) return unit(0, 'second')
	const shown = DURATION_UNITS.slice(first, first + maxUnits)
		.filter(([key]) => parts[key] > 0)
		.map(([key, name]) => unit(parts[key], name))
	if (shown.length === 1) return shown[0]!
	return formatList(shown, locale, { type: 'unit', style })
}

// ─── Relative time ──────────────────────────────────────────────────────────

const RELATIVE_AUTO_OPTS = {
	numeric: 'auto'
} as const satisfies Intl.RelativeTimeFormatOptions

const RELATIVE_ALWAYS_OPTS = {
	numeric: 'always'
} as const satisfies Intl.RelativeTimeFormatOptions

const WAIT_UNIT_OPTS = {
	minute: { style: 'unit', unit: 'minute', unitDisplay: 'short' },
	hour: { style: 'unit', unit: 'hour', unitDisplay: 'short' },
	day: { style: 'unit', unit: 'day', unitDisplay: 'short' }
} as const satisfies Record<string, Intl.NumberFormatOptions>

// Each threshold is checked against the rounded amount, so 59.6 s reads
// "1 minute ago", never "60 seconds ago".
const RELATIVE_UNITS = [
	['second', SECOND_MS, 60],
	['minute', MINUTE_MS, 60],
	['hour', HOUR_MS, 24],
	['day', DAY_MS, 30],
	['month', 30 * DAY_MS, 12]
] as const

function relativeUnit(ms: number): {
	value: number
	unit: Intl.RelativeTimeFormatUnitSingular
} {
	for (const [unit, size, limit] of RELATIVE_UNITS) {
		const value = roundHalfAway(ms / size)
		if (Math.abs(value) < limit) return { value, unit }
	}
	return { value: roundHalfAway(ms / (365 * DAY_MS)), unit: 'year' }
}

// Past and future round alike: -11.5 months is "12 months ago", as +11.5 is
// "in 12 months". Keeps the sign of zero, so a moment ago is "0 seconds ago".
function roundHalfAway(value: number): number {
	return Math.sign(value) * Math.round(Math.abs(value))
}

export type FormatRelativeTimeOptions = {
	/** Reference time. Default `Date.now()`. */
	now?: DateInput | undefined
	/** `'auto'` (default) says "yesterday"; `'always'` says "1 day ago". */
	numeric?: Intl.RelativeTimeFormatNumeric | undefined
	style?: Intl.RelativeTimeFormatStyle | undefined
	/**
	 * `false` drops "ago"/"in" and prints the bare amount ("5 minutes"), for
	 * use next to a label that already says when. Default `true`.
	 */
	withSuffix?: boolean | undefined
}

/**
 * Time from `now` in the best-fitting unit: "5 minutes ago", "in 2 days",
 * "yesterday". Unparseable input returns `''`.
 */
export function formatRelativeTime(
	date: DateInput,
	locale: string,
	options: FormatRelativeTimeOptions = {}
): string {
	const {
		now = Date.now(),
		numeric = 'auto',
		style,
		withSuffix = true
	} = options
	const diff = toTime(date) - toTime(now)
	if (!Number.isFinite(diff)) return ''
	const { value, unit } = relativeUnit(diff)
	if (withSuffix) {
		return getRelativeTimeFormat(
			locale,
			style !== undefined
				? { numeric, style }
				: numeric === 'auto'
					? RELATIVE_AUTO_OPTS
					: RELATIVE_ALWAYS_OPTS
		).format(value, unit)
	}
	return formatNumber(Math.abs(value), locale, {
		style: 'unit',
		unit,
		unitDisplay: style ?? 'long'
	})
}

/**
 * How long something has waited, compact for a pill or list row: "14 min",
 * "2 hr", "3 days". Floors (never claims more waiting than happened), never
 * shows less than "1 min", and treats a future timestamp as no waiting.
 *
 * A `number` is a duration in milliseconds; a `Date`/string is a start
 * timestamp measured against `now`. Unparseable input returns `''`.
 */
export function formatWait(
	value: DateInput,
	locale: string,
	options: { now?: DateInput | undefined } = {}
): string {
	const elapsed =
		typeof value === 'number'
			? value
			: toTime(options.now ?? Date.now()) - toTime(value)
	if (!Number.isFinite(elapsed)) return ''
	const waited = Math.max(0, elapsed)

	if (waited < HOUR_MS) {
		return formatNumber(
			Math.max(1, Math.floor(waited / MINUTE_MS)),
			locale,
			WAIT_UNIT_OPTS.minute
		)
	}
	if (waited < DAY_MS) {
		return formatNumber(
			Math.floor(waited / HOUR_MS),
			locale,
			WAIT_UNIT_OPTS.hour
		)
	}
	return formatNumber(Math.floor(waited / DAY_MS), locale, WAIT_UNIT_OPTS.day)
}

// ─── Dates and lists ────────────────────────────────────────────────────────

const DATE_COMPONENTS = [
	'weekday',
	'era',
	'year',
	'month',
	'day',
	'dayPeriod',
	'hour',
	'minute',
	'second',
	'fractionalSecondDigits',
	'dateStyle',
	'timeStyle'
] as const

const DEFAULT_DATE_RANGE_OPTS = {
	day: 'numeric',
	month: 'short',
	year: 'numeric'
} as const satisfies Intl.DateTimeFormatOptions

const DATE_TIME_OPTS = {
	dateStyle: 'medium',
	timeStyle: 'short'
} as const satisfies Intl.DateTimeFormatOptions

/**
 * One span with the shared parts collapsed: "24–30 Aug 2026". Without any
 * date/time fields in `options` it uses day + short month + year; `timeZone`
 * and friends combine with that default.
 */
export function formatDateRange(
	start: DateInput,
	end: DateInput,
	locale: string,
	options?: Intl.DateTimeFormatOptions
): string {
	const resolvedOptions = !options
		? DEFAULT_DATE_RANGE_OPTS
		: DATE_COMPONENTS.some((key) => options[key] !== undefined)
			? options
			: { ...DEFAULT_DATE_RANGE_OPTS, ...options }
	const format = getDateTimeFormat(locale, resolvedOptions)
	const from = new Date(toTime(start))
	const to = new Date(toTime(end))
	// Older engines (some Hermes builds) lack formatRange.
	return typeof format.formatRange === 'function'
		? format.formatRange(from, to)
		: `${format.format(from)} – ${format.format(to)}`
}

// `hourCycle: 'h23'` on the `HH` presets: the name promises a 24-hour clock,
// but `hour: '2-digit'` alone still renders "07:00 AM" under en-US.
const DATE_PRESETS = {
	'DD/MM/YYYY': { day: '2-digit', month: '2-digit', year: 'numeric' },
	'DD/MM/YYYY HH:mm': {
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	},
	'HH:mm': { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
	ddd: { weekday: 'short' },
	'D MMM': { day: 'numeric', month: 'short' },
	'D MMM YYYY': { day: 'numeric', month: 'short', year: 'numeric' },
	'dddd, MMMM D': { weekday: 'long', day: 'numeric', month: 'long' },
	'MMMM YYYY': { month: 'long', year: 'numeric' }
} as const satisfies Record<string, Intl.DateTimeFormatOptions>

/**
 * A named date layout. The names read like dayjs tokens, but the output
 * follows the locale: `'D MMM'` is "5 Mar" in en-GB and "Mar 5" in en-US.
 */
export type DatePreset = keyof typeof DATE_PRESETS

/**
 * A date in one of the `DatePreset` layouts, or with any
 * `Intl.DateTimeFormat` options, in local time unless they set `timeZone`.
 */
export function formatDate(
	date: DateInput,
	format: DatePreset | Intl.DateTimeFormatOptions,
	locale: string
): string {
	let options: Intl.DateTimeFormatOptions
	if (typeof format === 'string') {
		if (!Object.hasOwn(DATE_PRESETS, format)) {
			throw new RangeError(`Unknown date preset: "${format}"`)
		}
		options = DATE_PRESETS[format]
	} else {
		options = format
	}
	return getDateTimeFormat(locale, options).format(toTime(date))
}

/** Medium date and short time: "5 Mar 2026, 14:30" (en-GB). */
export function formatDateTime(date: DateInput, locale: string): string {
	return getDateTimeFormat(locale, DATE_TIME_OPTS).format(toTime(date))
}

/**
 * Calendar days from today in local time: 0 today, -1 yesterday. Rounded,
 * because a DST change makes one local day 23 or 25 hours long.
 */
function dayOffset(date: Date, now: Date): number {
	const start = (d: Date) =>
		new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
	return Math.round((start(date) - start(now)) / DAY_MS)
}

/** Where `date` falls against `now` by calendar day, or null when it does not parse. */
function placeInDays(date: DateInput, now: DateInput | undefined) {
	const value = new Date(toTime(date))
	if (Number.isNaN(value.getTime())) return null
	const reference = new Date(toTime(now ?? Date.now()))
	if (Number.isNaN(reference.getTime())) return null
	return {
		value,
		offset: dayOffset(value, reference),
		sameYear: value.getFullYear() === reference.getFullYear()
	}
}

/** "today" / "yesterday" in the locale's own words. */
const relativeDay = (offset: 0 | -1, locale: string) =>
	getRelativeTimeFormat(locale, RELATIVE_AUTO_OPTS).format(offset, 'day')

/**
 * Compact activity timestamp for a list row: the time today, "yesterday",
 * else the date (with the year when it is not this year). Unparseable input
 * returns `''`.
 */
export function formatCompactTime(
	date: DateInput,
	locale: string,
	options: { now?: DateInput | undefined } = {}
): string {
	const placed = placeInDays(date, options.now)
	if (!placed) return ''
	if (placed.offset === 0) return formatDate(placed.value, 'HH:mm', locale)
	if (placed.offset === -1) return relativeDay(-1, locale)
	return formatDate(
		placed.value,
		placed.sameYear ? 'D MMM' : 'D MMM YYYY',
		locale
	)
}

/**
 * Day-divider label for a chat timeline: "today", "yesterday", else weekday
 * and date (with the year when it is not this year). Unparseable input
 * returns `''`.
 */
export function formatDayDivider(
	date: DateInput,
	locale: string,
	options: { now?: DateInput | undefined } = {}
): string {
	const placed = placeInDays(date, options.now)
	if (!placed) return ''
	if (placed.offset === 0 || placed.offset === -1) {
		return relativeDay(placed.offset, locale)
	}
	return formatDate(
		placed.value,
		placed.sameYear ? 'dddd, MMMM D' : 'D MMM YYYY',
		locale
	)
}

/** "a, b, and c". Falls back to a comma join where `Intl.ListFormat` is missing. */
export function formatList(
	items: readonly string[],
	locale: string,
	options?: Intl.ListFormatOptions
): string {
	if (typeof Intl.ListFormat !== 'function') {
		return items.join(options?.style === 'narrow' ? ' ' : ', ')
	}
	return getListFormat(locale, options).format(items)
}

// ─── Counts ─────────────────────────────────────────────────────────────────

/**
 * Stands for "no value" in a cell or detail row that must keep its height, so
 * absent values cannot drift between a hyphen and an em dash. Not translated.
 */
export const EM_DASH = '—'

/**
 * Badge count: `150` -> `"99+"`. Negative or NaN is `"0"`. Throws a
 * `RangeError` when `max` is negative or not finite.
 */
export function formatCappedCount(count: number, max = 99): string {
	if (!Number.isFinite(max) || max < 0) {
		throw new RangeError(`max must be a finite number >= 0, got ${String(max)}`)
	}
	if (!(count > 0)) return '0'
	return count > max ? `${max}+` : String(count)
}

/**
 * Pick the plural form for `count` and fill in `{count}` (locale-formatted).
 * `pluralize(3, { one: '{count} item', other: '{count} items' }, 'en-US')`.
 */
export function pluralize(
	count: number,
	forms: Partial<Record<Intl.LDMLPluralRule, string | undefined>> & {
		other: string
	},
	locale: string
): string {
	const form = forms[getPluralRules(locale).select(count)] ?? forms.other
	return form.replaceAll('{count}', formatNumber(count, locale))
}

// ─── Bound to a locale ──────────────────────────────────────────────────────

/**
 * Every formatter that takes a locale, with that argument bound. Pass a tag,
 * or a getter that is read on every call for apps whose locale lives in their
 * i18n runtime: `export const fmt = withLocale(() => i18n.locale())`.
 */
export function withLocale(locale: string | (() => string)) {
	const get = typeof locale === 'function' ? locale : () => locale
	return {
		formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
			formatNumber(value, get(), options),
		formatPercent: (value: number, options?: Intl.NumberFormatOptions) =>
			formatPercent(value, get(), options),
		formatCurrency: (
			amount: number,
			currency: string,
			options?: Intl.NumberFormatOptions
		) => formatCurrency(amount, currency, get(), options),
		formatPrice: (amount: number, currency: string) =>
			formatPrice(amount, currency, get()),
		formatCompactNumber: (value: number) => formatCompactNumber(value, get()),
		formatBytes: (
			bytes: number,
			options?: Omit<FormatBytesOptions, 'locale'>
		) => formatBytes(bytes, { ...options, locale: get() }),
		formatDuration: (ms: number, options?: FormatDurationOptions) =>
			formatDuration(ms, get(), options),
		formatRelativeTime: (
			date: DateInput,
			options?: FormatRelativeTimeOptions
		) => formatRelativeTime(date, get(), options),
		formatWait: (value: DateInput, options?: { now?: DateInput | undefined }) =>
			formatWait(value, get(), options),
		formatDateRange: (
			start: DateInput,
			end: DateInput,
			options?: Intl.DateTimeFormatOptions
		) => formatDateRange(start, end, get(), options),
		formatDate: (
			date: DateInput,
			format: DatePreset | Intl.DateTimeFormatOptions
		) => formatDate(date, format, get()),
		formatDateTime: (date: DateInput) => formatDateTime(date, get()),
		formatCompactTime: (
			date: DateInput,
			options?: { now?: DateInput | undefined }
		) => formatCompactTime(date, get(), options),
		formatDayDivider: (
			date: DateInput,
			options?: { now?: DateInput | undefined }
		) => formatDayDivider(date, get(), options),
		formatList: (items: readonly string[], options?: Intl.ListFormatOptions) =>
			formatList(items, get(), options),
		pluralize: (
			count: number,
			forms: Partial<Record<Intl.LDMLPluralRule, string | undefined>> & {
				other: string
			}
		) => pluralize(count, forms, get())
	}
}

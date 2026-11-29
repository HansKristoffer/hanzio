export type PeriodType = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY'

function assertValidDate(date: Date, label: string): void {
	if (Number.isNaN(date.getTime())) {
		throw new RangeError(`Invalid ${label}: ${String(date)}`)
	}
}

function assertInteger(value: number, label: string): void {
	if (!Number.isInteger(value)) {
		throw new RangeError(`${label} must be an integer, got ${String(value)}`)
	}
}

/** Midnight at the start of the given (overflow-normalized) calendar day. */
function startOfDay(y: number, m: number, d: number, utc = false): Date {
	if (y >= 0 && y < 100) {
		const date = new Date(0)
		if (utc) {
			date.setUTCFullYear(y, m, d)
		} else {
			date.setFullYear(y, m, d)
			date.setHours(0, 0, 0, 0)
		}
		return date
	}
	return utc ? new Date(Date.UTC(y, m, d)) : new Date(y, m, d)
}

/**
 * Add `n` periods to `date`, keeping its time of day (wall-clock time in local
 * mode, so DST shifts don't move it). Month-based adds clamp the day of month:
 * Jan 31 + 1 month → Feb 28 (or 29).
 */
export function addPeriod(
	date: Date,
	type: PeriodType,
	n: number,
	options: { utc?: boolean | undefined } = {}
): Date {
	assertValidDate(date, 'date')
	assertInteger(n, 'n')
	const { utc = false } = options
	const y = utc ? date.getUTCFullYear() : date.getFullYear()
	let m = utc ? date.getUTCMonth() : date.getMonth()
	let d = utc ? date.getUTCDate() : date.getDate()
	switch (type) {
		case 'DAILY':
			d += n
			break
		case 'WEEKLY':
			d += n * 7
			break
		case 'MONTHLY':
			m += n
			d = Math.min(d, startOfDay(y, m + 1, 0, true).getUTCDate())
			break
		case 'QUARTERLY':
			m += n * 3
			d = Math.min(d, startOfDay(y, m + 1, 0, true).getUTCDate())
			break
		case 'YEARLY':
			m += n * 12
			d = Math.min(d, startOfDay(y, m + 1, 0, true).getUTCDate())
			break
		default:
			throw new RangeError(`Invalid period type: ${String(type)}`)
	}
	const out = new Date(date)
	if (utc) out.setUTCFullYear(y, m, d)
	else out.setFullYear(y, m, d)
	return out
}

/**
 * Calendar period containing `referenceDate`, shifted by `offset` periods
 * (`-1` = previous, `1` = next).
 *
 * `start` is midnight on the first day and `end` is midnight at the **start**
 * of the last day, so the range is inclusive for date-only comparisons. For
 * timestamps use `timestamp < addPeriod(end, 'DAILY', 1)` as the exclusive bound.
 *
 * Uses the local timezone unless `utc: true`. Weeks start on Monday (ISO)
 * unless `weekStartsOn: 0` (Sunday).
 */
export function getPeriod(
	type: PeriodType,
	referenceDate: Date = new Date(),
	offset = 0,
	options: {
		utc?: boolean | undefined
		weekStartsOn?: 0 | 1 | undefined
	} = {}
): { start: Date; end: Date } {
	assertValidDate(referenceDate, 'referenceDate')
	assertInteger(offset, 'offset')
	const { utc = false, weekStartsOn = 1 } = options
	const y = utc ? referenceDate.getUTCFullYear() : referenceDate.getFullYear()
	const m = utc ? referenceDate.getUTCMonth() : referenceDate.getMonth()
	const d = utc ? referenceDate.getUTCDate() : referenceDate.getDate()

	switch (type) {
		case 'DAILY': {
			const day = d + offset
			return {
				start: startOfDay(y, m, day, utc),
				end: startOfDay(y, m, day, utc)
			}
		}
		case 'WEEKLY': {
			const weekday = utc ? referenceDate.getUTCDay() : referenceDate.getDay()
			const weekStart = d - ((weekday - weekStartsOn + 7) % 7) + offset * 7
			return {
				start: startOfDay(y, m, weekStart, utc),
				end: startOfDay(y, m, weekStart + 6, utc)
			}
		}
		case 'MONTHLY': {
			const month = m + offset
			return {
				start: startOfDay(y, month, 1, utc),
				end: startOfDay(y, month + 1, 0, utc)
			}
		}
		case 'QUARTERLY': {
			const startMonth = m - (m % 3) + offset * 3
			return {
				start: startOfDay(y, startMonth, 1, utc),
				end: startOfDay(y, startMonth + 3, 0, utc)
			}
		}
		case 'YEARLY': {
			const year = y + offset
			return {
				start: startOfDay(year, 0, 1, utc),
				end: startOfDay(year, 11, 31, utc)
			}
		}
		default:
			throw new RangeError(`Invalid period type: ${String(type)}`)
	}
}

/**
 * Calculate the previous period date range for a given period type.
 * Same as `getPeriod(periodType, referenceDate, -1, options)`.
 */
export function getPreviousReportPeriod(
	periodType: PeriodType,
	referenceDate: Date = new Date(),
	options?: {
		utc?: boolean | undefined
		weekStartsOn?: 0 | 1 | undefined
	}
): { start: Date; end: Date } {
	return getPeriod(periodType, referenceDate, -1, options)
}

export type FormatPeriodLabelOptions = {
	includeDay?: boolean | undefined
	/** Default `'en-GB'`. */
	locale?: string | undefined
	/** Joins the two formatted dates. Default `' — '`. Ignored when `collapse` is set. */
	separator?: string | undefined
	/**
	 * Use `Intl.DateTimeFormat#formatRange`, which drops repeated parts and uses
	 * the locale's range dash: "January – March 2025" instead of
	 * "January 2025 — March 2025".
	 */
	collapse?: boolean | undefined
	/** IANA time zone, e.g. `'UTC'` for periods from `getPeriod(..., { utc: true })`. */
	timeZone?: string | undefined
}

const PERIOD_FORMATTER_CACHE_MAX = 64
let periodFormatterCache: Map<string, Intl.DateTimeFormat> | undefined
let tzJanRef: Date | undefined
let tzJulRef: Date | undefined

function localTzKey(): string {
	if (!tzJanRef) {
		tzJanRef = new Date(1735689600000) // 2025-01-01T00:00:00Z
		tzJulRef = new Date(1751328000000) // 2025-07-01T00:00:00Z
	}
	return `\0${tzJanRef.getTimezoneOffset()},${tzJulRef!.getTimezoneOffset()}`
}

function getPeriodFormatter(
	locale: string,
	includeDay: boolean,
	timeZone: string | undefined
): Intl.DateTimeFormat {
	const tzKey = timeZone ?? localTzKey()
	const key = `${locale}\0${includeDay ? '1' : '0'}\0${tzKey}`
	if (!periodFormatterCache) {
		periodFormatterCache = new Map()
	}
	let format = periodFormatterCache.get(key)
	if (format) return format

	format = new Intl.DateTimeFormat(locale, {
		year: 'numeric',
		month: 'long',
		...(includeDay && { day: 'numeric' }),
		...(timeZone !== undefined && { timeZone })
	})
	if (periodFormatterCache.size >= PERIOD_FORMATTER_CACHE_MAX) {
		const oldest = periodFormatterCache.keys().next().value
		if (oldest !== undefined) periodFormatterCache.delete(oldest)
	}
	periodFormatterCache.set(key, format)
	return format
}

/**
 * Format a date range as a human-readable period label.
 * The third argument is either `includeDay` or an options object.
 */
export function formatPeriodLabel(
	start: Date | string,
	end: Date | string,
	options: boolean | FormatPeriodLabelOptions = false
): string {
	const {
		includeDay = false,
		locale = 'en-GB',
		separator = ' — ',
		collapse = false,
		timeZone
	} = typeof options === 'boolean' ? { includeDay: options } : options
	const s = start instanceof Date ? start : new Date(start)
	if (Number.isNaN(s.getTime())) {
		throw new RangeError(`Invalid start date: ${String(start)}`)
	}
	const e = end instanceof Date ? end : new Date(end)
	if (Number.isNaN(e.getTime())) {
		throw new RangeError(`Invalid end date: ${String(end)}`)
	}
	const format = getPeriodFormatter(locale, includeDay, timeZone)
	return collapse
		? format.formatRange(s, e)
		: `${format.format(s)}${separator}${format.format(e)}`
}

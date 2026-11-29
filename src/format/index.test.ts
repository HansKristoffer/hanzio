import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
	type DateInput,
	type DatePreset,
	type FormatBytesOptions,
	type FormatDurationOptions,
	type FormatRelativeTimeOptions,
	formatBytes,
	formatCappedCount,
	formatClockDuration,
	formatCompactNumber,
	formatCompactTime,
	formatCurrency,
	formatDate,
	formatDateRange,
	formatDateTime,
	formatDayDivider,
	formatDuration,
	formatList,
	formatNumber,
	formatPercent,
	formatPrice,
	formatRelativeTime,
	formatWait,
	getNumberFormat,
	pluralize,
	splitDuration,
	withLocale
} from '.'
import * as format from '.'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = new Date('2026-09-28T12:00:00Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms)

describe('cached formatters', () => {
	test('same instance for equal options regardless of key order', () => {
		const a = getNumberFormat('en-US', {
			style: 'currency',
			currency: 'EUR'
		})
		const b = getNumberFormat('en-US', {
			currency: 'EUR',
			style: 'currency'
		})
		expect(a).toBe(b)
		expect(getNumberFormat('da-DK')).not.toBe(getNumberFormat('en-US'))
	})

	test('treats empty options, undefined, and undefined properties identically', () => {
		const plain = getNumberFormat('en-US')
		expect(getNumberFormat('en-US', undefined)).toBe(plain)
		expect(getNumberFormat('en-US', {})).toBe(plain)
		expect(getNumberFormat('en-US', { notation: undefined })).toBe(plain)
		// Consecutive identical call hits MRU fast path
		expect(getNumberFormat('en-US')).toBe(plain)
	})

	test('date formatters follow a time zone change at runtime', () => {
		// `bun test` runs in UTC without setting TZ, so restore the zone it had.
		const originalTz = new Intl.DateTimeFormat().resolvedOptions().timeZone
		const date = new Date('2026-01-31T20:00:00Z')
		try {
			process.env.TZ = 'UTC'
			expect(formatDate(date, 'HH:mm', 'en-GB')).toBe('20:00')
			expect(formatDateTime(date, 'en-GB')).toBe('31 Jan 2026, 20:00')
			process.env.TZ = 'Asia/Tokyo'
			expect(formatDate(date, 'HH:mm', 'en-GB')).toBe('05:00')
			expect(formatDateTime(date, 'en-GB')).toBe('1 Feb 2026, 05:00')
			expect(formatDateRange(date, date, 'en-GB')).toBe('1 Feb 2026')
			// An explicit timeZone ignores the default.
			expect(
				formatDate(date, { hour: '2-digit', timeZone: 'UTC' }, 'en-GB')
			).toBe('20')
		} finally {
			process.env.TZ = originalTz
		}
	})
})

describe('numbers', () => {
	test('formatNumber', () => {
		expect(formatNumber(1234567.891, 'en-US')).toBe('1,234,567.891')
		expect(formatNumber(1234567.891, 'da-DK')).toBe('1.234.567,891')
		expect(formatNumber(1.005, 'en-US', { maximumFractionDigits: 1 })).toBe('1')
	})

	test('formatPercent takes a fraction', () => {
		expect(formatPercent(0.25, 'en-US')).toBe('25%')
		expect(formatPercent(0.1234, 'en-US', { maximumFractionDigits: 1 })).toBe(
			'12.3%'
		)
		expect(formatPercent(0.25, 'da-DK')).toBe('25 %')
	})

	test('formatCurrency', () => {
		expect(formatCurrency(12.5, 'USD', 'en-US')).toBe('$12.50')
		expect(
			formatCurrency(2500, 'DKK', 'da-DK', { maximumFractionDigits: 0 })
		).toBe('2.500 kr.')
	})

	test('formatCompactNumber', () => {
		expect(formatCompactNumber(1234, 'en-US')).toBe('1.2K')
		expect(formatCompactNumber(5_600_000, 'en-US')).toBe('5.6M')
		expect(formatCompactNumber(999, 'en-US')).toBe('999')
	})
})

describe('formatBytes', () => {
	test('lullu defaults: whole KB, one decimal from MB', () => {
		expect(formatBytes(0)).toBe('0 B')
		expect(formatBytes(1023)).toBe('1,023 B')
		expect(formatBytes(1024)).toBe('1 KB')
		expect(formatBytes(12_900)).toBe('13 KB')
		expect(formatBytes(3.45 * 1024 * 1024)).toBe('3.5 MB')
		expect(formatBytes(2 * 1024 ** 3)).toBe('2 GB')
	})

	test('options', () => {
		expect(formatBytes(-0)).toBe('0 B')
		expect(formatBytes(1500, { binary: false })).toBe('2 KB')
		expect(formatBytes(1500, { binary: false, decimals: 2 })).toBe('1.5 KB')
		expect(formatBytes(3.45 * 1024 * 1024, { locale: 'da-DK' })).toBe('3,5 MB')
		expect(formatBytes(1024 ** 6)).toBe('1,024 PB')
	})

	test('non-finite input is empty', () => {
		expect(formatBytes(Number.NaN)).toBe('')
		expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('')
		expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe('')
	})

	test('a value that rounds up to the base moves to the next unit', () => {
		expect(formatBytes(1023.9)).toBe('1 KB')
		expect(formatBytes(1023.99 * 1024)).toBe('1 MB')
		expect(formatBytes(-1023.9)).toBe('-1 KB')
		expect(formatBytes(999.6, { binary: false })).toBe('1 KB')
		expect(formatBytes(1023.94, { decimals: 1 })).toBe('1,023.9 B')
		expect(formatBytes(1023.96, { decimals: 1 })).toBe('1 KB')
		expect(formatBytes(1023.96 * 1024 ** 5)).toBe('1,024 PB')
	})

	test('explicit decimals apply to bytes too', () => {
		expect(formatBytes(512.25)).toBe('512 B')
		expect(formatBytes(512.25, { decimals: 1 })).toBe('512.3 B')
	})

	test('fixed keeps trailing zeros, grouping: false drops separators', () => {
		const toFixedStyle = { fixed: true, grouping: false } as const
		expect(formatBytes(1023, toFixedStyle)).toBe('1023 B')
		expect(formatBytes(12_900, toFixedStyle)).toBe('13 KB')
		expect(formatBytes(2 * 1024 ** 2, toFixedStyle)).toBe('2.0 MB')
		expect(formatBytes(2 * 1024 ** 2, { fixed: true })).toBe('2.0 MB')
		expect(formatBytes(1024, { decimals: 2, fixed: true })).toBe('1.00 KB')
		expect(formatBytes(1023.96, { decimals: 1, fixed: true })).toBe('1.0 KB')
		expect(formatBytes(1024 ** 6, { grouping: false })).toBe('1024 PB')
		// The default keeps the locale's grouping ('auto'), which skips 4 digits in es-ES.
		expect(formatBytes(1023, { locale: 'es-ES' })).toBe('1023 B')
		expect(withLocale('da-DK').formatBytes(2 * 1024 ** 2, toFixedStyle)).toBe(
			'2,0 MB'
		)
	})
})

describe('durations', () => {
	test('splitDuration', () => {
		expect(splitDuration(DAY + 2 * HOUR + 3 * MINUTE + 4 * SECOND + 5)).toEqual(
			{ days: 1, hours: 2, minutes: 3, seconds: 4, milliseconds: 5 }
		)
		expect(splitDuration(-5)).toEqual({
			days: 0,
			hours: 0,
			minutes: 0,
			seconds: 0,
			milliseconds: 0
		})
		expect(splitDuration(Number.NaN).seconds).toBe(0)
	})

	test('formatClockDuration', () => {
		expect(formatClockDuration(0)).toBe('0:00')
		expect(formatClockDuration(5 * MINUTE + 9 * SECOND)).toBe('5:09')
		expect(formatClockDuration(HOUR + 5 * MINUTE + 9 * SECOND + 999)).toBe(
			'1:05:09'
		)
		expect(formatClockDuration(DAY + HOUR)).toBe('25:00:00')
		expect(formatClockDuration(-5 * SECOND)).toBe('0:00')
	})

	test('formatClockDuration returns empty for non-finite input', () => {
		expect(formatClockDuration(Number.NaN)).toBe('')
		expect(formatClockDuration(Number.POSITIVE_INFINITY)).toBe('')
		expect(formatClockDuration(Number.NEGATIVE_INFINITY)).toBe('')
	})

	test('formatDuration styles', () => {
		const ms = HOUR + 5 * MINUTE + 30 * SECOND
		expect(formatDuration(ms, 'en-US')).toBe('1 hr, 5 min')
		expect(formatDuration(ms, 'en-US', { style: 'narrow' })).toBe('1h 5m')
		expect(formatDuration(ms, 'en-US', { style: 'long' })).toBe(
			'1 hour, 5 minutes'
		)
		expect(formatDuration(ms, 'en-US', { maxUnits: 3 })).toBe(
			'1 hr, 5 min, 30 sec'
		)
		expect(formatDuration(ms, 'da-DK', { style: 'long' })).toBe(
			'1 time og 5 minutter'
		)
	})

	test('formatDuration rejects a maxUnits that is not a whole number >= 1', () => {
		expect(() => formatDuration(HOUR, 'en-US', { maxUnits: 0 })).toThrow(
			new RangeError('maxUnits must be an integer >= 1, got 0')
		)
		expect(() => formatDuration(HOUR, 'en-US', { maxUnits: 1.5 })).toThrow(
			RangeError
		)
		expect(() =>
			formatDuration(HOUR, 'en-US', { maxUnits: Number.NaN })
		).toThrow('got NaN')
		expect(formatDuration(HOUR + MINUTE, 'en-US', { maxUnits: 1 })).toBe('1 hr')
	})

	test('formatDuration units stay adjacent', () => {
		expect(formatDuration(DAY + 5 * MINUTE, 'en-US')).toBe('1 day')
		expect(formatDuration(250, 'en-US')).toBe('250 ms')
		expect(formatDuration(1500, 'en-US')).toBe('1 sec, 500 ms')
		expect(formatDuration(0, 'en-US')).toBe('0 sec')
	})
})

describe('formatRelativeTime', () => {
	const rel = (ms: number, options = {}) =>
		formatRelativeTime(ago(ms), 'en-US', { now: NOW, ...options })

	test('picks the best unit', () => {
		expect(rel(10 * SECOND)).toBe('10 seconds ago')
		expect(rel(5 * MINUTE)).toBe('5 minutes ago')
		expect(rel(3 * HOUR)).toBe('3 hours ago')
		expect(rel(2 * DAY)).toBe('2 days ago')
		expect(rel(60 * DAY)).toBe('2 months ago')
		expect(rel(730 * DAY)).toBe('2 years ago')
		expect(rel(-2 * DAY)).toBe('in 2 days')
	})

	test('numeric and suffix options', () => {
		expect(rel(DAY)).toBe('yesterday')
		expect(rel(DAY, { numeric: 'always' })).toBe('1 day ago')
		expect(rel(5 * MINUTE, { style: 'short' })).toBe('5 min. ago')
		expect(rel(5 * MINUTE, { withSuffix: false })).toBe('5 minutes')
		expect(rel(-5 * MINUTE, { withSuffix: false })).toBe('5 minutes')
		expect(
			formatRelativeTime(ago(DAY), 'da-DK', { now: NOW, numeric: 'auto' })
		).toBe('i går')
	})

	test('never shows a rounded amount that equals the next unit', () => {
		const always = { numeric: 'always' }
		expect(rel(59_600, always)).toBe('1 minute ago')
		expect(rel(59_400, always)).toBe('59 seconds ago')
		expect(rel(59.6 * MINUTE, always)).toBe('1 hour ago')
		expect(rel(23.6 * HOUR, always)).toBe('1 day ago')
		expect(rel(29.6 * DAY, always)).toBe('1 month ago')
		expect(rel(11.6 * 30 * DAY, always)).toBe('1 year ago')
		expect(rel(-59_600, always)).toBe('in 1 minute')
	})

	test('past and future round alike', () => {
		expect(rel(345 * DAY, { numeric: 'always' })).toBe('1 year ago')
		expect(rel(-345 * DAY, { numeric: 'always' })).toBe('in 1 year')
	})

	test('a moment ago keeps its sign and never prints -0', () => {
		expect(rel(400)).toBe('now')
		expect(rel(400, { numeric: 'always' })).toBe('0 seconds ago')
		expect(rel(-400, { numeric: 'always' })).toBe('in 0 seconds')
		expect(rel(400, { withSuffix: false })).toBe('0 seconds')
	})

	test('accepts strings and epoch numbers; garbage is empty', () => {
		expect(
			formatRelativeTime('2026-09-28T11:00:00Z', 'en-US', { now: NOW })
		).toBe('1 hour ago')
		expect(
			formatRelativeTime(NOW.getTime() + HOUR, 'en-US', { now: NOW })
		).toBe('in 1 hour')
		expect(formatRelativeTime('nope', 'en-US', { now: NOW })).toBe('')
	})
})

// Ported from lullu packages/utils/formatWait.test.ts.
describe('formatWait', () => {
	test('a duration in milliseconds is a compact unit label', () => {
		expect(formatWait(14 * MINUTE, 'en-US')).toBe('14 min')
		expect(formatWait(2 * HOUR, 'en-US')).toBe('2 hr')
		expect(formatWait(3 * DAY, 'en-US')).toBe('3 days')
	})

	test('it floors rather than rounds', () => {
		expect(formatWait(14 * MINUTE + 50_000, 'en-US')).toBe('14 min')
		expect(formatWait(59 * MINUTE + 59_000, 'en-US')).toBe('59 min')
		expect(formatWait(47 * HOUR, 'en-US')).toBe('1 day')
	})

	test('anything under a minute is one minute, not seconds', () => {
		expect(formatWait(0, 'en-US')).toBe('1 min')
		expect(formatWait(45_000, 'en-US')).toBe('1 min')
	})

	test('unit boundaries', () => {
		expect(formatWait(HOUR - 1, 'en-US')).toBe('59 min')
		expect(formatWait(HOUR, 'en-US')).toBe('1 hr')
		expect(formatWait(DAY - 1, 'en-US')).toBe('23 hr')
		expect(formatWait(DAY, 'en-US')).toBe('1 day')
	})

	test('a timestamp measures elapsed time', () => {
		const since = ago(90 * MINUTE)
		expect(formatWait(since, 'en-US', { now: NOW })).toBe('1 hr')
		expect(formatWait(since.toISOString(), 'en-US', { now: NOW })).toBe('1 hr')
	})

	test('a future timestamp is zero waiting, not negative', () => {
		expect(formatWait(ago(-HOUR), 'en-US', { now: NOW })).toBe('1 min')
	})

	test('unparseable input is empty', () => {
		expect(formatWait('nope', 'en-US', { now: NOW })).toBe('')
		expect(formatWait(Number.NaN, 'en-US')).toBe('')
		expect(formatWait(Number.POSITIVE_INFINITY, 'en-US')).toBe('')
		expect(formatWait(Number.NEGATIVE_INFINITY, 'en-US')).toBe('')
	})

	test('other locales get their own words', () => {
		expect(formatWait(14 * MINUTE, 'da-DK')).toBe('14 min.')
		expect(formatWait(2 * HOUR, 'da-DK')).toBe('2 t.')
		expect(formatWait(2 * HOUR, 'de-DE')).toBe('2 Std.')
	})
})

describe('formatDateRange', () => {
	// ICU versions disagree on spaces around the range dash.
	const range = (...args: Parameters<typeof formatDateRange>) =>
		formatDateRange(...args).replace(/\s*\u2013\s*/g, '\u2013')

	test('collapses shared parts with the default fields', () => {
		expect(
			range('2026-08-24', '2026-08-30', 'en-GB', { timeZone: 'UTC' })
		).toBe('24\u201330 Aug 2026')
		expect(
			range('2026-08-24', '2026-09-02', 'en-US', { timeZone: 'UTC' })
		).toBe('Aug 24\u2013Sep 2, 2026')
	})

	test('explicit fields replace the default', () => {
		expect(
			range('2026-01-10', '2026-03-10', 'en-US', {
				month: 'long',
				year: 'numeric',
				timeZone: 'UTC'
			})
		).toBe('January\u2013March 2026')
	})
})

describe('formatList', () => {
	test('conjunction and disjunction', () => {
		expect(formatList(['a', 'b', 'c'], 'en-US')).toBe('a, b, and c')
		expect(formatList(['a', 'b'], 'da-DK')).toBe('a og b')
		expect(formatList(['a', 'b'], 'en-US', { type: 'disjunction' })).toBe(
			'a or b'
		)
		expect(formatList([], 'en-US')).toBe('')
	})
})

describe('formatCappedCount', () => {
	test('caps and clamps', () => {
		expect(formatCappedCount(5)).toBe('5')
		expect(formatCappedCount(99)).toBe('99')
		expect(formatCappedCount(100)).toBe('99+')
		expect(formatCappedCount(12, 9)).toBe('9+')
		expect(formatCappedCount(-3)).toBe('0')
		expect(formatCappedCount(Number.NaN)).toBe('0')
		expect(formatCappedCount(3, 0)).toBe('0+')
	})

	test('rejects a negative or non-finite max', () => {
		expect(() => formatCappedCount(3, -1)).toThrow(
			new RangeError('max must be a finite number >= 0, got -1')
		)
		expect(() => formatCappedCount(3, Number.NaN)).toThrow('got NaN')
		expect(() => formatCappedCount(3, Number.POSITIVE_INFINITY)).toThrow(
			RangeError
		)
	})
})

describe('pluralize', () => {
	const items = { one: '{count} item', other: '{count} items' }

	test('picks the form and fills in the count', () => {
		expect(pluralize(1, items, 'en-US')).toBe('1 item')
		expect(pluralize(0, items, 'en-US')).toBe('0 items')
		expect(pluralize(1234, items, 'en-US')).toBe('1,234 items')
		expect(pluralize(1234, items, 'da-DK')).toBe('1.234 items')
	})

	test('falls back to other when the form is missing', () => {
		expect(pluralize(1, { other: '{count} fish' }, 'en-US')).toBe('1 fish')
	})
})

describe('date presets', () => {
	// Local-time constructors: these formatters work in the runtime's zone.
	const date = new Date(2026, 2, 5, 7, 4)

	test('formatDate follows the locale, with a 24-hour HH', () => {
		expect(formatDate(date, 'D MMM', 'en-GB')).toBe('5 Mar')
		expect(formatDate(date, 'D MMM', 'en-US')).toBe('Mar 5')
		expect(formatDate(date, 'HH:mm', 'en-US')).toBe('07:04')
		expect(formatDate(date, 'DD/MM/YYYY', 'da-DK')).toBe('05.03.2026')
		expect(formatDate(date, 'MMMM YYYY', 'en-US')).toBe('March 2026')
	})

	test('formatDate rejects a string that is not a preset', () => {
		// Untyped callers (JSON config, JS) can still pass any string.
		const unknownPreset = 'YYYY-MM-DD' as DatePreset
		expect(() => formatDate(date, unknownPreset, 'en-US')).toThrow(
			new RangeError('Unknown date preset: "YYYY-MM-DD"')
		)
		expect(() => formatDate(date, 'toString' as DatePreset, 'en-US')).toThrow(
			RangeError
		)
	})

	test('formatDate takes Intl.DateTimeFormat options instead of a preset', () => {
		expect(
			formatDate(
				date,
				{ weekday: 'long', day: 'numeric', month: 'long' },
				'en-GB'
			)
		).toBe('Thursday 5 March')
		expect(
			formatDate(
				Date.UTC(2026, 2, 5, 23, 30),
				{ dateStyle: 'short', timeZone: 'Asia/Tokyo' },
				'en-GB'
			)
		).toBe('06/03/2026')
		expect(
			withLocale(() => 'en-US').formatDate(date, { year: '2-digit' })
		).toBe('26')
	})

	test('formatDateTime uses medium date and short time', () => {
		// The joiner (", " or " at ") differs between ICU versions.
		expect(formatDateTime(date, 'en-GB')).toMatch(/^5 Mar 2026.+07:04$/)
	})

	test('formatCompactTime: time today, yesterday, then the date', () => {
		const now = new Date(2026, 2, 5, 18, 0)
		expect(formatCompactTime(date, 'en-GB', { now })).toBe('07:04')
		expect(
			formatCompactTime(new Date(2026, 2, 4, 23, 0), 'en-GB', { now })
		).toBe('yesterday')
		expect(formatCompactTime(new Date(2026, 0, 2), 'en-GB', { now })).toBe(
			'2 Jan'
		)
		expect(formatCompactTime(new Date(2025, 0, 2), 'en-GB', { now })).toBe(
			'2 Jan 2025'
		)
		expect(formatCompactTime('nope', 'en-GB', { now })).toBe('')
		expect(formatCompactTime(date, 'en-GB', { now: 'nope' })).toBe('')
	})

	test('formatDayDivider: today, yesterday, then weekday and date', () => {
		const now = new Date(2026, 2, 5, 18, 0)
		expect(formatDayDivider(date, 'en-US', { now })).toBe('today')
		expect(formatDayDivider(new Date(2026, 2, 4), 'da-DK', { now })).toBe(
			'i går'
		)
		expect(formatDayDivider(new Date(2026, 2, 2), 'en-US', { now })).toBe(
			'Monday, March 2'
		)
		expect(formatDayDivider(new Date(2025, 2, 2), 'en-GB', { now })).toBe(
			'2 Mar 2025'
		)
		expect(formatDayDivider(date, 'en-US', { now: Number.NaN })).toBe('')
	})
})

// Intl separates currency symbols with a no-break space.
const plain = (value: string) => value.replace(/\s/g, ' ')

describe('formatPrice', () => {
	test('drops minor units on whole amounts only', () => {
		expect(plain(formatPrice(2500, 'DKK', 'da-DK'))).toBe('2.500 kr.')
		expect(plain(formatPrice(199.95, 'DKK', 'da-DK'))).toBe('199,95 kr.')
		expect(formatPrice(12.5, 'USD', 'en-US')).toBe('$12.50')
		expect(formatPrice(1500.5, 'JPY', 'en-US')).toBe('¥1,501')
	})
})

test('withLocale reads the locale on every call', () => {
	let locale = 'en-US'
	const fmt = withLocale(() => locale)
	expect(fmt.formatNumber(1234.5)).toBe('1,234.5')
	expect(fmt.formatBytes(3.45 * 1024 * 1024)).toBe('3.5 MB')
	locale = 'da-DK'
	expect(fmt.formatNumber(1234.5)).toBe('1.234,5')
	expect(fmt.formatBytes(3.45 * 1024 * 1024)).toBe('3,5 MB')
	expect(fmt.formatBytes(1500, { binary: false, decimals: 2 })).toBe('1,5 KB')
	expect(plain(fmt.formatPrice(10, 'EUR'))).toBe('10 €')
	expect(fmt.formatDate(new Date(2026, 2, 5), 'D MMM YYYY')).toBe(
		'5. mar. 2026'
	)
})

test('withLocale accepts a locale tag', () => {
	const fmt = withLocale('da-DK')
	expect(fmt.formatList(['a', 'b'])).toBe('a og b')
	expect(fmt.formatBytes(3.45 * 1024 * 1024)).toBe('3,5 MB')
	expect(
		fmt.pluralize(2, { one: '{count} vare', other: '{count} varer' })
	).toBe('2 varer')
})

test('withLocale binds every exported locale-aware formatter', () => {
	// Cached Intl getters build formatters rather than format a value; the rest
	// of this set are locale-independent helpers.
	const notBound = new Set([
		'withLocale',
		'getNumberFormat',
		'getDateTimeFormat',
		'getRelativeTimeFormat',
		'getListFormat',
		'getPluralRules',
		'splitDuration',
		'formatClockDuration',
		'formatCappedCount'
	])
	const localeFormatters = Object.entries(format)
		.filter(
			([name, value]) => typeof value === 'function' && !notBound.has(name)
		)
		.map(([name]) => name)
	const bound = withLocale('en-US')
	expect(localeFormatters.length).toBeGreaterThan(10)
	expect(localeFormatters).toContain('formatBytes')
	expect(Object.keys(bound).sort()).toEqual(localeFormatters.sort())
})

test('types: DateInput, exactOptionalPropertyTypes options, and withLocale', () => {
	expectTypeOf<DateInput>().toEqualTypeOf<Date | string | number>()
	expectTypeOf<'D MMM'>().toExtend<DatePreset>()

	const bytesOpts: FormatBytesOptions = {
		locale: undefined,
		decimals: undefined,
		binary: undefined
	}
	const durationOpts: FormatDurationOptions = {
		style: undefined,
		maxUnits: undefined
	}
	const relOpts: FormatRelativeTimeOptions = {
		now: undefined,
		numeric: undefined,
		style: undefined,
		withSuffix: undefined
	}
	expect(formatBytes(0, bytesOpts)).toBe('0 B')
	expect(formatDuration(0, 'en-US', durationOpts)).toBe('0 sec')
	expect(formatRelativeTime(NOW, 'en-US', { ...relOpts, now: NOW })).toBe('now')
	expect(formatWait(MINUTE, 'en-US', { now: undefined })).toBe('1 min')
	expect(formatCompactTime('nope', 'en-US', { now: undefined })).toBe('')
	expect(formatDayDivider('nope', 'en-US', { now: undefined })).toBe('')

	const fmt = withLocale('en-US')
	const _typeCheck = () => {
		// @ts-expect-error locale is bound by withLocale
		fmt.formatBytes(1024, { locale: 'da-DK' })
		// @ts-expect-error invalid DatePreset
		formatDate(NOW, 'YYYY-MM-DD', 'en-US')
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

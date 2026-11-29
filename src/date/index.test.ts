import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
	addPeriod,
	formatPeriodLabel,
	getPeriod,
	getPreviousReportPeriod,
	type PeriodType
} from '.'

describe('getPreviousReportPeriod', () => {
	test('MONTHLY returns previous calendar month', () => {
		const ref = new Date(2025, 2, 15)
		const { start, end } = getPreviousReportPeriod('MONTHLY', ref)
		expect(start.getFullYear()).toBe(2025)
		expect(start.getMonth()).toBe(1)
		expect(start.getDate()).toBe(1)
		expect(end.getMonth()).toBe(1)
		expect(end.getDate()).toBe(28)
	})

	test('YEARLY returns previous full year', () => {
		const ref = new Date(2025, 6, 1)
		const { start, end } = getPreviousReportPeriod('YEARLY', ref)
		expect(start).toEqual(new Date(2024, 0, 1))
		expect(end).toEqual(new Date(2024, 11, 31))
	})

	test('forwards utc and weekStartsOn options', () => {
		const wed = new Date('2025-01-01T23:30:00Z')
		expect(
			getPreviousReportPeriod('WEEKLY', wed, { utc: true, weekStartsOn: 0 })
		).toEqual({
			start: new Date('2024-12-22T00:00:00Z'),
			end: new Date('2024-12-28T00:00:00Z')
		})
	})
})

describe('formatPeriodLabel', () => {
	test('formats month/year range', () => {
		const label = formatPeriodLabel(new Date(2025, 0, 1), new Date(2025, 0, 31))
		expect(label).toContain('2025')
		expect(label).toContain('—')
	})
})

describe('getPeriod', () => {
	const originalTz = process.env.TZ
	beforeAll(() => {
		process.env.TZ = 'Europe/Copenhagen'
	})
	afterAll(() => {
		if (originalTz === undefined) delete process.env.TZ
		else process.env.TZ = originalTz
	})

	test('offset 0 is the current period', () => {
		const ref = new Date(2025, 4, 14, 15, 30)
		expect(getPeriod('DAILY', ref)).toEqual({
			start: new Date(2025, 4, 14),
			end: new Date(2025, 4, 14)
		})
		expect(getPeriod('MONTHLY', ref)).toEqual({
			start: new Date(2025, 4, 1),
			end: new Date(2025, 4, 31)
		})
		expect(getPeriod('YEARLY', ref, 1)).toEqual({
			start: new Date(2026, 0, 1),
			end: new Date(2026, 11, 31)
		})
	})

	test('weeks start on Monday by default, Sunday with weekStartsOn: 0', () => {
		const wednesday = new Date(2025, 0, 1)
		expect(getPeriod('WEEKLY', wednesday)).toEqual({
			start: new Date(2024, 11, 30),
			end: new Date(2025, 0, 5)
		})
		expect(getPeriod('WEEKLY', wednesday, 0, { weekStartsOn: 0 })).toEqual({
			start: new Date(2024, 11, 29),
			end: new Date(2025, 0, 4)
		})
		const sunday = new Date(2025, 0, 5)
		expect(getPeriod('WEEKLY', sunday).start).toEqual(new Date(2024, 11, 30))
		expect(getPeriod('WEEKLY', sunday, -1).start).toEqual(
			new Date(2024, 11, 23)
		)
	})

	test('quarter boundaries', () => {
		expect(getPeriod('QUARTERLY', new Date(2025, 2, 31))).toEqual({
			start: new Date(2025, 0, 1),
			end: new Date(2025, 2, 31)
		})
		expect(getPeriod('QUARTERLY', new Date(2025, 3, 1))).toEqual({
			start: new Date(2025, 3, 1),
			end: new Date(2025, 5, 30)
		})
		expect(getPreviousReportPeriod('QUARTERLY', new Date(2025, 1, 10))).toEqual(
			{ start: new Date(2024, 9, 1), end: new Date(2024, 11, 31) }
		)
		expect(getPeriod('QUARTERLY', new Date(2025, 10, 5), 2).start).toEqual(
			new Date(2026, 3, 1)
		)
	})

	test('stays on local midnight across DST changes', () => {
		// Europe/Copenhagen switches to summer time on 2025-03-30
		const week = getPeriod('WEEKLY', new Date(2025, 2, 27))
		expect(week.start).toEqual(new Date(2025, 2, 24))
		expect(week.end).toEqual(new Date(2025, 2, 30))
		const next = getPeriod('WEEKLY', new Date(2025, 2, 27), 1)
		expect(next.start.getHours()).toBe(0)
		expect(next.start.getDate()).toBe(31)
		const day = getPeriod('DAILY', new Date(2025, 2, 30, 12), 1)
		expect(day.start).toEqual(new Date(2025, 2, 31))
	})

	test('utc option uses UTC calendar fields', () => {
		// 23:30 UTC on Feb 28 is already March 1 in Copenhagen
		const ref = new Date('2025-02-28T23:30:00Z')
		expect(getPeriod('MONTHLY', ref).start).toEqual(new Date(2025, 2, 1))
		expect(getPeriod('MONTHLY', ref, 0, { utc: true })).toEqual({
			start: new Date('2025-02-01T00:00:00Z'),
			end: new Date('2025-02-28T00:00:00Z')
		})
		expect(getPeriod('WEEKLY', ref, 0, { utc: true }).start).toEqual(
			new Date('2025-02-24T00:00:00Z')
		)
	})
})

describe('addPeriod', () => {
	test('clamps day of month for month-based periods', () => {
		expect(addPeriod(new Date(2025, 0, 31), 'MONTHLY', 1)).toEqual(
			new Date(2025, 1, 28)
		)
		expect(addPeriod(new Date(2024, 0, 31), 'MONTHLY', 1)).toEqual(
			new Date(2024, 1, 29)
		)
		expect(addPeriod(new Date(2025, 2, 31), 'MONTHLY', -1)).toEqual(
			new Date(2025, 1, 28)
		)
		expect(addPeriod(new Date(2025, 10, 30), 'QUARTERLY', 1)).toEqual(
			new Date(2026, 1, 28)
		)
		expect(addPeriod(new Date(2024, 1, 29), 'YEARLY', 1)).toEqual(
			new Date(2025, 1, 28)
		)
	})

	test('days and weeks keep the time of day', () => {
		expect(addPeriod(new Date(2025, 0, 30, 9, 15), 'DAILY', 3)).toEqual(
			new Date(2025, 1, 2, 9, 15)
		)
		expect(addPeriod(new Date(2025, 0, 1), 'WEEKLY', -1)).toEqual(
			new Date(2024, 11, 25)
		)
	})

	test('utc option', () => {
		expect(
			addPeriod(new Date('2025-01-31T22:00:00Z'), 'MONTHLY', 1, { utc: true })
		).toEqual(new Date('2025-02-28T22:00:00Z'))
	})
})

describe('formatPeriodLabel options', () => {
	test('positional includeDay keeps the classic output', () => {
		expect(formatPeriodLabel(new Date(2025, 0, 1), new Date(2025, 2, 31))).toBe(
			'January 2025 — March 2025'
		)
		expect(
			formatPeriodLabel(new Date(2025, 0, 1), new Date(2025, 2, 31), true)
		).toBe('1 January 2025 — 31 March 2025')
	})

	test('locale, separator, collapse and timeZone', () => {
		const s = new Date(2025, 0, 1)
		const e = new Date(2025, 2, 31)
		expect(
			formatPeriodLabel(s, e, { locale: 'en-US', separator: ' to ' })
		).toBe('January 2025 to March 2025')
		expect(formatPeriodLabel(s, e, { collapse: true })).toBe(
			'January – March 2025'
		)
		expect(
			formatPeriodLabel(
				new Date('2025-02-01T00:00:00Z'),
				new Date('2025-02-28T00:00:00Z'),
				{ includeDay: true, timeZone: 'UTC' }
			)
		).toBe('1 February 2025 — 28 February 2025')
	})

	test('follows a time zone change at runtime', () => {
		// `bun test` runs in UTC without setting TZ, so restore the zone it had.
		const originalTz = new Intl.DateTimeFormat().resolvedOptions().timeZone
		const date = new Date('2025-01-31T20:00:00Z')
		try {
			process.env.TZ = 'UTC'
			expect(formatPeriodLabel(date, date, true)).toBe(
				'31 January 2025 — 31 January 2025'
			)
			process.env.TZ = 'Asia/Tokyo'
			expect(formatPeriodLabel(date, date, true)).toBe(
				'1 February 2025 — 1 February 2025'
			)
		} finally {
			process.env.TZ = originalTz
		}
	})

	test('throws RangeError on invalid start or end date', () => {
		const valid = new Date('2025-01-01T00:00:00Z')
		expect(() => formatPeriodLabel('not-a-date', valid)).toThrow(RangeError)
		expect(() => formatPeriodLabel('not-a-date', valid)).toThrow('not-a-date')
		expect(() => formatPeriodLabel(valid, new Date(Number.NaN))).toThrow(
			RangeError
		)
	})

	test('handles more than 64 distinct formatter cache keys cleanly', () => {
		const s = new Date('2025-01-01T00:00:00Z')
		const e = new Date('2025-01-31T00:00:00Z')
		for (let i = 0; i < 70; i++) {
			const tz = `Etc/GMT${i % 12 === 0 ? '' : i % 2 === 0 ? `+${i % 12}` : `-${i % 12}`}`
			const locale = i % 2 === 0 ? 'en-GB' : 'en-US'
			const label = formatPeriodLabel(s, e, {
				locale,
				includeDay: i % 3 === 0,
				timeZone: tz
			})
			expect(label).toContain('2025')
		}
	})
})

describe('date edge cases and types', () => {
	test('handles years 0..99 without shifting to 1900..1999', () => {
		// Year 0 is a leap year (Feb has 29 days); 1900 is not (28 days).
		const jan31Year0 = new Date('0000-01-31T12:00:00Z')
		const febYear0 = addPeriod(jan31Year0, 'MONTHLY', 1, { utc: true })
		expect(febYear0.getUTCFullYear()).toBe(0)
		expect(febYear0.getUTCMonth()).toBe(1)
		expect(febYear0.getUTCDate()).toBe(29)

		// Year 100 is not a leap year (28 days), whereas 2000 is (29 days).
		const dec31Year99 = new Date('0099-12-31T12:00:00Z')
		const febYear100 = addPeriod(dec31Year99, 'MONTHLY', 2, { utc: true })
		expect(febYear100.getUTCFullYear()).toBe(100)
		expect(febYear100.getUTCMonth()).toBe(1)
		expect(febYear100.getUTCDate()).toBe(28)

		const period = getPeriod('MONTHLY', new Date('0000-02-10T00:00:00Z'), 0, {
			utc: true
		})
		expect(period.start.toISOString()).toBe('0000-02-01T00:00:00.000Z')
		expect(period.end.toISOString()).toBe('0000-02-29T00:00:00.000Z')

		const year50 = getPeriod('YEARLY', new Date('0050-06-15T00:00:00Z'), 0, {
			utc: true
		})
		expect(year50.start.toISOString()).toBe('0050-01-01T00:00:00.000Z')
		expect(year50.end.toISOString()).toBe('0050-12-31T00:00:00.000Z')
	})

	test('getPeriod avoids start > end across midnight-DST transitions', () => {
		const prevTz = process.env.TZ
		process.env.TZ = 'America/Sao_Paulo'
		try {
			// 2018-11-04 in America/Sao_Paulo skips 00:00 -> 01:00
			const springForward = new Date(2018, 10, 4, 12)
			const today = getPeriod('DAILY', springForward, 0)
			const tomorrow = getPeriod('DAILY', springForward, 1)
			expect(today.start.getTime()).toBeLessThanOrEqual(today.end.getTime())
			expect(tomorrow.start.getTime()).toBeLessThanOrEqual(
				tomorrow.end.getTime()
			)
			expect(tomorrow.start.getHours()).toBe(0)
			expect(tomorrow.end.getHours()).toBe(0)
		} finally {
			if (prevTz === undefined) delete process.env.TZ
			else process.env.TZ = prevTz
		}
	})

	test('invalid PeriodType throws RangeError naming the bad value', () => {
		expect(() => getPeriod('HOURLY' as PeriodType)).toThrow(RangeError)
		expect(() => getPeriod('HOURLY' as PeriodType)).toThrow('HOURLY')
		expect(() => getPreviousReportPeriod('HOURLY' as PeriodType)).toThrow(
			RangeError
		)
		expect(() => getPreviousReportPeriod('HOURLY' as PeriodType)).toThrow(
			'HOURLY'
		)
		expect(() => addPeriod(new Date(), 'HOURLY' as PeriodType, 1)).toThrow(
			RangeError
		)
		expect(() => addPeriod(new Date(), 'HOURLY' as PeriodType, 1)).toThrow(
			'HOURLY'
		)
	})

	test('invalid Date throws RangeError naming the bad date', () => {
		const invalid = new Date(Number.NaN)
		expect(() => addPeriod(invalid, 'DAILY', 1)).toThrow(RangeError)
		expect(() => addPeriod(invalid, 'DAILY', 1)).toThrow('Invalid Date')
		expect(() => getPeriod('DAILY', invalid)).toThrow(RangeError)
		expect(() => getPeriod('DAILY', invalid)).toThrow('Invalid Date')
		expect(() => getPreviousReportPeriod('MONTHLY', invalid)).toThrow(
			RangeError
		)
		expect(() => getPreviousReportPeriod('MONTHLY', invalid)).toThrow(
			'Invalid Date'
		)
	})

	test('non-integer n / offset throws RangeError naming the bad value', () => {
		const valid = new Date('2025-01-15T00:00:00Z')
		for (const bad of [
			1.5,
			-0.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY
		]) {
			expect(() => addPeriod(valid, 'DAILY', bad)).toThrow(RangeError)
			expect(() => addPeriod(valid, 'DAILY', bad)).toThrow(String(bad))
			expect(() => getPeriod('MONTHLY', valid, bad)).toThrow(RangeError)
			expect(() => getPeriod('MONTHLY', valid, bad)).toThrow(String(bad))
		}
	})

	test('compile-time types reject invalid options and period types', () => {
		const assertTypeErrors = () => {
			// @ts-expect-error invalid PeriodType
			getPeriod('HOURLY')
			// @ts-expect-error weekStartsOn must be 0 or 1
			getPeriod('WEEKLY', new Date(), 0, { weekStartsOn: 2 })
			// @ts-expect-error weekStartsOn must be 0 or 1
			getPreviousReportPeriod('WEEKLY', new Date(), { weekStartsOn: 3 })
			formatPeriodLabel(new Date(), new Date(), {
				timeZone: undefined,
				includeDay: undefined
			})
		}
		expect(assertTypeErrors).toBeDefined()
	})
})

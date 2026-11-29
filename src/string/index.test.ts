import { describe, expect, test } from 'bun:test'
import {
	escapeHtml,
	escapeRegExp,
	extractNumber,
	fileExtension,
	foldForSearch,
	generateId,
	initials,
	type JsonArray,
	matchesSearch,
	normalizeWhitespace,
	safeJsonParse,
	sha256Id,
	slugify,
	stableStringify,
	stripEmoji,
	toJsonValue,
	truncate
} from '.'

describe('string utilities', () => {
	test('extractNumber parses numbers from strings', () => {
		expect(extractNumber('Price: 123.45 kr')).toBe(123.45)
		expect(extractNumber('-42 items')).toBe(-42)
		expect(extractNumber('')).toBeUndefined()
		expect(extractNumber('abc')).toBeUndefined()
		expect(extractNumber(null)).toBeUndefined()
	})

	test('extractNumber handles thousands separators and signs', () => {
		expect(extractNumber('1,234.56')).toBe(1234.56)
		expect(extractNumber('1.234,56 kr', { decimalSeparator: ',' })).toBe(
			1234.56
		)
		expect(extractNumber('12,5', { decimalSeparator: ',' })).toBe(12.5)
		expect(extractNumber('1\u202f234,5', { decimalSeparator: ',' })).toBe(
			1234.5
		)
		expect(extractNumber('12,5')).toBe(12)
		expect(extractNumber('1,23456')).toBe(1)
		expect(extractNumber('2024-01-05')).toBe(2024)
		expect(extractNumber('Balance: -1,000')).toBe(-1000)
		// Newlines and tabs are not thousands separators.
		expect(extractNumber('1\n234')).toBe(1)
		expect(extractNumber('1\t234')).toBe(1)
		expect(extractNumber('1\u00a0234.56')).toBe(1234.56)
		expect(extractNumber('12.5', { decimalSeparator: undefined })).toBe(12.5)
	})

	test('generateId creates stable ids for primitive values', () => {
		expect(generateId('b=2&a=1')).toBe(generateId('a=1&b=2'))
		expect(generateId(123)).toBe(generateId(123))
		expect(generateId(undefined)).toBe(generateId(undefined))
	})

	test('generateId normalizes object key order', () => {
		expect(generateId({ b: 2, a: 1 })).toBe(generateId({ a: 1, b: 2 }))
		expect(generateId({ a: 1, b: undefined })).toBe(generateId({ a: 1 }))
	})

	test('generateId keeps existing ids and tolerates malformed escapes', () => {
		expect(generateId('a=1&b=2')).toBe('76194ec6')
		expect(generateId({ page: 1 })).toBe('4382efda')
		expect(generateId('100%')).toBe(generateId('100%'))
	})

	test('sha256Id hashes normalized input', async () => {
		expect(await sha256Id('abc')).toBe('ba7816bf8f01cfea')
		expect(await sha256Id({ b: 1, a: 2 }, 64)).toBe(
			await sha256Id({ a: 2, b: 1 }, 64)
		)
		const full = await sha256Id('abc', 64)
		expect(full).toHaveLength(64)
		expect(await sha256Id('abc', 15)).toBe(full.slice(0, 15))
		expect(await sha256Id('abc', 1)).toBe(full.slice(0, 1))
	})

	test('sha256Id rejects out-of-range or non-integer lengths', async () => {
		await expect(sha256Id('abc', 0)).rejects.toThrow('got 0')
		await expect(sha256Id('abc', -1)).rejects.toThrow('got -1')
		await expect(sha256Id('abc', 65)).rejects.toThrow('got 65')
		await expect(sha256Id('abc', 1.5)).rejects.toThrow('got 1.5')
		await expect(sha256Id('abc', Number.NaN)).rejects.toThrow('got NaN')
	})

	test('generateId and sha256Id accept readonly tuples and objects while keeping JsonArray mutable', async () => {
		const readonlyInput = { a: [1, 'x'] as const, b: true } as const
		expect(generateId(readonlyInput)).toBe(generateId({ a: [1, 'x'], b: true }))
		expect(await sha256Id(readonlyInput)).toBe(
			await sha256Id({ a: [1, 'x'], b: true })
		)
		const mutableArray: JsonArray = []
		mutableArray.push('ok')
		expect(mutableArray).toEqual(['ok'])
	})

	test('generateId and sha256Id sort object keys by code unit, not locale', async () => {
		// Uppercase sorts before lowercase in code-unit order.
		expect(generateId({ a: 1, B: 2 })).toBe(generateId('{"B":2,"a":1}'))
		expect(await sha256Id({ a: 1, B: 2 })).toBe(await sha256Id('{"B":2,"a":1}'))
	})

	test('generateId keeps array order significant', () => {
		expect(generateId([1, 2, 3])).not.toBe(generateId([3, 2, 1]))
	})

	test('slugify normalizes text for URLs', () => {
		expect(slugify('Hello World!')).toBe('hello-world')
		expect(slugify('Crème brûlée & tea')).toBe('creme-brulee-and-tea')
		expect(slugify(' /Already---spaced/ ')).toBe('already-spaced')
		expect(slugify('Hello, København!')).toBe('hello-kobenhavn')
		expect(slugify("Don't: a_b;c·d")).toBe('dont-a-b-c-d')
	})

	test('slugify transliterates every undecomposed letter in both cases', () => {
		expect(slugify('Æble Øl Straße Łódź þorn')).toBe(
			'aeble-ol-strasse-lodz-thorn'
		)
		const pairs: readonly [string, string][] = [
			['æ', 'ae'],
			['Æ', 'AE'],
			['ø', 'o'],
			['Ø', 'O'],
			['œ', 'oe'],
			['Œ', 'OE'],
			['ß', 'ss'],
			['ẞ', 'SS'],
			['đ', 'd'],
			['Đ', 'D'],
			['ł', 'l'],
			['Ł', 'L'],
			['þ', 'th'],
			['Þ', 'TH'],
			['ð', 'd'],
			['Ð', 'D']
		]
		for (const [char, expected] of pairs) {
			expect(slugify(char, { lowercase: false })).toBe(expected)
			expect(foldForSearch(char)).toBe(expected.toLowerCase())
		}
	})

	test('slugify supports separator, lowercase and maxLength', () => {
		expect(slugify('Hello World', { separator: '_', lowercase: false })).toBe(
			'Hello_World'
		)
		expect(slugify('Hello big world', { maxLength: 9 })).toBe('hello-big')
		expect(slugify('Hello big world', { maxLength: 10 })).toBe('hello-big')
		expect(slugify('Hello big world', { maxLength: 10, separator: '__' })).toBe(
			'hello__big'
		)
		expect(slugify('Hello', { maxLength: 3 })).toBe('hel')
		expect(slugify('Hello World', { maxLength: 0 })).toBe('')
		expect(slugify('Hello World', { maxLength: -3 })).toBe('')
		expect(slugify('Hello World', { maxLength: Number.NaN })).toBe('')
		expect(
			slugify('Hello World', { maxLength: Number.NEGATIVE_INFINITY })
		).toBe('')
		expect(
			slugify('Hello World', { maxLength: Number.POSITIVE_INFINITY })
		).toBe('hello-world')
		expect(
			slugify('Hello World', {
				separator: undefined,
				lowercase: undefined,
				maxLength: undefined
			})
		).toBe('hello-world')
	})
})

describe('stableStringify', () => {
	test('ignores key order and encodes Map, Set and bigint', () => {
		expect(stableStringify({ b: 1, a: { d: 1, c: 2 } })).toBe(
			stableStringify({ a: { c: 2, d: 1 }, b: 1 })
		)
		expect(stableStringify(new Map([['a', 1]]))).not.toBe(
			stableStringify(new Map([['b', 1]]))
		)
		expect(stableStringify(new Set([1]))).not.toBe(stableStringify(new Set()))
		expect(stableStringify(10n)).toBe('"10n"')
		expect(stableStringify(undefined)).toBe('undefined')
	})

	test('differs from JSON.stringify only for Map, Set, bigint and top-level undefined', () => {
		expect(stableStringify(new Map([['a', 1]]))).toBe('{"$map":[["a",1]]}')
		expect(JSON.stringify(new Map([['a', 1]]))).toBe('{}')
		expect(stableStringify(new Set([2, 1]))).toBe('{"$set":[2,1]}')
		expect(stableStringify({ id: 1n })).toBe('{"id":"1n"}')
		expect(() => JSON.stringify({ id: 1n })).toThrow()
		expect(stableStringify(undefined)).toBe('undefined')
		expect(JSON.stringify(undefined)).toBeUndefined()

		const date = new Date(0)
		expect(stableStringify({ date, gone: undefined, nan: Number.NaN })).toBe(
			JSON.stringify({ date, nan: null })
		)
		expect(stableStringify([undefined])).toBe('[null]')
	})

	test('fast-paths primitives and handles single-key and __proto__ objects', () => {
		expect(stableStringify(null)).toBe('null')
		expect(stableStringify(true)).toBe('true')
		expect(stableStringify(false)).toBe('false')
		expect(stableStringify(42)).toBe('42')
		expect(stableStringify(-0)).toBe('0')
		expect(stableStringify(Number.NaN)).toBe('null')
		expect(stableStringify(Number.POSITIVE_INFINITY)).toBe('null')
		expect(stableStringify('a"b')).toBe('"a\\"b"')
		expect(stableStringify(Symbol('x'))).toBe('undefined')
		expect(stableStringify(() => {})).toBe('undefined')
		expect(stableStringify({})).toBe('{}')
		expect(stableStringify({ a: { z: 1, a: 2 } })).toBe('{"a":{"a":2,"z":1}}')

		const withProto = JSON.parse('{"b":2,"__proto__":1,"a":0}') as unknown
		expect(stableStringify(withProto)).toBe('{"__proto__":1,"a":0,"b":2}')
	})
})

describe('truncate', () => {
	test('returns text unchanged when it fits', () => {
		expect(truncate('hello', 5)).toBe('hello')
		expect(truncate('', 0)).toBe('')
		expect(truncate('hello', Number.POSITIVE_INFINITY)).toBe('hello')
	})

	test('keeps the result within maxLength, ellipsis included', () => {
		expect(truncate('hello world', 8)).toBe('hello w…')
		expect(truncate('hello world', 6)).toBe('hello…')
		expect(truncate('hello world', 7, { ellipsis: '...' })).toBe('hell...')
		expect(truncate('hello world', 5, { ellipsis: '' })).toBe('hello')
		expect(
			truncate('hello world', 6, {
				ellipsis: undefined,
				wordBoundary: undefined
			})
		).toBe('hello…')
	})

	test('trims whitespace before the ellipsis', () => {
		expect(truncate('hello   world', 8)).toBe('hello…')
	})

	test('never splits emoji or combining characters', () => {
		expect(truncate('👨‍👩‍👧👍🏽abc', 3)).toBe('👨‍👩‍👧👍🏽…')
		expect(truncate('e\u0301e\u0301e\u0301', 2)).toBe('e\u0301…')
		expect(truncate('😀😀😀', 2)).toBe('😀…')
		// Fits by grapheme count even though UTF-16 length exceeds maxLength.
		expect(truncate('👨‍👩‍👧👍🏽', 2)).toBe('👨‍👩‍👧👍🏽')
	})

	test('wordBoundary cuts at the last space and handles leading whitespace', () => {
		expect(truncate('hello world again', 14, { wordBoundary: true })).toBe(
			'hello world…'
		)
		// The cut already falls on a space.
		expect(truncate('hello world again', 12, { wordBoundary: true })).toBe(
			'hello world…'
		)
		// One long word falls back to a hard cut.
		expect(truncate('supercalifragilistic', 6, { wordBoundary: true })).toBe(
			'super…'
		)
		// Leading whitespace alone before a long word falls back to a hard cut.
		expect(truncate('   supercalifragilistic', 8, { wordBoundary: true })).toBe(
			'   supe…'
		)
		expect(truncate('  hello world again', 16, { wordBoundary: true })).toBe(
			'  hello world…'
		)
	})

	test('countEllipsis: false keeps maxLength characters and appends the ellipsis', () => {
		const options = { countEllipsis: false }
		expect(truncate('hello world', 5, options)).toBe('hello…')
		expect(truncate('hello world', 6, options)).toBe('hello…')
		expect(truncate('hello', 5, options)).toBe('hello')
		expect(truncate('hello world', 2, { ...options, ellipsis: '...' })).toBe(
			'he...'
		)
		expect(truncate('😀😀😀', 2, options)).toBe('😀😀…')
		expect(
			truncate('hello world again', 13, { ...options, wordBoundary: true })
		).toBe('hello world…')
		expect(truncate('hello', 0, options)).toBe('')
	})

	test('maxLength smaller than the ellipsis or non-positive/non-finite', () => {
		expect(truncate('hello', 2, { ellipsis: '...' })).toBe('..')
		expect(truncate('hello', 0)).toBe('')
		expect(truncate('hello', -1, { ellipsis: '...' })).toBe('')
		expect(truncate('hello', Number.NaN)).toBe('')
		expect(truncate('hello', Number.NEGATIVE_INFINITY)).toBe('')
		expect(truncate('a'.repeat(50_000), 5)).toBe('aaaa…')
	})
})

describe('normalizeWhitespace', () => {
	test('collapses runs, including NBSP and narrow NBSP, and trims', () => {
		expect(normalizeWhitespace('  a \n\t b\u00a0\u00a0c\u202fd  ')).toBe(
			'a b c d'
		)
		expect(normalizeWhitespace('   ')).toBe('')
	})
})

describe('escapeRegExp', () => {
	test('matches the input literally', () => {
		const special = 'a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o/p-q'
		expect(new RegExp(`^${escapeRegExp(special)}$`).test(special)).toBe(true)
		expect(new RegExp(`^${escapeRegExp(special)}$`, 'u').test(special)).toBe(
			true
		)
		expect(new RegExp(`[${escapeRegExp('a-z')}]`, 'v').test('b')).toBe(false)
		expect(escapeRegExp('1.5')).toBe('1\\.5')
		expect(escapeRegExp('plain')).toBe('plain')
	})
})

describe('matchesSearch', () => {
	test('folds case, accents and Nordic letters', () => {
		expect(foldForSearch('Ærø Café Straße')).toBe('aero cafe strasse')
		expect(matchesSearch('cafe', 'Café Noir')).toBe(true)
		expect(matchesSearch('AERO', 'ærø')).toBe(true)
		expect(matchesSearch('Søren', 'soren kierkegaard')).toBe(true)
	})

	test('every term must match somewhere across fields', () => {
		expect(matchesSearch('ada london', 'Ada Lovelace', null, 'London')).toBe(
			true
		)
		expect(matchesSearch('ada paris', 'Ada Lovelace', 'London')).toBe(false)
		// Terms do not match across the gap between fields.
		expect(matchesSearch('lovelacelondon', 'Ada Lovelace', 'London')).toBe(
			false
		)
	})

	test('an empty query matches everything', () => {
		expect(matchesSearch('', 'x')).toBe(true)
		expect(matchesSearch('   ')).toBe(true)
		expect(matchesSearch('x')).toBe(false)
	})
})

describe('initials', () => {
	test('a full name gives the outer pair', () => {
		expect(initials('Hans Kristoffer Hansen')).toBe('HH')
		expect(initials('Ada Lovelace')).toBe('AL')
		expect(initials('  Ada   Lovelace  ')).toBe('AL')
	})

	test('one word gives its first two characters', () => {
		expect(initials('Ada')).toBe('AD')
		expect(initials('A')).toBe('A')
	})

	test('an email is read as its local part without the +tag', () => {
		expect(initials('jane.doe@example.com')).toBe('JD')
		expect(initials('jane_doe@example.com')).toBe('JD')
		expect(initials('ada.lovelace+tag@x.com')).toBe('AL')
		expect(initials('jane+work@example.com')).toBe('JA')
		expect(initials('hk@anyhow.dk')).toBe('HK')
	})

	test('values without letters yield nothing', () => {
		expect(initials('+45 20 30 40 50')).toBe('')
		expect(initials('+4520304050')).toBe('')
		expect(initials('20304050')).toBe('')
		expect(initials('')).toBe('')
		expect(initials('   ')).toBe('')
		expect(initials(null)).toBe('')
		expect(initials(undefined)).toBe('')
		expect(initials('- · —')).toBe('')
	})

	test('non-Latin scripts work without transliteration', () => {
		expect(initials('Иван Петров')).toBe('ИП')
		expect(initials('Γιώργος')).toBe('ΓΙ')
		expect(initials('田中太郎')).toBe('田中')
		expect(initials('محمد علي')).toBe('مع')
	})

	test('decoration is skipped, digits inside a name are kept', () => {
		expect(initials('(Ada) Lovelace')).toBe('AL')
		expect(initials('R2D2')).toBe('R2')
	})

	test('astral and combining characters survive intact', () => {
		expect(initials('𝒜da')).toBe('𝒜D')
		expect(initials('e\u0301mile zola')).toBe('E\u0301Z')
		expect(initials('👋 Ada')).toBe('AD')
	})

	test('max controls how many letters are taken', () => {
		expect(initials('Hans Kristoffer Hansen', { max: 3 })).toBe('HKH')
		expect(initials('A B C D', { max: 3 })).toBe('ABD')
		expect(initials('Ada Lovelace', { max: 3 })).toBe('AL')
		expect(initials('Ada Lovelace', { max: 1 })).toBe('A')
		expect(initials('Ada', { max: 1 })).toBe('A')
		expect(initials('Ada', { max: 0 })).toBe('')
		expect(initials('Ada', { max: -1 })).toBe('')
		expect(initials('Ada Lovelace', { max: -2 })).toBe('')
		expect(initials('Ada', { max: Number.NaN })).toBe('')
		expect(initials('Ada', { max: Number.NEGATIVE_INFINITY })).toBe('')
		expect(initials('Ada', { max: Number.POSITIVE_INFINITY })).toBe('ADA')
		expect(initials('Ada Lovelace', { max: Number.POSITIVE_INFINITY })).toBe(
			'AL'
		)
		expect(initials('Ada Lovelace', { max: undefined })).toBe('AL')
	})
})

describe('safeJsonParse', () => {
	test('returns data on success and a SyntaxError on failure', () => {
		expect(safeJsonParse<{ a: number }>('{"a":1}')).toEqual({
			ok: true,
			data: { a: 1 },
			error: null
		})
		expect(safeJsonParse('null')).toEqual({ ok: true, data: null, error: null })
		const failed = safeJsonParse('{oops')
		expect(failed.ok).toBe(false)
		expect(failed.error).toBeInstanceOf(SyntaxError)
		expect(safeJsonParse('').ok).toBe(false)
	})
})

describe('escapeHtml', () => {
	test('escapes markup and both quote styles', () => {
		expect(escapeHtml(`<a href="x" title='y'>Tom & Jerry</a>`)).toBe(
			'&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;Tom &amp; Jerry&lt;/a&gt;'
		)
	})

	test('renders null and undefined as empty and stringifies other values', () => {
		expect(escapeHtml(null)).toBe('')
		expect(escapeHtml(undefined)).toBe('')
		expect(escapeHtml(0)).toBe('0')
		expect(escapeHtml(false)).toBe('false')
		expect(escapeHtml(12n)).toBe('12')
		expect(escapeHtml({ toString: () => '<b>' })).toBe('&lt;b&gt;')
	})
})

describe('stripEmoji', () => {
	test('drops a lone emoji and tidies the spacing it leaves', () => {
		expect(stripEmoji('Hi there 👋, welcome')).toBe('Hi there, welcome')
		expect(stripEmoji('Hej! 👋 Du snakker med Emma.')).toBe(
			'Hej! Du snakker med Emma.'
		)
		expect(stripEmoji('Thanks 😊')).toBe('Thanks')
	})

	test('drops multi-codepoint emoji sequences whole', () => {
		// ZWJ family, skin-tone modifier, and a flag (regional indicators).
		expect(stripEmoji('Welcome 👨‍👩‍👧 home')).toBe('Welcome home')
		expect(stripEmoji('Nice work 👍🏽 today')).toBe('Nice work today')
		expect(stripEmoji('Team 🇩🇰 here')).toBe('Team here')
	})

	test('drops subdivision flags and keycaps without leftovers', () => {
		const scotland =
			'\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
		expect(stripEmoji(`Go ${scotland} team`)).toBe('Go team')
		expect(stripEmoji('Press 1\u{FE0F}\u{20E3} now')).toBe('Press now')
		expect(stripEmoji('Press #\u{20E3} now')).toBe('Press now')
		expect(stripEmoji('Pride \u{1F3F3}\u{FE0F}\u{200D}\u{1F308} parade')).toBe(
			'Pride parade'
		)
	})

	test('keeps zero-width joiners that shape Arabic and Indic text', () => {
		const malayalam = 'അവന\u{0D4D}\u{200D}'
		const devanagari = 'क\u{094D}\u{200D}ष'
		const arabic = '\u{0647}\u{200D}'
		for (const text of [malayalam, devanagari, arabic]) {
			expect(stripEmoji(text)).toBe(text)
			expect(stripEmoji(`${text} 👋`)).toBe(text)
		}
	})

	test('keeps digits, # and * that carry the Emoji property but are plain text', () => {
		const text = 'Order #42 total 1,234 - dial *9 or (415) 555-1212.'
		expect(stripEmoji(text)).toBe(text)
	})
})

describe('fileExtension', () => {
	test('reads the last extension, lowercased', () => {
		expect(fileExtension('Photo.JPG')).toBe('jpg')
		expect(fileExtension('archive.tar.gz')).toBe('gz')
		expect(fileExtension('uploads/v1.2/report.pdf')).toBe('pdf')
		expect(fileExtension('C:\\docs\\notes.TXT')).toBe('txt')
	})

	test('is undefined without an extension', () => {
		expect(fileExtension('README')).toBeUndefined()
		expect(fileExtension('.env')).toBeUndefined()
		expect(fileExtension('trailing.')).toBeUndefined()
		expect(fileExtension('v1.2/README')).toBeUndefined()
	})
})

describe('toJsonValue', () => {
	test('drops undefined properties instead of keeping them', () => {
		expect(
			toJsonValue({ name: 'search', ok: true, error: undefined, items: [] })
		).toEqual({ name: 'search', ok: true, items: [] })
		expect(Object.keys(toJsonValue({ a: undefined }) as object)).toEqual([])
	})

	test('serializes dates and non-finite numbers like JSON', () => {
		expect(toJsonValue({ at: new Date(0), n: Number.NaN })).toEqual({
			at: '1970-01-01T00:00:00.000Z',
			n: null
		})
	})

	test('maps top-level undefined to null and fast-paths primitives', () => {
		expect(toJsonValue(undefined)).toBeNull()
		expect(toJsonValue(null)).toBeNull()
		expect(toJsonValue('hello')).toBe('hello')
		expect(toJsonValue(true)).toBe(true)
		expect(toJsonValue(false)).toBe(false)
		expect(toJsonValue(42)).toBe(42)
		expect(Object.is(toJsonValue(-0), 0)).toBe(true)
		expect(toJsonValue(Number.NaN)).toBeNull()
		expect(toJsonValue(Number.POSITIVE_INFINITY)).toBeNull()
		expect(toJsonValue(Number.NEGATIVE_INFINITY)).toBeNull()
		expect(toJsonValue(() => {})).toBeNull()
		expect(() => toJsonValue(10n)).toThrow(TypeError)
	})
})

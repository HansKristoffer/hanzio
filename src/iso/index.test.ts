import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
	type CountryCode,
	type CurrencyCode,
	countryCodes,
	countryFlag,
	countryNames,
	currencyCodes,
	currencyNames,
	isCountryCode,
	isCurrencyCode,
	isLanguageCode,
	type LanguageCode,
	languageCodes,
	languageFromE164PhoneNumber,
	languageNames,
	matchLanguageCode
} from '.'

describe('countries', () => {
	test('lists every ISO 3166-1 alpha-2 code once, sorted', () => {
		expect(countryCodes).toHaveLength(249)
		expect(countryCodes).toEqual([...countryCodes].sort())
		expect(isCountryCode('DK')).toBe(true)
		expect(isCountryCode('dk')).toBe(false)
		expect(isCountryCode('toString')).toBe(false)
		expectTypeOf<'DK'>().toExtend<CountryCode>()
	})

	test('countryFlag builds the regional-indicator pair', () => {
		expect(countryFlag('DK')).toBe('🇩🇰')
		expect(countryFlag('US')).toBe('🇺🇸')
	})

	test('names use the current short English form', () => {
		expect(countryNames.AX).toBe('Åland Islands')
		expect(countryNames.BL).toBe('Saint Barthélemy')
		expect(countryNames.CD).toBe('Congo (Kinshasa)')
		expect(countryNames.CG).toBe('Congo (Brazzaville)')
		expect(countryNames.HM).toBe('Heard and McDonald Islands')
		expect(countryNames.MK).toBe('North Macedonia')
		expect(countryNames.RE).toBe('Réunion')
		expect(countryNames.ST).toBe('São Tomé and Príncipe')
		expect(countryNames.SZ).toBe('Eswatini')
		expect(currencyNames.XCG).toBe('Caribbean Guilder')
	})
})

describe('currencies and languages', () => {
	test('every currency is known to Intl', () => {
		const supported = new Set(Intl.supportedValuesOf('currency'))
		expect(currencyCodes.filter((code) => !supported.has(code))).toEqual([])
		expect(currencyNames.DKK).toBe('Danish Krone')
		expect(isCurrencyCode('EUR')).toBe(true)
		expect(isCurrencyCode('HRK')).toBe(false)
	})

	test('languages are the 183 ISO 639-1 codes', () => {
		expect(languageCodes).toHaveLength(183)
		expect(languageNames.nb).toBe('Norwegian Bokmål')
		expect(isLanguageCode('da')).toBe(true)
	})

	test('matchLanguageCode reads the language out of a tag', () => {
		expect(matchLanguageCode('en')).toBe('en')
		expect(matchLanguageCode('en-GB')).toBe('en')
		expect(matchLanguageCode(' da_DK ')).toBe('da')
		expect(matchLanguageCode('DE-at')).toBe('de')
		expect(matchLanguageCode('nn-NO')).toBe('nn')
		expect(matchLanguageCode('')).toBeNull()
		expect(matchLanguageCode('{{lang}}')).toBeNull()
		expect(matchLanguageCode(null)).toBeNull()
	})
})

describe('languageFromE164PhoneNumber', () => {
	test('maps Nordic and major EU calling codes', () => {
		expect(languageFromE164PhoneNumber('+4512345678')).toBe('da')
		expect(languageFromE164PhoneNumber('+46701234567')).toBe('sv')
		expect(languageFromE164PhoneNumber('+4790123456')).toBe('nb')
		expect(languageFromE164PhoneNumber('+4915123456789')).toBe('de')
		expect(languageFromE164PhoneNumber('+33123456789')).toBe('fr')
		expect(languageFromE164PhoneNumber('+34600123456')).toBe('es')
		expect(languageFromE164PhoneNumber('+31201234567')).toBe('nl')
		expect(languageFromE164PhoneNumber('+390612345678')).toBe('it')
		expect(languageFromE164PhoneNumber('+447911123456')).toBe('en')
		expect(languageFromE164PhoneNumber('+12133734253')).toBe('en')
	})

	test('prefers the longest matching calling code', () => {
		expect(languageFromE164PhoneNumber('+351912345678')).toBe('pt')
		expect(languageFromE164PhoneNumber('+353871234567')).toBe('en')
	})

	test('returns null for missing, short, or unmapped numbers', () => {
		expect(languageFromE164PhoneNumber(null)).toBeNull()
		expect(languageFromE164PhoneNumber('')).toBeNull()
		expect(languageFromE164PhoneNumber('+1')).toBeNull()
		expect(languageFromE164PhoneNumber('+45')).toBeNull()
		expect(languageFromE164PhoneNumber('+351')).toBeNull()
		expect(languageFromE164PhoneNumber('+358401234567')).toBeNull()
		expect(languageFromE164PhoneNumber('4512345678')).toBe('da')
	})

	test('returns null unless the number has 7 to 15 digits', () => {
		expect(languageFromE164PhoneNumber('+451234')).toBeNull()
		expect(languageFromE164PhoneNumber('+4512345')).toBe('da')
		expect(languageFromE164PhoneNumber('+451234567890123')).toBe('da')
		expect(languageFromE164PhoneNumber('+4512345678901234')).toBeNull()
		expect(languageFromE164PhoneNumber('+45 12 34')).toBeNull()
		expect(languageFromE164PhoneNumber('+45 12 34 56')).toBe('da')
		expect(languageFromE164PhoneNumber('call me')).toBeNull()
	})
})

describe('types', () => {
	test('narrows guards and preserves literal unions', () => {
		expectTypeOf<'EUR'>().toExtend<CurrencyCode>()
		expectTypeOf<'da'>().toExtend<LanguageCode>()
		expectTypeOf(countryCodes).toEqualTypeOf<readonly CountryCode[]>()
		expectTypeOf(currencyCodes).toEqualTypeOf<readonly CurrencyCode[]>()
		expectTypeOf(languageCodes).toEqualTypeOf<readonly LanguageCode[]>()
		expectTypeOf(
			matchLanguageCode('en-GB')
		).toEqualTypeOf<LanguageCode | null>()
		expectTypeOf(
			languageFromE164PhoneNumber('+4512345678')
		).toEqualTypeOf<LanguageCode | null>()

		const unknownValue: unknown = 'DK'
		if (isCountryCode(unknownValue)) {
			expectTypeOf(unknownValue).toEqualTypeOf<CountryCode>()
		}
		if (isCurrencyCode(unknownValue)) {
			expectTypeOf(unknownValue).toEqualTypeOf<CurrencyCode>()
		}
		if (isLanguageCode(unknownValue)) {
			expectTypeOf(unknownValue).toEqualTypeOf<LanguageCode>()
		}

		const _typeCheck = () => {
			// @ts-expect-error lowercase code is not a valid CountryCode
			countryFlag('dk')
			// @ts-expect-error unknown country code
			countryFlag('ZZ')
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

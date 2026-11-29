import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
	createLocaleSelector,
	createTranslator,
	defineLocales,
	extractPlaceholders,
	flattenMessages,
	interpolate,
	type LocaleOf,
	type MessageAt,
	type MessageKeys,
	type Messages,
	type PlaceholderNames,
	type PlaceholderParams,
	typedTranslate
} from '.'

describe('PlaceholderNames', () => {
	test('extracts names from literal templates', () => {
		expectTypeOf<
			PlaceholderNames<'Hi {name}, you have {count} {count}'>
		>().toEqualTypeOf<'name' | 'count'>()
		expectTypeOf<PlaceholderNames<'Hello'>>().toEqualTypeOf<never>()
		expectTypeOf<PlaceholderNames<string>>().toEqualTypeOf<string>()
		// Same rules as the runtime pattern: word characters only
		expectTypeOf<
			PlaceholderNames<'{ x } {} {a b} {n, plural} {{wrapped}} {a {b}'>
		>().toEqualTypeOf<'wrapped' | 'b'>()
		expectTypeOf<PlaceholderParams<'{a}'>>().toEqualTypeOf<{
			a: string | number
		}>()
	})
})

describe('extractPlaceholders', () => {
	test('returns unique names in order, matching the type', () => {
		const names = extractPlaceholders('{name} has {count} items, {name}')
		expect(names).toEqual(['name', 'count'])
		expectTypeOf(names).toEqualTypeOf<('name' | 'count')[]>()
		expect(
			extractPlaceholders('{ x } {} {a b} {n, plural} {{wrapped}} {a {b}')
		).toEqual(['wrapped', 'b'])
		expect(extractPlaceholders('Plain text without braces')).toEqual([])
	})
})

describe('interpolate', () => {
	test('replaces strings and numbers', () => {
		expect(
			interpolate('{name} has {count} items', { name: 'Ada', count: 2 })
		).toBe('Ada has 2 items')
		expect(interpolate('{a}{a}', { a: 0 })).toBe('00')
		expect(interpolate('Hello')).toBe('Hello')
	})

	test('leaves missing and inherited params untouched', () => {
		const dynamic: string = 'Hello {name} {toString}'
		expect(interpolate(dynamic)).toBe(dynamic)
		expect(interpolate(dynamic, {})).toBe(dynamic)
		const params = { name: 'Ada' } as unknown as { name: string }
		expect(interpolate('{name} {missing}' as string, params)).toBe(
			'Ada {missing}'
		)
	})

	test('types params from the template', () => {
		function typeAssertions() {
			// @ts-expect-error params are required
			interpolate('Hi {name}')
			// @ts-expect-error misspelled param
			interpolate('Hi {name}', { nam: 'Ada' })
			// @ts-expect-error extra param
			interpolate('Hi {name}', { name: 'Ada', extra: 1 })
			// @ts-expect-error no placeholders, no params
			interpolate('Hi', { name: 'Ada' })
			// @ts-expect-error values are strings or numbers
			interpolate('Hi {name}', { name: true })
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})
})

const messages = {
	common: { save: 'Save' },
	greeting: 'Hi {name}',
	items: { count: '{name} has {count} items' }
} as const

describe('flattenMessages', () => {
	test('flattens to dot keys', () => {
		const flat = flattenMessages(messages)
		expect(flat).toEqual({
			'common.save': 'Save',
			greeting: 'Hi {name}',
			'items.count': '{name} has {count} items'
		})
		expectTypeOf<MessageKeys<typeof messages>>().toEqualTypeOf<
			'common.save' | 'greeting' | 'items.count'
		>()
	})
})

describe('createTranslator', () => {
	const t = createTranslator(messages)

	test('translates with params', () => {
		expect(t('common.save')).toBe('Save')
		expect(t('greeting', { name: 'Ada' })).toBe('Hi Ada')
		expect(t('items.count', { name: 'Ada', count: 2 })).toBe('Ada has 2 items')
		expect(t('nope' as 'greeting', { name: 'Ada' })).toBe('nope')
	})

	test('enforces keys and params', () => {
		function typeAssertions() {
			// @ts-expect-error unknown key
			t('common.missing')
			// @ts-expect-error intermediate keys are not messages
			t('common')
			// @ts-expect-error params are required
			t('greeting')
			// @ts-expect-error misspelled param
			t('greeting', { person: 'Ada' })
			// @ts-expect-error parameter-free keys reject params
			t('common.save', { name: 'Ada' })
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})

	test('non-literal messages make params optional', () => {
		const loose: Record<string, string> = { hi: 'Hi {name}' }
		const tLoose = createTranslator(loose)
		expect(tLoose('hi')).toBe('Hi {name}')
		expect(tLoose('hi', { name: 'Ada' })).toBe('Hi Ada')

		const nested: Messages = { a: { b: 'Hi {name}' } }
		const tNested = createTranslator(nested)
		expect(tNested('a.b')).toBe('Hi {name}')
		expect(tNested('a.b', { name: 'Ada' })).toBe('Hi Ada')
		expectTypeOf<MessageKeys<Messages>>().toEqualTypeOf<string>()
	})

	test('handles Object.prototype keys and missing keys with braces safely', () => {
		expect(t('toString' as never)).toBe('toString')
		expect(t('constructor' as never)).toBe('constructor')
		expect(t('hasOwnProperty' as never)).toBe('hasOwnProperty')
		expect(t('missing.{foo}' as 'greeting', { foo: 'bar' } as never)).toBe(
			'missing.{foo}'
		)
	})

	test('supports numeric literal keys and mixed union values', () => {
		const coded = {
			errors: { 404: 'Missing {id}', 500: 'Server error' },
			1: { 2: 'Nested {x}' }
		} as const
		const tCoded = createTranslator(coded)
		expect(tCoded('errors.404', { id: 42 })).toBe('Missing 42')
		expect(tCoded('errors.500')).toBe('Server error')
		expect(tCoded('1.2', { x: 'ok' })).toBe('Nested ok')

		expectTypeOf<MessageKeys<typeof coded>>().toEqualTypeOf<
			'errors.404' | 'errors.500' | '1.2'
		>()
		expectTypeOf<
			MessageAt<typeof coded, 'errors.404'>
		>().toEqualTypeOf<'Missing {id}'>()
		expectTypeOf<MessageAt<typeof coded, '1.2'>>().toEqualTypeOf<'Nested {x}'>()

		type Mixed = { a: string | { b: 'Hi {name}' } }
		expectTypeOf<MessageKeys<Mixed>>().toEqualTypeOf<'a' | 'a.b'>()
		expectTypeOf<MessageAt<Mixed, 'a.b'>>().toEqualTypeOf<'Hi {name}'>()

		function typeAssertions() {
			// @ts-expect-error params required for numeric leaf key
			tCoded('errors.404')
			// @ts-expect-error parameter-free numeric leaf key rejects params
			tCoded('errors.500', { id: 1 })
			// @ts-expect-error nested numeric key requires x
			tCoded('1.2')
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})
})

describe('TypedTranslate', () => {
	type Params = {
		'common.save': never
		'greeting.named': 'name'
		'items.count': 'count' | 'name'
	}

	test('enforces keys and named parameters', () => {
		const t = typedTranslate<Params>(
			(key: string, params?: Record<string, unknown>) =>
				`${key}${params ? JSON.stringify(params) : ''}`
		)
		expect(t('greeting.named', { name: 'Ada' })).toBe(
			'greeting.named{"name":"Ada"}'
		)

		function typeAssertions() {
			t('common.save')
			t('items.count', { count: 2, name: 'items' })
			// @ts-expect-error invalid key
			t('common.missing')
			// @ts-expect-error parameters are required
			t('greeting.named')
			// @ts-expect-error misspelled parameter
			t('greeting.named', { person: 'Ada' })
			// @ts-expect-error parameter-free keys reject values
			t('common.save', { name: 'Ada' })
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})
})

describe('defineLocales', () => {
	const locales = defineLocales({
		locales: {
			en: { tag: 'en-US', name: 'English' },
			da: { tag: 'da-DK', name: 'Dansk' },
			nb: { tag: 'nb-NO', name: 'Norsk bokmål' }
		},
		defaultLocale: 'en',
		aliases: { no: 'nb', nn: 'nb' }
	})

	test('infers the locale union', () => {
		expectTypeOf<LocaleOf<typeof locales>>().toEqualTypeOf<'en' | 'da' | 'nb'>()
		expect(locales.locales).toEqual(['en', 'da', 'nb'])
		expect(locales.tag('da')).toBe('da-DK')
		expect(locales.name('nb')).toBe('Norsk bokmål')
	})

	test('matches normalized BCP-47-ish tags', () => {
		expect(locales.match('da-DK')).toBe('da')
		expect(locales.match('EN_us')).toBe('en')
		expect(locales.match(' da ')).toBe('da')
		expect(locales.match('nb-NO')).toBe('nb')
		expect(locales.match('no-NO')).toBe('nb')
		expect(locales.match('de')).toBeNull()
		expect(locales.match(null)).toBeNull()
		for (const locale of locales.locales) {
			expect(locales.match(locales.tag(locale))).toBe(locale)
		}
	})

	test('falls back through subtags and regional locales, first declared wins', () => {
		const regional = defineLocales({
			locales: {
				'en-US': { tag: 'en-US', name: 'English' },
				'pt-BR': { tag: 'pt-BR', name: 'Português' },
				'pt-PT': { tag: 'pt-PT', name: 'Português (Portugal)' },
				zh: { tag: 'zh-CN', name: '中文' },
				'zh-Hant': { tag: 'zh-Hant-TW', name: '繁體中文' }
			},
			defaultLocale: 'en-US'
		})
		expect(regional.match('en-GB')).toBe('en-US')
		expect(regional.match('en')).toBe('en-US')
		expect(regional.match('pt')).toBe('pt-BR')
		expect(regional.match('pt-PT')).toBe('pt-PT')
		expect(regional.match('pt-AO')).toBe('pt-BR')
		expect(regional.match('zh-Hant-HK')).toBe('zh-Hant')
		expect(regional.match('zh-hant-tw')).toBe('zh-Hant')
		expect(regional.match('zh-Hans-SG')).toBe('zh')
		expect(regional.match('fr-FR')).toBeNull()
	})

	test('an alias beats a regional locale found by its language', () => {
		const regional = defineLocales({
			locales: {
				'pt-BR': { tag: 'pt-BR', name: 'Português' },
				'pt-PT': { tag: 'pt-PT', name: 'Português (Portugal)' }
			},
			defaultLocale: 'pt-BR',
			aliases: { pt: 'pt-PT', 'pt-BR-x-test': 'pt-PT' }
		})
		expect(regional.match('pt')).toBe('pt-PT')
		expect(regional.match('pt-AO')).toBe('pt-PT')
		expect(regional.match('pt-BR')).toBe('pt-BR')
		expect(regional.match('pt-BR-x-test')).toBe('pt-PT')
	})

	test('resolve takes the first matching candidate, else the default', () => {
		expect(locales.resolve(null, 'fr-FR', 'da-DK', 'nb')).toBe('da')
		expect(locales.resolve(undefined, 'fr')).toBe('en')
		expect(locales.resolve()).toBe('en')
	})

	test('rejects a default or alias outside the locales', () => {
		expect(() =>
			defineLocales({
				locales: { en: { tag: 'en', name: 'English' } },
				// @ts-expect-error not a declared locale
				defaultLocale: 'da'
			})
		).toThrow('"da"')
		expect(() =>
			defineLocales({
				locales: { en: { tag: 'en', name: 'English' } },
				defaultLocale: 'en',
				// @ts-expect-error not a declared locale
				aliases: { no: 'nb' }
			})
		).toThrow('"nb"')
	})
	test('rejects unknown locales passed to tag() and name()', () => {
		expect(() => locales.tag('fr' as never)).toThrow(RangeError)
		expect(() => locales.tag('fr' as never)).toThrow('"fr"')
		expect(() => locales.name('fr' as never)).toThrow(RangeError)
		expect(() => locales.name('fr' as never)).toThrow('"fr"')
		expect(() => locales.tag('toString' as never)).toThrow(RangeError)
		expect(() => locales.name('constructor' as never)).toThrow(RangeError)
	})
})

describe('createLocaleSelector', () => {
	test('switches at once and rolls back when persisting fails', async () => {
		let current = 'en' as 'en' | 'da'
		const errors: unknown[] = []
		let fail = false
		const select = createLocaleSelector<'en' | 'da'>({
			getLocale: () => current,
			setLocale: (locale) => {
				current = locale
			},
			persist: async () => {
				if (fail) throw new Error('offline')
			},
			onError: (error) => errors.push(error)
		})

		await select('da')
		expect(current).toBe('da')
		fail = true
		await select('en')
		expect(current).toBe('da')
		expect(errors).toHaveLength(1)
	})

	test('ignores a slow earlier persist rejection after a newer selection succeeds', async () => {
		let current = 'en' as 'en' | 'da' | 'nb'
		const errors: unknown[] = []
		const pending = new Map<
			string,
			{ resolve: () => void; reject: (err: Error) => void }
		>()
		const select = createLocaleSelector<'en' | 'da' | 'nb'>({
			getLocale: () => current,
			setLocale: (locale) => {
				current = locale
			},
			persist: (locale) =>
				new Promise<void>((resolve, reject) => {
					pending.set(locale, { resolve, reject })
				}),
			onError: (error) => errors.push(error)
		})

		const first = select('da')
		await Promise.resolve()
		expect(current).toBe('da')
		const second = select('nb')
		await Promise.resolve()
		expect(current).toBe('nb')

		pending.get('nb')!.resolve()
		await second
		expect(current).toBe('nb')

		pending.get('da')!.reject(new Error('stale failure'))
		await first
		expect(current).toBe('nb')
		expect(errors).toEqual([])
	})

	test('rolls back to the last confirmed locale when concurrent requests fail', async () => {
		let current = 'en' as 'en' | 'da' | 'nb'
		const errors: unknown[] = []
		const pending = new Map<
			string,
			{ resolve: () => void; reject: (err: Error) => void }
		>()
		const select = createLocaleSelector<'en' | 'da' | 'nb'>({
			getLocale: () => current,
			setLocale: (locale) => {
				current = locale
			},
			persist: (locale) =>
				new Promise<void>((resolve, reject) => {
					pending.set(locale, { resolve, reject })
				}),
			onError: (error) => errors.push(error)
		})

		// First selection is still in flight; second fails → roll back to 'en' (not unconfirmed 'da').
		const first = select('da')
		await Promise.resolve()
		const second = select('nb')
		await Promise.resolve()
		pending.get('nb')!.reject(new Error('offline'))
		await second
		expect(current).toBe('en')
		expect(errors).toHaveLength(1)

		// First resolves late; does not clobber rollback state.
		pending.get('da')!.resolve()
		await first
		expect(current).toBe('en')

		// First confirms 'da' before second ('nb') fails → rolls back to 'da'.
		const third = select('da')
		await Promise.resolve()
		const fourth = select('nb')
		await Promise.resolve()
		pending.get('da')!.resolve()
		await third
		pending.get('nb')!.reject(new Error('offline'))
		await fourth
		expect(current).toBe('da')
		expect(errors).toHaveLength(2)
	})

	test('rolls back to a locale set externally while idle', async () => {
		let current = 'en' as 'en' | 'da' | 'nb'
		let fail = false
		const select = createLocaleSelector<'en' | 'da' | 'nb'>({
			getLocale: () => current,
			setLocale: (locale) => {
				current = locale
			},
			persist: async () => {
				if (fail) throw new Error('offline')
			}
		})

		await select('da')
		expect(current).toBe('da')
		current = 'nb'
		fail = true
		await select('en')
		expect(current).toBe('nb')
	})
})

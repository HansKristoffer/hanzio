import { describe, expect, expectTypeOf, test } from 'bun:test'
import i18next from 'i18next'
import { createRenderer, defineComponent } from 'vue'
import { createMemoryStorage } from '../storage'
import { defineLocales } from '.'
import { initI18next } from './i18next'
import { localeCatalogReloadPlugin } from './vite'
import { createVueI18n } from './vue'

const locales = defineLocales({
	locales: {
		en: { tag: 'en-US', name: 'English' },
		da: { tag: 'da-DK', name: 'Dansk' }
	},
	defaultLocale: 'en'
})

describe('createVueI18n', () => {
	const messages = { en: { hi: 'Hi {name}' }, da: { hi: 'Hej {name}' } }

	test('starts in the persisted locale and persists changes raw', () => {
		const storage = createMemoryStorage()
		storage.setItem('ui-locale', 'da-DK')
		const { i18n, setLocale } = createVueI18n({
			locales,
			messages,
			storageKey: 'ui-locale',
			storage
		})
		expect(i18n.global.locale.value).toBe('da')
		expect(i18n.global.t('hi', { name: 'Ada' })).toBe('Hej Ada')

		setLocale('en')
		expect(i18n.global.locale.value).toBe('en')
		expect(storage.getItem('ui-locale')).toBe('en')
	})

	test('types messages and the composer by the registry', () => {
		const vue = createVueI18n({
			locales,
			messages,
			missingWarn: false,
			fallbackWarn: false,
			fallbackFormat: true,
			warnHtmlMessage: false,
			escapeParameter: true,
			pluralRules: {},
			inheritLocale: false,
			storageKey: undefined,
			storage: undefined
		})

		function typeAssertions() {
			expectTypeOf(vue.setLocale).parameter(0).toEqualTypeOf<'en' | 'da'>()
			const { locale, t } = vue.useI18n<{ hi: 'name' }>()
			expectTypeOf(locale.value).toEqualTypeOf<'en' | 'da'>()
			t('hi', { name: 'Ada' })
			// @ts-expect-error params required
			t('hi')
			// @ts-expect-error the da catalog is missing
			createVueI18n({ locales, messages: { en: messages.en } })
			createVueI18n({
				locales,
				messages: {
					en: messages.en,
					da: messages.da,
					// @ts-expect-error extra locale is rejected via NoInfer<L>
					fr: messages.en
				}
			})
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})

	test('returns the live vue-i18n composer directly with getters/setters intact', () => {
		const vue = createVueI18n({ locales, messages, missingWarn: false })
		let captured: ReturnType<typeof vue.useI18n<{ hi: 'name' }>> | undefined
		const noop = () => {}
		const { createApp } = createRenderer<object, object>({
			createElement: () => ({}),
			createText: () => ({}),
			createComment: () => ({}),
			setText: noop,
			setElementText: noop,
			insert: noop,
			remove: noop,
			parentNode: () => null,
			nextSibling: () => null,
			patchProp: noop
		})
		const Root = defineComponent({
			setup() {
				captured = vue.useI18n<{ hi: 'name' }>()
				return () => null
			}
		})
		const app = createApp(Root)
		app.use(vue.i18n)
		app.mount({})
		app.unmount()

		expect(captured as unknown).toBe(vue.i18n.global as unknown)
		expect(captured!.t('hi', { name: 'Ada' })).toBe('Hi Ada')
		expect(captured!.missingWarn).toBe(false)
		captured!.missingWarn = true
		expect(vue.i18n.global.missingWarn).toBe(true)
	})

	test('updates documentElement.lang safely when documentElement is present or absent', () => {
		const globals = globalThis as {
			document?: { documentElement?: { lang: string } | null }
		}
		const prev = globals.document
		try {
			globals.document = { documentElement: null }
			const vueNull = createVueI18n({ locales, messages })
			expect(() => vueNull.setLocale('da')).not.toThrow()

			const root = { lang: '' }
			globals.document = { documentElement: root }
			const vueDom = createVueI18n({ locales, messages })
			expect(root.lang).toBe('en-US')
			vueDom.setLocale('da')
			expect(root.lang).toBe('da-DK')
		} finally {
			if (prev === undefined) delete globals.document
			else globals.document = prev
		}
	})

	test('starts in the first supported navigator.languages entry', () => {
		const globals = globalThis as {
			navigator?: { languages?: readonly string[]; language?: string }
		}
		const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
		try {
			Object.defineProperty(globalThis, 'navigator', {
				configurable: true,
				value: { languages: ['fr-FR', 'da-DK', 'en-US'], language: 'en-US' }
			})
			expect(
				createVueI18n({ locales, messages }).i18n.global.locale.value
			).toBe('da')
			globals.navigator = { language: 'da' }
			expect(
				createVueI18n({ locales, messages }).i18n.global.locale.value
			).toBe('da')
		} finally {
			if (prev) Object.defineProperty(globalThis, 'navigator', prev)
			else delete globals.navigator
		}
	})

	test('falls back to the default locale', () => {
		const { i18n } = createVueI18n({ locales, messages })
		expect(i18n.global.fallbackLocale.value).toBe('en')
		expect(locales.locales).toContain(i18n.global.locale.value as 'en')
	})
})

describe('initI18next', () => {
	const resources = {
		en: { translation: { hi: 'Hi {name}' } },
		da: { translation: { hi: 'Hej {name}' } }
	}

	test('resolves persisted, then device locale, with {name} interpolation', async () => {
		const map = new Map<string, string>()
		const storage = {
			getItem: async (key: string) => map.get(key) ?? null,
			setItem: async (key: string, value: string) => {
				map.set(key, value)
			},
			removeItem: async (key: string) => {
				map.delete(key)
			}
		}
		const i18n = i18next.createInstance()
		const app = initI18next(i18n, {
			showSupportNotice: false,
			locales,
			resources,
			deviceLocales: () => ['fr-FR', 'da-DK'],
			storageKey: 'ui-locale',
			storage
		})
		await app.ready
		expect(app.locale()).toBe('da')
		expect(i18n.t('hi', { name: 'Ada & co' })).toBe('Hej Ada & co')

		await app.syncLocale('en_US')
		expect(app.locale()).toBe('en')
		expect(map.get('ui-locale')).toBe('en')
		await app.syncLocale('fr')
		expect(app.locale()).toBe('en')

		const next = initI18next(i18next.createInstance(), {
			showSupportNotice: false,
			locales,
			resources,
			deviceLocales: () => ['da'],
			storageKey: 'ui-locale',
			storage
		})
		await next.ready
		expect(next.locale()).toBe('en')
	})

	test('setLocale and syncLocale wait for ready before changing language', async () => {
		let releaseStorage!: (value: string | null) => void
		const map = new Map<string, string>()
		const storage = {
			getItem: () =>
				new Promise<string | null>((resolve) => {
					releaseStorage = resolve
				}),
			setItem: async (key: string, value: string) => {
				map.set(key, value)
			},
			removeItem: async (key: string) => {
				map.delete(key)
			}
		}
		const i18n = i18next.createInstance()
		const app = initI18next(i18n, {
			showSupportNotice: false,
			locales,
			resources,
			storageKey: 'ui-locale',
			storage
		})

		// Call syncLocale before ready resolves; init must not overwrite it.
		const syncing = app.syncLocale('da-DK')
		releaseStorage('en')
		await syncing

		expect(app.locale()).toBe('da')
		expect(map.get('ui-locale')).toBe('da')
	})

	test('throws when only one of storageKey and storage is passed', () => {
		const storage = {
			getItem: async () => null,
			setItem: async () => {},
			removeItem: async () => {}
		}
		const loose = initI18next as (
			i18n: unknown,
			options: Record<string, unknown>
		) => unknown
		expect(() =>
			loose(i18next.createInstance(), { locales, resources, storage })
		).toThrow(
			new TypeError(
				'initI18next needs storageKey and storage together; got only storage'
			)
		)
		expect(() =>
			loose(i18next.createInstance(), {
				locales,
				resources,
				storageKey: 'ui-locale'
			})
		).toThrow('got only storageKey')

		function typeAssertions() {
			// @ts-expect-error storage without storageKey
			initI18next(i18next.createInstance(), { locales, resources, storage })
			const keyOnly = { locales, resources, storageKey: 'ui-locale' }
			// @ts-expect-error storageKey without storage
			initI18next(i18next.createInstance(), keyOnly)
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})

	test('types resources via NoInfer and accepts explicit undefined optionals', () => {
		function typeAssertions() {
			initI18next(i18next.createInstance(), {
				locales,
				resources,
				deviceLocales: undefined,
				storageKey: undefined,
				storage: undefined
			})
			initI18next(i18next.createInstance(), {
				locales,
				// @ts-expect-error the da resource is missing
				resources: { en: resources.en }
			})
			initI18next(i18next.createInstance(), {
				locales,
				resources: {
					en: resources.en,
					da: resources.da,
					// @ts-expect-error extra locale is rejected via NoInfer<L>
					fr: resources.en
				}
			})
		}
		expectTypeOf(typeAssertions).toBeFunction()
	})
})

describe('localeCatalogReloadPlugin', () => {
	function run(
		file: string,
		environment = 'client',
		ids = ['virtual:intlify-i18n-0', '/src/main.ts']
	) {
		const invalidated: string[] = []
		const sent: unknown[] = []
		const modules = new Map(ids.map((id) => [id, { id }]))
		const context = {
			environment: {
				name: environment,
				moduleGraph: {
					idToModuleMap: modules,
					invalidateModule: (module: { id: string }) =>
						invalidated.push(module.id)
				},
				hot: { send: (payload: unknown) => sent.push(payload) }
			}
		}
		const hook = localeCatalogReloadPlugin().hotUpdate as unknown as (
			this: typeof context,
			options: { file: string }
		) => unknown
		const result = hook.call(context, { file })
		return { result, invalidated, sent }
	}

	test('invalidates catalog modules (with or without leading \\0) and reloads on client', () => {
		expect(
			run('/app/src/locales/da.json', 'client', [
				'virtual:intlify-i18n-0',
				'\0virtual:intlify-i18n-1',
				'/src/main.ts'
			])
		).toEqual({
			result: [],
			invalidated: ['virtual:intlify-i18n-0', '\0virtual:intlify-i18n-1'],
			sent: [{ type: 'full-reload' }]
		})
	})

	test('invalidates SSR modules without sending full-reload, and ignores unrelated files', () => {
		expect(run('/app/src/main.ts')).toEqual({
			result: undefined,
			invalidated: [],
			sent: []
		})
		expect(run('/app/src/locales/da.json', 'ssr')).toEqual({
			result: [],
			invalidated: ['virtual:intlify-i18n-0'],
			sent: []
		})
	})
})

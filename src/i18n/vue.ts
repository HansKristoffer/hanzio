// vue-i18n bindings: a locale-registry-aware `createI18n` with a typed
// composer. Needs `vue-i18n` (and so `vue`).

import type { WritableComputedRef } from 'vue'
import {
	type ComposerOptions,
	createI18n,
	type I18nAdditionalOptions,
	useI18n
} from 'vue-i18n'
import { createStorageItem, type SyncStorageLike } from '../storage'
import type {
	LocaleRegistry,
	Messages,
	TranslationParamsMap,
	TypedTranslate
} from '.'

type BrowserGlobals = {
	navigator?: { languages?: readonly string[]; language?: string }
	document?: { documentElement?: { lang: string } | null }
}

const browser = globalThis as BrowserGlobals

/**
 * `createI18n` in composition mode, starting in the persisted locale, then the
 * first supported browser language (`navigator.languages`), then
 * `locales.defaultLocale` (also the fallback locale). `setLocale` is the one
 * write path: it switches vue-i18n, persists the choice and sets `<html lang>`
 * to the locale's BCP-47 tag. `useI18n<Params>()` is vue-i18n's composer
 * with the locale and `t` narrowed to the registry and a generated key map;
 * make it the one place the app calls vue-i18n's `useI18n`.
 */
export function createVueI18n<L extends string>(
	options: Omit<
		I18nAdditionalOptions & ComposerOptions,
		'legacy' | 'locale' | 'messages'
	> & {
		locales: LocaleRegistry<L>
		/** One catalog per locale; a missing locale is a type error. */
		messages: Record<NoInfer<L>, Messages>
		/**
		 * Remembers the chosen locale (a raw string) so screens before sign-in
		 * come up in the right language. Omit to persist nothing.
		 */
		storageKey?: string | undefined
		/** Defaults to `localStorage`, falling back to memory. */
		storage?: SyncStorageLike | undefined
	}
) {
	const { locales, storageKey, storage, ...i18nOptions } = options
	const persisted = storageKey
		? createStorageItem<string | null>({
				key: storageKey,
				fallback: null,
				...(storage !== undefined ? { storage } : {}),
				serialize: (value) => value ?? '',
				deserialize: (raw) => raw
			})
		: undefined
	const initial = locales.resolve(
		persisted?.get(),
		...(browser.navigator?.languages ?? []),
		browser.navigator?.language
	)
	const i18n = createI18n({
		fallbackLocale: locales.defaultLocale,
		...i18nOptions,
		legacy: false,
		locale: initial
	})

	const apply = (locale: L) => {
		const localeRef = i18n.global.locale as WritableComputedRef<string>
		localeRef.value = locale
		if (browser.document?.documentElement) {
			browser.document.documentElement.lang = locales.tag(locale)
		}
	}
	apply(initial)

	return {
		i18n,
		setLocale(locale: L) {
			apply(locale)
			persisted?.set(locale)
		},
		useI18n<Params extends TranslationParamsMap>() {
			const composer = useI18n()
			return composer as unknown as Omit<typeof composer, 'locale' | 't'> & {
				locale: WritableComputedRef<L>
				t: TypedTranslate<Params>
			}
		}
	}
}

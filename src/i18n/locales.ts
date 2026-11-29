export type LocaleRegistry<L extends string> = {
	/** Locale ids in declaration order. They name the catalog files. */
	readonly locales: readonly L[]
	readonly defaultLocale: L
	tag(locale: L): string
	name(locale: L): string
	/**
	 * A supported locale for a BCP-47-ish tag (`'da'`, `'da-DK'`, `'en_US'`), or
	 * `null`. Case and `_` vs `-` do not matter. It tries the whole tag, then
	 * drops subtags from the end (`zh-Hant-HK`, `zh-Hant`, `zh`), and at each
	 * step takes the first of: a locale id or tag, an alias, then a shorter form
	 * of a declared id or tag (`pt` and `pt-PT` find `pt-BR`; the first declared
	 * locale wins).
	 */
	match(tag: string | null | undefined): L | null
	/** The first candidate that matches, else `defaultLocale`. */
	resolve(...candidates: readonly (string | null | undefined)[]): L
}

/** The locale union of a registry: `LocaleOf<typeof locales>`. */
export type LocaleOf<R> = R extends LocaleRegistry<infer L> ? L : never

const normalizeTag = (tag: string) =>
	tag.trim().replaceAll('_', '-').toLowerCase()

/** `zh-hant-hk` → `['zh-hant-hk', 'zh-hant', 'zh']`. */
function prefixes(tag: string) {
	const subtags = tag.split('-')
	return subtags.map((_, index) =>
		subtags.slice(0, subtags.length - index).join('-')
	)
}

/**
 * The app's shipped UI locales, shared by every runtime and the catalog check.
 *
 * ```ts
 * export const uiLocales = defineLocales({
 * 	locales: {
 * 		en: { tag: 'en-US', name: 'English' },
 * 		nb: { tag: 'nb-NO', name: 'Norsk bokmål' }
 * 	},
 * 	defaultLocale: 'en',
 * 	aliases: { no: 'nb' }
 * })
 * uiLocales.match('no-NO') // 'nb'
 * ```
 */
export function defineLocales<
	const T extends Record<
		string,
		{
			/** BCP-47 tag for `Intl` and `<html lang>`, e.g. `'da-DK'`. */
			tag: string
			/** The language naming itself, for locale pickers: `'Dansk'`. */
			name: string
		}
	>
>(options: {
	locales: T
	defaultLocale: keyof T & string
	/** Extra tags or language subtags that mean a locale: `{ no: 'nb' }`. */
	aliases?: Record<string, keyof T & string> | undefined
}): LocaleRegistry<keyof T & string> {
	type L = keyof T & string
	const { locales: info, defaultLocale, aliases = {} } = options
	const locales = Object.keys(info) as L[]
	if (!Object.hasOwn(info, defaultLocale)) {
		throw new Error(`Default locale "${defaultLocale}" is not in locales`)
	}
	for (const [alias, locale] of Object.entries(aliases)) {
		if (!Object.hasOwn(info, locale)) {
			throw new Error(`Alias "${alias}" points at unknown locale "${locale}"`)
		}
	}

	// One map in precedence order: the first entry set for a tag wins.
	const lookup = new Map<string, L>()
	const add = (tag: string, locale: L) => {
		if (!lookup.has(tag)) lookup.set(tag, locale)
	}
	for (const locale of locales) add(normalizeTag(locale), locale)
	for (const locale of locales) add(normalizeTag(info[locale]!.tag), locale)
	for (const [alias, locale] of Object.entries(aliases)) {
		add(normalizeTag(alias), locale)
	}
	for (const locale of locales) {
		for (const tag of [locale, info[locale]!.tag]) {
			for (const prefix of prefixes(normalizeTag(tag)).slice(1)) {
				add(prefix, locale)
			}
		}
	}

	const match = (tag: string | null | undefined): L | null => {
		if (!tag) return null
		for (const prefix of prefixes(normalizeTag(tag))) {
			const locale = lookup.get(prefix)
			if (locale) return locale
		}
		return null
	}

	const entry = (locale: L) => {
		if (!Object.hasOwn(info, locale)) {
			throw new RangeError(`Unknown locale "${String(locale)}"`)
		}
		return info[locale]!
	}

	return {
		locales,
		defaultLocale,
		tag: (locale) => entry(locale).tag,
		name: (locale) => entry(locale).name,
		match,
		resolve: (...candidates) => {
			for (const candidate of candidates) {
				const locale = match(candidate)
				if (locale) return locale
			}
			return defaultLocale
		}
	}
}

/**
 * A locale picker that switches immediately and rolls back when `persist`
 * (for example saving the user's language on the server) rejects.
 *
 * ```ts
 * const selectLocale = createLocaleSelector({
 * 	getLocale: () => locale.value,
 * 	setLocale,
 * 	persist: (locale) => api.user.updateLocale({ locale }),
 * 	onError: () => toast.error(t('settings.language.error'))
 * })
 * ```
 */
export function createLocaleSelector<L extends string>(options: {
	getLocale: () => L
	setLocale: (locale: L) => unknown
	persist?: ((locale: L) => Promise<unknown>) | undefined
	onError?: ((error: unknown) => void) | undefined
}) {
	const { getLocale, setLocale, persist, onError } = options
	let seq = 0
	let pending = 0
	let confirmedSeq = 0
	let confirmed: L | undefined

	return async (next: L) => {
		const previous = getLocale()
		if (previous === next) return
		const token = ++seq
		if (pending === 0) {
			confirmed = previous
			confirmedSeq = token - 1
		}
		pending++
		try {
			await setLocale(next)
			if (!persist) {
				if (token > confirmedSeq) {
					confirmed = next
					confirmedSeq = token
				}
				return
			}
			if (token !== seq) return
			try {
				await persist(next)
				if (token > confirmedSeq) {
					confirmed = next
					confirmedSeq = token
				}
			} catch (error) {
				if (token !== seq) return
				if (confirmed !== undefined) await setLocale(confirmed)
				onError?.(error)
			}
		} finally {
			pending--
		}
	}
}

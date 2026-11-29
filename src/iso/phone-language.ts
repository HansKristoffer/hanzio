import type { LanguageCode } from './languages'

/**
 * Country calling code (digits, no `+`) → the language a support conversation
 * with that number most likely wants. Only codes with one clear default are
 * listed; multilingual countries get their most common language.
 */
const CALLING_CODE_LANGUAGE = {
	'1': 'en', // NANP
	'31': 'nl',
	'32': 'nl', // Belgium: Dutch and French
	'33': 'fr',
	'34': 'es',
	'39': 'it',
	'41': 'de', // Switzerland: German, French and Italian
	'43': 'de',
	'44': 'en',
	'45': 'da',
	'46': 'sv',
	'47': 'nb',
	'49': 'de',
	'351': 'pt',
	'353': 'en'
} as const satisfies Record<string, LanguageCode>

type CallingCode = keyof typeof CALLING_CODE_LANGUAGE

/**
 * A default language from an E.164 number's calling code (`+45…` → `'da'`),
 * or `null` when the number is missing, not 7 to 15 digits long, or its code
 * is unmapped.
 */
export function languageFromE164PhoneNumber(
	phoneNumber: string | null | undefined
): LanguageCode | null {
	// Strips the `+`, spaces and separators, so `+45 20 30` and `4520 30` match alike.
	const digits = phoneNumber?.replace(/\D/g, '') ?? ''
	if (digits.length < 7 || digits.length > 15) return null

	// Longest prefix first: ITU calling codes are 1 to 3 digits.
	for (let length = 3; length >= 1; length--) {
		const prefix = digits.slice(0, length)
		if (Object.hasOwn(CALLING_CODE_LANGUAGE, prefix)) {
			return CALLING_CODE_LANGUAGE[prefix as CallingCode]
		}
	}
	return null
}

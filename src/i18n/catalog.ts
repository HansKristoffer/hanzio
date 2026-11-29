import { isPlainObject } from '../guard'
import { extractPlaceholders, flattenMessages, type Messages } from '.'

/** How a catalog's runtime reads its messages: plural syntax and escaping. */
export type CatalogRuntime = 'vue-i18n' | 'i18next' | 'plain'

export type CatalogConfig = {
	/** Shown in check output. */
	name: string
	/**
	 * Folder of `<locale>.json` files or `<locale>/<area>.json` folders,
	 * relative to the config file.
	 */
	dir: string
	runtime: CatalogRuntime
	/** Where `hanzio-i18n generate` writes the key → placeholder map. */
	generatedTypes?: string
	/** Exported type name in `generatedTypes`. Default `TranslationParams`. */
	generatedTypeName?: string
	/**
	 * Source folders scanned for key references. Set them and the check also
	 * fails on keys nothing references. Leave unset when keys are built at
	 * runtime from a prefix (`t(\`widget.${key}\`)` everywhere), since every key
	 * would read as used.
	 */
	sourceRoots?: readonly string[]
	/**
	 * Key prefixes composed from data rather than written in source (labels
	 * sent by the backend, for example), kept even when nothing references them.
	 * A prefix a template literal spells out is found by the scan already.
	 */
	dynamicKeyPrefixes?: readonly string[]
}

export type CatalogIssue = {
	catalog: string
	locale?: string
	message: string
}

/** UTF-8 continuation bytes (0x80–0xBF) read as Latin-1 or Windows-1252, and U+FFFD. */
const MOJIBAKE =
	/(?:[ÃÂ]|â€)[\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013\u2014\u2018-\u201A\u201C-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]|\uFFFD/
/** i18next's `{{ name }}` reads as `{name}`, so placeholders and shared copy compare equal. */
export const I18NEXT_PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g
/** i18next's plural categories, which name a key's variants (`cars_one`). */
export const I18NEXT_PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/
/** vue-i18n literal escapes (`{'|'}` and `\|`) that must not split plural forms. */
const VUE_LITERAL_ESCAPE = /\{'(?:\\.|[^'\\])*'\}|\\./g

/**
 * Code-unit order, so generated files and issue lists come out the same on
 * every machine whatever its locale (unlike `localeCompare`).
 */
export const compareCodeUnits = (a: string, b: string) =>
	a < b ? -1 : a > b ? 1 : 0

export const normalizeTemplate = (template: string, runtime: CatalogRuntime) =>
	runtime === 'i18next'
		? template.replace(I18NEXT_PLACEHOLDER, '{$1}')
		: template

/**
 * Validates one parsed JSON catalog: every leaf a string, no empty or dotted
 * key segments, NFC-normalized text and no mojibake.
 */
export function parseMessages(
	value: unknown,
	catalog: string,
	locale: string
): { messages?: Messages; issues: CatalogIssue[] } {
	const issues: CatalogIssue[] = []
	const issue = (message: string) => issues.push({ catalog, locale, message })

	if (!isPlainObject(value)) {
		issue('"<root>" must be a JSON object')
		return { issues }
	}

	function visit(node: unknown, path: string): string | Messages | undefined {
		if (typeof node === 'string') {
			if (node.normalize('NFC') !== node) {
				issue(`"${path}" is not Unicode NFC-normalized`)
			}
			if (MOJIBAKE.test(node)) issue(`"${path}" contains likely mojibake`)
			return node
		}
		if (!isPlainObject(node)) {
			issue(`"${path}" must be an object or string`)
			return undefined
		}
		const result: Record<string, string | Messages> = {}
		for (const [key, child] of Object.entries(node)) {
			if (!key || key.includes('.') || key === '__proto__') {
				issue(`"${path ? `${path}.` : ''}${key}" has an invalid key segment`)
				continue
			}
			const parsed = visit(child, path ? `${path}.${key}` : key)
			if (parsed !== undefined) result[key] = parsed
		}
		return result
	}

	const messages = visit(value, '')
	return {
		...(typeof messages === 'object' ? { messages } : {}),
		issues
	}
}

export function flattenCatalog(messages: Messages): Map<string, string> {
	return new Map(Object.entries(flattenMessages(messages)))
}

const quote = (value: string) =>
	`'${value
		.replaceAll('\\', '\\\\')
		.replaceAll("'", "\\'")
		.replaceAll('\n', '\\n')
		.replaceAll('\r', '\\r')
		.replaceAll('\u2028', '\\u2028')
		.replaceAll('\u2029', '\\u2029')}'`

function isVuePlural(template: string) {
	return (
		template
			.replace(VUE_LITERAL_ESCAPE, '_')
			.split('|')
			.map((part) => part.trim())
			.filter(Boolean).length > 1
	)
}

/**
 * The TypeScript key → placeholder-name map for `TypedTranslate`, generated
 * from the base catalog. Plural messages also take `count`: vue-i18n's
 * `a | b | c` forms, and i18next's `key_one`/`key_other` (merged into `key`).
 */
export function generateCatalogTypes(
	catalog: Pick<CatalogConfig, 'runtime' | 'generatedTypeName'>,
	baseMessages: Messages,
	command = 'hanzio-i18n generate'
): string {
	const entries = new Map<string, Set<string>>()

	for (const [rawKey, template] of flattenCatalog(baseMessages)) {
		const isI18nextPlural =
			catalog.runtime === 'i18next' && I18NEXT_PLURAL_SUFFIX.test(rawKey)
		const key = isI18nextPlural
			? rawKey.replace(I18NEXT_PLURAL_SUFFIX, '')
			: rawKey
		const params = entries.get(key) ?? new Set<string>()
		const normalized = normalizeTemplate(template, catalog.runtime)
		for (const name of extractPlaceholders(normalized)) params.add(name)
		const plural =
			isI18nextPlural ||
			(catalog.runtime === 'vue-i18n' && isVuePlural(template))
		if (plural) params.add('count')
		entries.set(key, params)
	}

	const lines = [...entries]
		.sort(([a], [b]) => compareCodeUnits(a, b))
		.map(([key, params]) => {
			const value =
				params.size === 0 ? 'never' : [...params].sort().map(quote).join(' | ')
			return `\t${quote(key)}: ${value}`
		})

	return [
		'/**',
		` * Generated by \`${command}\` from the base catalog.`,
		' * Do not edit by hand.',
		' */',
		`export type ${catalog.generatedTypeName ?? 'TranslationParams'} = {`,
		...lines,
		'}',
		''
	].join('\n')
}

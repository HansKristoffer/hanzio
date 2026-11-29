// Catalog checks for translation catalogs stored as `<dir>/<locale>.json` or
// as `<dir>/<locale>/<area>.json` folders, used by the `hanzio-i18n` bin. The
// base locale is the source of truth: every locale must have its keys and
// placeholders, and the generated key maps must match it.

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { extractPlaceholders, type Messages } from '.'
import {
	type CatalogConfig,
	type CatalogIssue,
	type CatalogRuntime,
	compareCodeUnits,
	flattenCatalog,
	generateCatalogTypes,
	I18NEXT_PLURAL_SUFFIX,
	normalizeTemplate,
	parseMessages
} from './catalog'
import { type ContentRulesConfig, createContentRules } from './content-rules'

export type { CatalogConfig, CatalogIssue, CatalogRuntime } from './catalog'
export { generateCatalogTypes, parseMessages } from './catalog'
export type { ContentRulesConfig } from './content-rules'

export type I18nConfig<
	Locale extends string = string,
	Catalog extends string = string
> = {
	/** The source-of-truth locale; usually `'en'`. */
	baseLocale: NoInfer<Locale>
	/** Every shipped locale, the base included. Each needs a catalog file. */
	locales: readonly Locale[]
	catalogs: readonly (CatalogConfig & { name: Catalog })[]
	/**
	 * Groups of catalogs merged into one runtime (`{ ...platform, ...widget }`),
	 * so their top-level keys must not overlap.
	 */
	disjointNamespaces?: readonly (readonly NoInfer<Catalog>[])[]
	/**
	 * Groups of catalogs that share copy: a key in two or more of them must
	 * have the same text in every locale they share.
	 */
	sameValues?: readonly (readonly NoInfer<Catalog>[])[]
	rules?: ContentRulesConfig<NoInfer<Locale>>
	/**
	 * What regenerates `generatedTypes`, named in the stale-types message and
	 * the generated file's header. Set it when a package script wraps the bin:
	 * `'bun i18n:generate'`. Default `'hanzio-i18n generate'`.
	 */
	generateCommand?: string
}

/**
 * Types an `i18n.config.ts` default export: `baseLocale`, the catalog names
 * in `disjointNamespaces` and `sameValues`, and the locales in
 * `rules.identical.allowKeys` must be ones the config declares.
 */
export function defineI18nConfig<
	const Locale extends string,
	const Catalog extends string
>(config: I18nConfig<Locale, Catalog>): I18nConfig<Locale, Catalog> {
	return config
}

const DEFAULT_GENERATE_COMMAND = 'hanzio-i18n generate'

type VueCompiler = typeof import('@intlify/message-compiler')

const VUE_SYNTAX_CHARS = /[{}@|\\]/

function vueSyntaxIssues(compiler: VueCompiler, key: string, value: string) {
	const issues: string[] = []
	if (compiler.detectHtmlTag(value)) {
		issues.push(
			`"${key}" contains HTML, which vue-i18n rejects with strictMessage: "${value}"`
		)
	}
	if (!VUE_SYNTAX_CHARS.test(value)) return issues
	const errors: string[] = []
	compiler
		.createParser({
			location: false,
			onError: (error) => errors.push(error.message)
		})
		.parse(value)
	if (errors.length > 0) {
		issues.push(
			`"${key}" is not valid vue-i18n syntax (${errors.join('; ')}): "${value}" - escape literal { } and @ with {'{'} {'}'} {'@'}`
		)
	}
	return issues
}

function readCatalog(path: string, catalog: string, locale: string) {
	let raw: string
	try {
		raw = readFileSync(path, 'utf8')
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		const message =
			code === 'ENOENT'
				? `missing locale file: ${locale}.json`
				: `cannot read locale file - ${String(error)}`
		return {
			messages: undefined,
			issues: [{ catalog, locale, message }]
		}
	}
	try {
		return parseMessages(JSON.parse(raw), catalog, locale)
	} catch (error) {
		return {
			messages: undefined,
			issues: [{ catalog, locale, message: `invalid JSON - ${String(error)}` }]
		}
	}
}

const isDirectory = (path: string) =>
	existsSync(path) && statSync(path).isDirectory()

const jsonFiles = (dir: string) =>
	readdirSync(dir)
		.filter((file) => file.endsWith('.json'))
		.sort()

/** `vault-io.json` → `vaultIo`: an area file's top-level namespace. */
const areaNamespace = (file: string) =>
	file
		.slice(0, -'.json'.length)
		.replace(/[-_.\s]+([A-Za-z0-9])/g, (_, char: string) => char.toUpperCase())

/**
 * A locale's catalog: `<dir>/<locale>.json`, else every `*.json` in
 * `<dir>/<locale>/`, each under its camelCased file name. `areas` lists the
 * folder's files.
 */
function readLocale(dir: string, catalog: string, locale: string) {
	const file = join(dir, `${locale}.json`)
	const folder = join(dir, locale)
	if (existsSync(file) || !isDirectory(folder)) {
		return { ...readCatalog(file, catalog, locale), areas: undefined }
	}

	const issues: CatalogIssue[] = []
	const merged: Record<string, unknown> = {}
	const owners = new Map<string, string>()
	const areas = jsonFiles(folder)
	if (areas.length === 0) {
		return {
			messages: undefined,
			issues: [
				{
					catalog,
					locale,
					message: `locale directory ${locale}/ contains no .json files`
				}
			],
			areas
		}
	}
	for (const area of areas) {
		const namespace = areaNamespace(area)
		const owner = owners.get(namespace)
		if (owner) {
			issues.push({
				catalog,
				locale,
				message: `area files ${locale}/${owner} and ${locale}/${area} both map to namespace "${namespace}"`
			})
			continue
		}
		owners.set(namespace, area)
		try {
			merged[namespace] = JSON.parse(readFileSync(join(folder, area), 'utf8'))
		} catch (error) {
			issues.push({
				catalog,
				locale,
				message: `invalid JSON in ${locale}/${area} - ${String(error)}`
			})
		}
	}
	const parsed = parseMessages(merged, catalog, locale)
	return {
		messages: parsed.messages,
		issues: [...issues, ...parsed.issues],
		areas
	}
}

/**
 * One locale's messages as the check reads them: `<dir>/<locale>.json`, else
 * its folder of area files, with `catalog.dir` relative to `root`. `messages`
 * is missing when the locale cannot be read; `issues` says why, and also lists
 * problems in messages that were read, such as text that is not NFC.
 *
 * ```ts
 * const { messages } = readLocaleMessages(config.catalogs[0], 'da', { root })
 * ```
 */
export function readLocaleMessages(
	catalog: Pick<CatalogConfig, 'name' | 'dir'>,
	locale: string,
	options: { root: string }
): { messages?: Messages; issues: CatalogIssue[] } {
	const { messages, issues } = readLocale(
		join(options.root, catalog.dir),
		catalog.name,
		locale
	)
	return messages ? { messages, issues } : { issues }
}

/** Locales with a `<locale>.json` file or a `<locale>/` folder of JSON files. */
function discoverLocales(dir: string) {
	const locales = new Set(
		jsonFiles(dir).map((file) => file.slice(0, -'.json'.length))
	)
	for (const name of readdirSync(dir)) {
		const folder = join(dir, name)
		if (isDirectory(folder) && jsonFiles(folder).length > 0) locales.add(name)
	}
	return [...locales]
}

const IGNORED_SOURCE_DIRS = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'.nuxt',
	'.next',
	'.output',
	'.svelte-kit',
	'.turbo',
	'coverage'
])

const isSourceFile = (name: string) =>
	/\.(tsx?|jsx?|vue|svelte)$/.test(name) && !/\.test\./.test(name)

function walkSourceDir(dir: string, files: string[]) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue
		if (entry.isDirectory()) {
			if (!IGNORED_SOURCE_DIRS.has(entry.name)) {
				walkSourceDir(join(dir, entry.name), files)
			}
		} else if (entry.isFile() && isSourceFile(entry.name)) {
			files.push(join(dir, entry.name))
		}
	}
}

function collectSourceFiles(path: string, files: string[] = []): string[] {
	if (!existsSync(path)) return files
	const stats = statSync(path)
	if (stats.isFile()) {
		if (isSourceFile(basename(path))) files.push(path)
		return files
	}
	if (stats.isDirectory()) walkSourceDir(path, files)
	return files
}

/** Any dotted path, wherever it appears. */
const KEY_REFERENCE = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g
/** The `prefix.` of a `` `prefix.${expr}` `` key, which keeps a whole family. */
const KEY_FAMILY_PREFIX = /([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.)\$\{/g
/** Single-segment quoted key literal (`'greeting'`, `"save"`, `` `cancel` ``). */
const QUOTED_KEY = /(['"`])([A-Za-z0-9_-]+)\1/g

/**
 * Keys nothing in `sourceRoots` references. Plain string scanning: any dotted
 * path counts, which over-reports references and so keeps a dead key rather
 * than flagging a live one.
 */
function findUnusedKeys(
	root: string,
	catalog: CatalogConfig,
	keys: Iterable<string>
) {
	const keyList = [...keys]
	const isI18next = catalog.runtime === 'i18next'
	const hasTopLevelKeys = keyList.some((key) => {
		const base = isI18next ? key.replace(I18NEXT_PLURAL_SUFFIX, '') : key
		return !base.includes('.')
	})
	const references = new Set<string>()
	const prefixes = new Set(catalog.dynamicKeyPrefixes ?? [])
	const resolvedDir = resolve(root, catalog.dir)
	const catalogDir = resolvedDir.endsWith(sep) ? resolvedDir : resolvedDir + sep
	const generatedTypesPath = catalog.generatedTypes
		? resolve(root, catalog.generatedTypes)
		: null
	const files = (catalog.sourceRoots ?? []).flatMap((dir) =>
		collectSourceFiles(resolve(root, dir))
	)

	for (const path of files) {
		// The catalog folder and generated key map name every key.
		if (path.startsWith(catalogDir) || path === generatedTypesPath) continue

		const source = readFileSync(path, 'utf8')
		for (const [reference] of source.matchAll(KEY_REFERENCE)) {
			references.add(reference)
		}
		for (const [, prefix] of source.matchAll(KEY_FAMILY_PREFIX)) {
			if (prefix) prefixes.add(prefix)
		}
		if (hasTopLevelKeys) {
			for (const [, , literal] of source.matchAll(QUOTED_KEY)) {
				if (literal) references.add(literal)
			}
		}
	}

	const prefixList = [...prefixes]
	const isReferenced = (key: string) =>
		references.has(key) || prefixList.some((prefix) => key.startsWith(prefix))

	return keyList.filter((key) => {
		if (isReferenced(key)) return false
		if (isI18next) {
			const singular = key.replace(I18NEXT_PLURAL_SUFFIX, '')
			if (singular !== key && isReferenced(singular)) return false
		}
		return true
	})
}

const ALL_PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other']

/** A locale's CLDR plural categories; all six when `Intl` does not know it. */
function pluralCategories(locale: string): ReadonlySet<string> {
	try {
		const rules = new Intl.PluralRules(locale.replaceAll('_', '-'))
		return new Set(rules.resolvedOptions().pluralCategories)
	} catch {
		return new Set(ALL_PLURAL_CATEGORIES)
	}
}

/** `cars_few` → `{ stem: 'cars', category: 'few' }`. */
function pluralForm(key: string) {
	const match = I18NEXT_PLURAL_SUFFIX.exec(key)
	return match
		? { stem: key.slice(0, match.index), category: match[1] ?? '' }
		: undefined
}

/** The stems of the base catalog's i18next plural keys (`cars` for `cars_one`). */
function pluralStems(base: ReadonlyMap<string, string>) {
	const stems = new Set<string>()
	for (const key of base.keys()) {
		const form = pluralForm(key)
		if (form) stems.add(form.stem)
	}
	return stems
}

/**
 * The keys a translated locale needs and may have. Outside i18next that is
 * exactly the base locale's keys. With i18next each locale plurals by its own
 * CLDR rules: a plural key needs the base forms the locale uses (`_other`
 * always; Japanese has no `_one`), and may add any form it uses (Polish
 * `_few`, `_many`) plus `_zero`, which i18next reads for a count of 0 in every
 * language. `source` is the base text a key translates: its own, else its
 * stem's `_other`, whose `{count}` the form may leave out (`Ingen biler`).
 */
function localeKeys(
	base: ReadonlyMap<string, string>,
	stems: ReadonlySet<string>,
	locale: string
) {
	const categories = pluralCategories(locale)
	const plural = (key: string) => {
		const form = pluralForm(key)
		return form && stems.has(form.stem) ? form : undefined
	}
	const required = [...base.keys()].filter((key) => {
		const category = plural(key)?.category
		return !category || categories.has(category)
	})
	const allowed = (key: string) => {
		if (base.has(key)) return true
		const category = plural(key)?.category
		return (
			category !== undefined &&
			(category === 'zero' || categories.has(category))
		)
	}
	const source = (key: string) => {
		const form = plural(key)
		return base.get(key) ?? (form && base.get(`${form.stem}_other`))
	}
	return { required, allowed, source }
}

const placeholderSet = (
	template: string,
	runtime: CatalogRuntime,
	ignore?: string
) =>
	extractPlaceholders(normalizeTemplate(template, runtime))
		.filter((name) => name !== ignore)
		.sort()
		.join(',')

/**
 * Every problem in the configured catalogs, empty when they are valid. Paths
 * in `config` are relative to `root`.
 */
export async function validateCatalogs(
	config: I18nConfig,
	options: { root: string; checkGeneratedTypes?: boolean }
): Promise<CatalogIssue[]> {
	const { root, checkGeneratedTypes = true } = options
	const { baseLocale } = config
	const locales = [...config.locales].sort()
	const rules = createContentRules(config.rules)
	const command = config.generateCommand ?? DEFAULT_GENERATE_COMMAND
	const issues: CatalogIssue[] = []
	const baseByCatalog = new Map<string, Messages>()
	/** Flattened messages per catalog, then per locale, for `sameValues`. */
	const flatByCatalog = new Map<string, Map<string, Map<string, string>>>()

	// An optional peer, loaded only when a catalog needs it.
	let compiler: VueCompiler | undefined
	if (config.catalogs.some((catalog) => catalog.runtime === 'vue-i18n')) {
		try {
			compiler = await import('@intlify/message-compiler')
		} catch {
			issues.push({
				catalog: 'config',
				message:
					'vue-i18n catalogs need @intlify/message-compiler installed to check message syntax'
			})
		}
	}

	for (const catalog of config.catalogs) {
		const report = (message: string, locale?: string) =>
			issues.push({
				catalog: catalog.name,
				...(locale !== undefined ? { locale } : {}),
				message
			})
		const syntax = (locale: string, key: string, value: string) => {
			if (catalog.runtime !== 'vue-i18n' || !compiler) return
			for (const message of vueSyntaxIssues(compiler, key, value)) {
				report(message, locale)
			}
		}

		const dir = join(root, catalog.dir)
		if (!isDirectory(dir)) {
			report(`catalog directory does not exist: ${catalog.dir}`)
			continue
		}
		const files = discoverLocales(dir)
		const missingFiles = locales.filter((locale) => !files.includes(locale))
		const extraFiles = files.filter((locale) => !locales.includes(locale))
		if (missingFiles.length > 0) {
			report(`missing locale file(s): ${missingFiles.join(', ')}`)
		}
		if (extraFiles.length > 0) {
			report(`unregistered locale file(s): ${extraFiles.sort().join(', ')}`)
		}

		if (!files.includes(baseLocale)) continue
		const baseResult = readLocale(dir, catalog.name, baseLocale)
		issues.push(...baseResult.issues)
		if (!baseResult.messages) continue
		baseByCatalog.set(catalog.name, baseResult.messages)
		const base = flattenCatalog(baseResult.messages)
		const flatByLocale = new Map([[baseLocale, base]])
		flatByCatalog.set(catalog.name, flatByLocale)
		const baseName = baseResult.areas ? `${baseLocale}/` : `${baseLocale}.json`

		const stems =
			catalog.runtime === 'i18next' ? pluralStems(base) : new Set<string>()
		const withoutOther = [...stems].filter((stem) => !base.has(`${stem}_other`))
		if (withoutOther.length > 0) {
			report(
				`plural key(s) without an _other form: ${withoutOther.join(', ')}`,
				baseLocale
			)
		}

		for (const [key, value] of base) {
			const shape = rules.codeShape(value)
			if (shape) {
				report(
					`"${key}" looks like source code, not copy (${shape}): "${value}" - restore the expression at the call site instead of translating it`,
					baseLocale
				)
			}
			const markers = rules.wrongLanguage(key, value)
			if (markers) {
				report(
					`"${key}" is not ${baseLocale} (${markers}): "${value}"`,
					baseLocale
				)
			}
			const banned = rules.bannedWord(key, value, true)
			if (banned) {
				report(
					`"${key}" uses banned vocabulary "${banned}": "${value}"`,
					baseLocale
				)
			}
			syntax(baseLocale, key, value)
		}

		for (const locale of locales) {
			if (locale === baseLocale) continue
			if (!files.includes(locale)) continue
			const result = readLocale(dir, catalog.name, locale)
			issues.push(...result.issues)
			if (baseResult.areas && result.areas) {
				const missingAreas = baseResult.areas.filter(
					(area) => !result.areas.includes(area)
				)
				if (missingAreas.length > 0) {
					report(
						`missing area file(s): ${missingAreas.map((area) => `${locale}/${area}`).join(', ')}`,
						locale
					)
				}
			}
			if (!result.messages) continue
			const translated = flattenCatalog(result.messages)
			flatByLocale.set(locale, translated)

			const keys = localeKeys(base, stems, locale)
			const stale = [...translated.keys()].filter((key) => !keys.allowed(key))
			const missing = keys.required.filter((key) => !translated.has(key))
			if (stale.length > 0) {
				report(`stale key(s) not in ${baseName}: ${stale.join(', ')}`, locale)
			}
			if (missing.length > 0) {
				report(`missing translation key(s): ${missing.join(', ')}`, locale)
			}

			for (const [key, value] of translated) {
				// Machine translation rewrites code shapes too, so check every locale.
				const shape = rules.codeShape(value)
				if (shape) {
					report(
						`"${key}" looks like source code, not copy (${shape}): "${value}"`,
						locale
					)
				}
				const banned = rules.bannedWord(key, value, false)
				if (banned) {
					report(
						`"${key}" uses banned vocabulary "${banned}": "${value}"`,
						locale
					)
				}
				const source = keys.source(key)
				const ignore = base.has(key) ? undefined : 'count'
				if (source !== undefined) {
					if (rules.identicalLabel(key, locale, source, value)) {
						report(
							`"${key}" is identical to ${baseLocale}: "${value}" - translate it, or allow the key in rules.identical.allowKeys or its words in rules.identical.sharedWords if it is correct as-is`,
							locale
						)
					}
					if (
						placeholderSet(source, catalog.runtime, ignore) !==
						placeholderSet(value, catalog.runtime, ignore)
					) {
						report(
							`placeholder mismatch on "${key}" (${baseLocale}: "${source}" vs ${locale}: "${value}")`,
							locale
						)
					}
				}
				syntax(locale, key, value)
			}
		}

		if (catalog.sourceRoots?.length) {
			const byNamespace = new Map<string, string[]>()
			for (const key of findUnusedKeys(root, catalog, base.keys())) {
				const dot = key.indexOf('.')
				const namespace = dot === -1 ? key : key.slice(0, dot)
				let list = byNamespace.get(namespace)
				if (!list) {
					list = []
					byNamespace.set(namespace, list)
				}
				list.push(key)
			}
			const scanned = catalog.sourceRoots.join(', ')
			for (const [namespace, keys] of [...byNamespace].sort(([a], [b]) =>
				compareCodeUnits(a, b)
			)) {
				report(
					`${keys.length} unused key(s) under "${namespace}" - nothing in ${scanned} references them: ${keys.join(', ')}`
				)
			}
		}

		if (checkGeneratedTypes && catalog.generatedTypes) {
			const path = join(root, catalog.generatedTypes)
			const expected = generateCatalogTypes(
				catalog,
				baseResult.messages,
				command
			)
			const actual = existsSync(path) ? readFileSync(path, 'utf8') : null
			if (actual !== expected) {
				report(
					`generated types are stale; run ${command} (${relative(process.cwd(), path)})`
				)
			}
		}
	}

	for (const group of config.disjointNamespaces ?? []) {
		const owners = new Map<string, string>()
		const collisions = new Set<string>()
		for (const name of group) {
			for (const namespace of Object.keys(baseByCatalog.get(name) ?? {})) {
				if (owners.has(namespace)) collisions.add(namespace)
				else owners.set(namespace, name)
			}
		}
		if (collisions.size > 0) {
			issues.push({
				catalog: group.join('/'),
				message: `shared top-level namespace(s): ${[...collisions].join(', ')}`
			})
		}
	}

	const runtimes = new Map(
		config.catalogs.map((catalog) => [catalog.name, catalog.runtime])
	)
	const comparable = (catalog: string, value: string) =>
		normalizeTemplate(value, runtimes.get(catalog) ?? 'plain')
	for (const group of config.sameValues ?? []) {
		for (const locale of locales) {
			const first = new Map<string, { catalog: string; value: string }>()
			for (const name of group) {
				const messages = flatByCatalog.get(name)?.get(locale) ?? []
				for (const [key, value] of messages) {
					const seen = first.get(key)
					if (!seen) first.set(key, { catalog: name, value })
					else if (
						comparable(seen.catalog, seen.value) !== comparable(name, value)
					) {
						issues.push({
							catalog: group.join('/'),
							locale,
							message: `"${key}" differs between ${seen.catalog} and ${name} in ${locale}: "${seen.value}" vs "${value}"`
						})
					}
				}
			}
		}
	}

	return issues
}

/**
 * Writes each catalog's `generatedTypes` from its base locale. Returns the
 * written paths, or the issues that stopped generation (nothing is written
 * when any base catalog is invalid).
 */
export function writeCatalogTypes(
	config: I18nConfig,
	options: { root: string }
): { written: string[]; issues: CatalogIssue[] } {
	const outputs: { path: string; contents: string }[] = []
	const issues: CatalogIssue[] = []
	for (const catalog of config.catalogs) {
		if (!catalog.generatedTypes) continue
		const dir = join(options.root, catalog.dir)
		if (!isDirectory(dir)) {
			issues.push({
				catalog: catalog.name,
				message: `catalog directory does not exist: ${catalog.dir}`
			})
			continue
		}
		const parsed = readLocale(dir, catalog.name, config.baseLocale)
		issues.push(...parsed.issues)
		if (!parsed.messages) continue
		outputs.push({
			path: join(options.root, catalog.generatedTypes),
			contents: generateCatalogTypes(
				catalog,
				parsed.messages,
				config.generateCommand
			)
		})
	}
	if (issues.length > 0) return { written: [], issues }
	for (const { path, contents } of outputs) {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, contents)
	}
	return { written: outputs.map(({ path }) => path), issues }
}

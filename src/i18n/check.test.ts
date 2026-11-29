import { afterEach, describe, expect, expectTypeOf, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { generateCatalogTypes, parseMessages } from './catalog'
import {
	type CatalogConfig,
	type ContentRulesConfig,
	defineI18nConfig,
	readLocaleMessages,
	validateCatalogs,
	writeCatalogTypes
} from './check'
import { createContentRules } from './content-rules'

// A cut-down version of a real app's rules: Danish markers, banned loanwords.
const rulesConfig = {
	exemptKeyPrefixes: ['landing.', 'system.'],
	allowCodeShapes: ['Solgt.com'],
	wrongLanguage: {
		markers: ['og', 'til', 'med', 'om', 'dit', 'vi', 'ikke'],
		letters: 'æøåÆØÅ'
	},
	bannedWords: {
		everywhere: ['videnshul', 'videnshuller'],
		translations: ['workflow', 'payload', 'pipeline']
	},
	identical: {
		brands: ['Lullu'],
		allowKeys: { 'deal.sendEmail': ['da', 'nb'] }
	}
} satisfies ContentRulesConfig

const rules = createContentRules(rulesConfig)
const roots: string[] = []

afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true })
})

function fixture(
	en: unknown,
	da: unknown,
	options: {
		extraLocale?: boolean
		widget?: unknown
		/** Files in a scanned source tree, keyed by file name. */
		source?: Record<string, string>
		dynamicKeyPrefixes?: string[]
	} = {}
) {
	const root = mkdtempSync(join(tmpdir(), 'hanzio-i18n-'))
	roots.push(root)
	const catalogs: CatalogConfig[] = [
		{
			name: 'platform',
			dir: 'platform',
			runtime: 'vue-i18n',
			...(options.source ? { sourceRoots: ['src'] } : {}),
			...(options.dynamicKeyPrefixes
				? { dynamicKeyPrefixes: options.dynamicKeyPrefixes }
				: {})
		}
	]
	if (options.source) {
		mkdirSync(join(root, 'src'))
		for (const [name, contents] of Object.entries(options.source)) {
			writeFileSync(join(root, 'src', name), contents)
		}
	}
	mkdirSync(join(root, 'platform'))
	writeFileSync(join(root, 'platform/en.json'), JSON.stringify(en))
	writeFileSync(join(root, 'platform/da.json'), JSON.stringify(da))
	if (options.extraLocale) {
		writeFileSync(join(root, 'platform/fr.json'), JSON.stringify(en))
	}
	if (options.widget) {
		catalogs.push({ name: 'widget', dir: 'widget', runtime: 'vue-i18n' })
		mkdirSync(join(root, 'widget'))
		writeFileSync(join(root, 'widget/en.json'), JSON.stringify(options.widget))
		writeFileSync(join(root, 'widget/da.json'), JSON.stringify(options.widget))
	}
	return validateCatalogs(
		{
			baseLocale: 'en',
			locales: ['en', 'da'],
			catalogs,
			disjointNamespaces: [['platform', 'widget']],
			rules: rulesConfig
		},
		{ root, checkGeneratedTypes: false }
	)
}

const messagesOf = async (issues: ReturnType<typeof fixture>) =>
	(await issues).map((issue) => issue.message)

describe('validateCatalogs', () => {
	test('accepts complete matching catalogs', async () => {
		expect(
			await fixture(
				{ common: { hello: 'Hello {name}' } },
				{ common: { hello: 'Hej {name}' } }
			)
		).toEqual([])
	})

	test('rejects missing, stale, and mismatched placeholder keys', async () => {
		const messages = await messagesOf(
			fixture(
				{ common: { hello: 'Hello {name}', save: 'Save' } },
				{ common: { hello: 'Hej {person}', old: 'Old' } }
			)
		)
		expect(messages.some((m) => m.includes('stale key'))).toBe(true)
		expect(messages.some((m) => m.includes('missing translation'))).toBe(true)
		expect(messages.some((m) => m.includes('placeholder mismatch'))).toBe(true)
	})

	test('rejects unregistered locale files and invalid leaves', async () => {
		const messages = await messagesOf(
			fixture(
				{ common: { count: 1 } },
				{ common: { count: 'En' } },
				{
					extraLocale: true
				}
			)
		)
		expect(messages.some((m) => m.includes('unregistered locale'))).toBe(true)
		expect(messages.some((m) => m.includes('object or string'))).toBe(true)
	})

	test('rejects mojibake and non-normalized Unicode', async () => {
		const messages = await messagesOf(
			fixture(
				{ common: { loading: 'Loading' } },
				{ common: { loading: 'IndlÃ¦ser é' } }
			)
		)
		expect(messages.some((m) => m.includes('mojibake'))).toBe(true)
		expect(messages.some((m) => m.includes('NFC-normalized'))).toBe(true)
	})

	test('does not flag valid French, Portuguese, Romanian or Vietnamese text as mojibake', () => {
		const valid = {
			fr: 'Âge du véhicule',
			pt: 'NÃO confirmar',
			ro: 'ROMÂNIA',
			vi: 'Âm thanh'
		}
		expect(parseMessages(valid, 'app', 'fr').issues).toEqual([])
		// Still catches Windows-1252 and UTF-8 mojibake sequences
		expect(
			parseMessages({ a: 'Ã…r', b: 'â€”', c: '\uFFFD' }, 'app', 'da').issues
		).toHaveLength(3)
	})

	test('parseMessages rejects non-object root values and __proto__ keys', () => {
		for (const bad of ['just a string', [1, 2], null, 42]) {
			const res = parseMessages(bad, 'app', 'en')
			expect(res.messages).toBeUndefined()
			expect('messages' in res).toBe(false)
			expect(res.issues).toEqual([
				{
					catalog: 'app',
					locale: 'en',
					message: '"<root>" must be a JSON object'
				}
			])
		}

		const withProto = JSON.parse('{"__proto__":{"polluted":"yes"},"ok":"Hi"}')
		const parsed = parseMessages(withProto, 'app', 'en')
		expect(parsed.issues).toEqual([
			{
				catalog: 'app',
				locale: 'en',
				message: '"__proto__" has an invalid key segment'
			}
		])
		expect(
			(parsed.messages as Record<string, unknown> | undefined)?.polluted
		).toBeUndefined()
		expect(parsed.messages).toEqual({ ok: 'Hi' })
	})

	test('reports unused keys, keeping template families and dynamic prefixes', async () => {
		const messages = await messagesOf(
			fixture(
				{
					common: { used: 'Used', dead: 'Dead' },
					agents: { fields: { name: 'Name', tone: 'Tone' } },
					entities: { vehicle: { SOLD: 'Sold' } }
				},
				{
					common: { used: 'Brugt', dead: 'Dod' },
					agents: { fields: { name: 'Navn', tone: 'Tone' } },
					entities: { vehicle: { SOLD: 'Solgt' } }
				},
				{
					source: {
						'app.vue': `t('common.used')\nt(\`agents.fields.\${field}\`)\n`
					},
					dynamicKeyPrefixes: ['entities.']
				}
			)
		)
		expect(messages).toEqual([
			'1 unused key(s) under "common" - nothing in src references them: common.dead'
		])
	})

	test('findUnusedKeys handles i18next plurals, hyphens, top-level keys, external generatedTypes, ignored dirs and symlinks', async () => {
		const root = tree({
			'src/locales/en.json': {
				greeting: 'Hello',
				deadTop: 'Dead top',
				'sign-in': { 'submit-btn': 'Submit', stepA: 'Step A', dead: 'Dead' },
				items: {
					cars_one: 'One car',
					cars_other: '{{ count }} cars',
					boats_one: 'One boat',
					boats_other: '{{ count }} boats'
				},
				dogs_one: 'One dog',
				dogs_other: '{{ count }} dogs'
			},
			'src/locales/da.json': {
				greeting: 'Hej',
				deadTop: 'Død top',
				'sign-in': { 'submit-btn': 'Send', stepA: 'Trin A', dead: 'Død' },
				items: {
					cars_one: 'En bil',
					cars_other: '{{count}} biler',
					boats_one: 'En båd',
					boats_other: '{{ count }} både'
				},
				dogs_one: 'En hund',
				dogs_other: '{{ count }} hunde'
			},
			// External generatedTypes file inside sourceRoots must not count as a reference.
			'src/types/i18n.generated.ts':
				"export type T = { 'deadTop': never; 'sign-in.dead': never; 'items.boats': 'count' }",
			// Ignored build output inside sourceRoots must not count as a reference.
			'src/dist/bundle.js': "t('sign-in.dead'); t('deadTop')",
			'src/app.ts': [
				"t('greeting')",
				"t('sign-in.submit-btn')",
				`t(\`sign-in.\${step}\`)`,
				"t('items.cars', { count })",
				"t('dogs', { count })"
			].join('\n')
		})
		// Create a symlink cycle inside sourceRoots to prove collectSourceFiles skips symlinks.
		symlinkSync(join(root, 'src'), join(root, 'src/loop'))

		const issues = await validateCatalogs(
			{
				baseLocale: 'en',
				locales: ['en', 'da'],
				catalogs: [
					{
						name: 'expo',
						dir: 'src/locales/',
						runtime: 'i18next',
						generatedTypes: 'src/types/i18n.generated.ts',
						sourceRoots: ['src']
					}
				]
			},
			{ root, checkGeneratedTypes: false }
		)
		expect(issues.map((i) => i.message)).toEqual([
			'1 unused key(s) under "deadTop" - nothing in src references them: deadTop',
			'2 unused key(s) under "items" - nothing in src references them: items.boats_one, items.boats_other'
		])
	})

	test('checks i18next spaced placeholders for parity', async () => {
		const root = tree({
			'expo/en.json': {
				ok: 'Hi {{ name }}',
				bad: 'Hi {{ name }}'
			},
			'expo/da.json': {
				ok: 'Hej {{name}}',
				bad: 'Hej {{ person }}'
			}
		})
		const issues = await validateCatalogs(
			{
				baseLocale: 'en',
				locales: ['en', 'da'],
				catalogs: [{ name: 'expo', dir: 'expo', runtime: 'i18next' }]
			},
			{ root, checkGeneratedTypes: false }
		)
		expect(issues.map((i) => i.message)).toEqual([
			'placeholder mismatch on "bad" (en: "Hi {{ name }}" vs da: "Hej {{ person }}")'
		])
	})

	// An extraction pass once stored template expressions as translations:
	// "row.name" rendered literally for every row of a list.
	test('rejects values that are source code rather than copy', async () => {
		const issues = await fixture(
			{
				channels: { title: 'row.name' },
				workflow: { handler: 'updateNodeDescription' },
				cars: { alt: 'carTitle(car)' },
				agent: { label: 'FIELD_LABELS[field.name]' },
				ui: { tip: 'tooltip ?? undefined' }
			},
			{
				channels: { title: 'Zeilenname' },
				workflow: { handler: 'updateNodeDescription' },
				cars: { alt: 'carTitle(bil)' },
				agent: { label: 'FIELD_LABELS[felt.navn]' },
				ui: { tip: 'verktøytips ?? udefinert' }
			}
		)
		for (const key of [
			'channels.title',
			'workflow.handler',
			'cars.alt',
			'agent.label',
			'ui.tip'
		]) {
			expect(
				issues.some(
					(i) =>
						i.message.includes(key) &&
						i.message.includes('looks like source code')
				)
			).toBe(true)
		}
		// Shapes that survive machine translation are caught in the locale too.
		expect(
			issues.some(
				(i) => i.locale === 'da' && i.message.includes('carTitle(bil)')
			)
		).toBe(true)
		expect(
			issues.some((i) => i.locale === 'da' && i.message.includes('udefinert'))
		).toBe(true)
	})

	test('accepts real copy that superficially resembles code', async () => {
		expect(
			await fixture(
				{
					brand: { partner: 'Solgt.com' },
					common: { perMonth: '{count} mo.', cancel: 'Cancel' },
					cars: { status: 'In transit', vin: 'VIN' },
					support: { seen: 'Seen {time}', using: 'Using {tool}…' }
				},
				{
					brand: { partner: 'Solgt.com' },
					common: { perMonth: '{count} mdr.', cancel: 'Annuller' },
					cars: { status: 'På vej', vin: 'VIN' },
					support: { seen: 'Set {time}', using: 'Bruger {tool}…' }
				}
			)
		).toEqual([])
	})

	test('rejects copy in another language committed to the base catalog', async () => {
		const issues = await fixture(
			{ consent: { title: 'Vi værner om dit privatliv' } },
			{ consent: { title: 'Vi værner om dit privatliv' } }
		)
		expect(
			issues.some((i) => i.locale === 'en' && i.message.includes('is not en'))
		).toBe(true)
	})

	test('allows an English sentence containing a Scandinavian proper noun', async () => {
		expect(
			await fixture(
				{ landing: { quote: 'Søren Dahl - wrote Saturday at 8:18 p.m.' } },
				{ landing: { quote: 'Søren Dahl - skrev lørdag klokken 20.18' } }
			)
		).toEqual([])
	})

	test('rejects vue-i18n syntax that strictMessage compiles reject', async () => {
		const messages = await messagesOf(
			fixture(
				{
					support: {
						fixture: '{ "inventory": { ... } }',
						html: 'Click <b>here</b>'
					}
				},
				{
					support: {
						fixture: '{ "inventory": { ... } }',
						html: 'Klik <b>her</b>'
					}
				}
			)
		)
		expect(
			messages.some(
				(m) => m.includes('fixture') && m.includes('not valid vue-i18n syntax')
			)
		).toBe(true)
		expect(
			messages.some((m) => m.includes('html') && m.includes('contains HTML'))
		).toBe(true)
	})

	test('rejects catalogs merged into one runtime that share a namespace', async () => {
		const messages = await messagesOf(
			fixture(
				{ common: { save: 'Save' } },
				{ common: { save: 'Gem' } },
				{
					widget: { common: { send: 'Send' } }
				}
			)
		)
		expect(messages).toContain('shared top-level namespace(s): common')
	})

	test('reports a label identical to its source', async () => {
		expect(
			await messagesOf(
				fixture(
					{ dialogs: { submit: 'Resolve gap' } },
					{ dialogs: { submit: 'Resolve gap' } }
				)
			)
		).toEqual([expect.stringContaining('"dialogs.submit" is identical to en')])
	})
})

/** A temp root holding `files`, keyed by path; objects are written as JSON. */
function tree(files: Record<string, unknown>) {
	const root = mkdtempSync(join(tmpdir(), 'hanzio-i18n-'))
	roots.push(root)
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true })
		writeFileSync(
			join(root, path),
			typeof contents === 'string' ? contents : JSON.stringify(contents)
		)
	}
	return root
}

describe('area folders', () => {
	const config = {
		baseLocale: 'en',
		locales: ['en', 'da'],
		catalogs: [
			{
				name: 'platform',
				dir: 'src/locales',
				runtime: 'plain',
				generatedTypes: 'src/locales/i18n.generated.ts',
				sourceRoots: ['src']
			}
		]
	} as const

	test('merges each area file under its camelCased name', async () => {
		const root = tree({
			'src/locales/en/vault-io.json': { title: 'Import {name}' },
			'src/locales/en/settings.json': { save: 'Save', dead: 'Dead' },
			'src/locales/en/index.ts': "import settings from './settings.json'",
			'src/locales/da/vault-io.json': { title: 'Importer {name}' },
			'src/locales/da/settings.json': { save: 'Gem', dead: 'Død' },
			// The catalog folder names every key; it must not count as a use.
			'src/locales/keys.ts': "t('settings.dead')",
			'src/app.ts': "t('vaultIo.title')\nt('settings.save')"
		})
		const { written, issues } = writeCatalogTypes(config, { root })
		expect(issues).toEqual([])
		expect(readFileSync(written[0]!, 'utf8')).toContain(
			"\t'vaultIo.title': 'name'"
		)
		expect(await validateCatalogs(config, { root })).toEqual([
			{
				catalog: 'platform',
				message:
					'1 unused key(s) under "settings" - nothing in src references them: settings.dead'
			}
		])
	})

	test('readLocaleMessages reads a locale as the check does', () => {
		const root = tree({
			'src/locales/en/vault-io.json': { title: 'Import {name}' },
			'src/locales/en/settings.json': { save: 'Save' },
			'src/locales/da.json': '{"save":'
		})
		const [catalog] = config.catalogs
		expect(readLocaleMessages(catalog, 'en', { root })).toEqual({
			messages: {
				settings: { save: 'Save' },
				vaultIo: { title: 'Import {name}' }
			},
			issues: []
		})
		const broken = readLocaleMessages(catalog, 'da', { root })
		expect(broken.messages).toBeUndefined()
		expect(broken.issues).toEqual([
			{
				catalog: 'platform',
				locale: 'da',
				message: expect.stringContaining('invalid JSON')
			}
		])
		expect(readLocaleMessages(catalog, 'nb', { root }).issues).toEqual([
			{
				catalog: 'platform',
				locale: 'nb',
				message: 'missing locale file: nb.json'
			}
		])
	})

	test('counts locale folders as locale files', async () => {
		const root = tree({
			'src/locales/en/settings.json': { save: 'Save' },
			'src/locales/fr/settings.json': { save: 'Enregistrer' }
		})
		expect(
			await messagesOf(
				validateCatalogs(config, { root, checkGeneratedTypes: false })
			)
		).toEqual([
			'missing locale file(s): da',
			'unregistered locale file(s): fr',
			'1 unused key(s) under "settings" - nothing in src references them: settings.save'
		])
	})

	test('reports a missing area file, invalid JSON and clashing names', async () => {
		const root = tree({
			'src/locales/en/settings.json': { save: 'Save' },
			'src/locales/en/vault-io.json': { title: 'Import' },
			'src/locales/en/vault_io.json': { other: 'Other' },
			'src/locales/da/vault-io.json': '{ "title": ',
			'src/app.ts': "t('settings.save')\nt('vaultIo.title')"
		})
		const issues = await validateCatalogs(config, {
			root,
			checkGeneratedTypes: false
		})
		expect(
			issues.map(({ locale, message }) => `${locale}: ${message}`)
		).toEqual([
			'en: area files en/vault-io.json and en/vault_io.json both map to namespace "vaultIo"',
			expect.stringMatching(/^da: invalid JSON in da\/vault-io\.json - /),
			'da: missing area file(s): da/settings.json, da/vault_io.json',
			'da: missing translation key(s): settings.save, vaultIo.title'
		])
	})
})

describe('sameValues', () => {
	// Every locale reuses the same copy, so keep only this rule's issues.
	async function check(platform: unknown, expo: unknown) {
		const root = tree({
			'platform/en.json': platform,
			'platform/da.json': platform,
			'expo/en.json': expo,
			'expo/da.json': expo
		})
		return await validateCatalogs(
			{
				baseLocale: 'en',
				locales: ['en', 'da'],
				catalogs: [
					{ name: 'platform', dir: 'platform', runtime: 'vue-i18n' },
					{ name: 'expo', dir: 'expo', runtime: 'i18next' }
				],
				sameValues: [['platform', 'expo']]
			},
			{ root, checkGeneratedTypes: false }
		).then((issues) =>
			issues.filter((issue) => issue.catalog === 'platform/expo')
		)
	}

	test('reports a shared key whose text differs, per locale', async () => {
		const issues = await check(
			{ support: { defaultAgent: 'The default assistant', own: 'Platform' } },
			{ support: { defaultAgent: 'The default agent', other: 'Expo' } }
		)
		expect(issues).toEqual(
			['da', 'en'].map((locale) => ({
				catalog: 'platform/expo',
				locale,
				message: `"support.defaultAgent" differs between platform and expo in ${locale}: "The default assistant" vs "The default agent"`
			}))
		)
	})

	test("reads i18next's {{name}} as {name} and compares plural keys as they are", async () => {
		expect(
			await check(
				{ greeting: 'Hi {name}', cars_one: 'One car' },
				{ greeting: 'Hi {{ name }}', cars_one: 'One car', cars_other: 'Cars' }
			)
		).toEqual([])
	})
})

describe('i18next plurals', () => {
	const check = (files: Record<string, unknown>, locales: string[]) =>
		validateCatalogs(
			{
				baseLocale: 'en',
				locales,
				catalogs: [{ name: 'expo', dir: 'expo', runtime: 'i18next' }]
			},
			{ root: tree(files), checkGeneratedTypes: false }
		).then((issues) =>
			issues.map((issue) => `${issue.locale ?? '-'}: ${issue.message}`)
		)
	const en = {
		cars_one: 'One car',
		cars_other: '{{ count }} cars',
		title: 'Cars'
	}

	test("accepts each locale's own CLDR plural forms", async () => {
		expect(
			await check(
				{
					'expo/en.json': en,
					'expo/pl.json': {
						cars_one: 'Jeden samochód',
						cars_few: '{{ count }} samochody',
						cars_many: '{{ count }} samochodów',
						cars_other: '{{ count }} samochodu',
						title: 'Samochody'
					},
					'expo/ja.json': { cars_other: '{{ count }}台', title: '車' },
					'expo/da.json': {
						cars_zero: 'Ingen biler',
						cars_one: 'En bil',
						cars_other: '{{ count }} biler',
						title: 'Biler'
					}
				},
				['en', 'pl', 'ja', 'da']
			)
		).toEqual([])
	})

	test('flags forms the locale does not use, missing forms it does, and placeholders', async () => {
		expect(
			await check(
				{
					'expo/en.json': { ...en, dogs_one: 'One dog' },
					'expo/da.json': {
						cars_few: '{{ count }} biler',
						cars_other: '{{ n }} biler',
						dogs_one: 'En hund',
						title_one: 'Bil'
					},
					'expo/ja.json': {
						cars_one: '1台',
						cars_two: '{{ count }}台',
						dogs_other: '{{ count }}匹',
						title: '車'
					}
				},
				['en', 'da', 'ja']
			)
		).toEqual([
			'en: plural key(s) without an _other form: dogs',
			'da: stale key(s) not in en.json: cars_few, title_one',
			'da: missing translation key(s): cars_one, title',
			'da: placeholder mismatch on "cars_other" (en: "{{ count }} cars" vs da: "{{ n }} biler")',
			'ja: stale key(s) not in en.json: cars_two',
			'ja: missing translation key(s): cars_other'
		])
	})

	test('compares a form the base lacks against its _other text', async () => {
		expect(
			await check(
				{
					'expo/en.json': {
						cars_one: 'One car for {{ name }}',
						cars_other: '{{ count }} cars for {{ name }}'
					},
					'expo/pl.json': {
						cars_one: 'Jeden samochód dla {{ name }}',
						cars_few: '{{ count }} samochody',
						cars_many: '{{ count }} samochodów dla {{ name }}',
						cars_other: '{{ count }} samochodu dla {{ name }}'
					}
				},
				['en', 'pl']
			)
		).toEqual([
			'pl: placeholder mismatch on "cars_few" (en: "{{ count }} cars for {{ name }}" vs pl: "{{ count }} samochody")'
		])
	})

	test('vue-i18n catalogs keep exact key parity', async () => {
		const issues = await validateCatalogs(
			{
				baseLocale: 'en',
				locales: ['en', 'pl'],
				catalogs: [{ name: 'web', dir: 'web', runtime: 'vue-i18n' }]
			},
			{
				root: tree({
					'web/en.json': { cars_one: 'One car', cars_other: 'Cars' },
					'web/pl.json': {
						cars_one: 'Samochód',
						cars_few: 'Samochody',
						cars_other: 'Samochodu'
					}
				}),
				checkGeneratedTypes: false
			}
		)
		expect(issues.map((issue) => issue.message)).toEqual([
			'stale key(s) not in en.json: cars_few'
		])
	})
})

describe('generated types', () => {
	test('sort keys by code unit, not by locale collation', () => {
		const generated = generateCatalogTypes(
			{ runtime: 'plain' },
			{ b: 'b', B: 'B', a: 'a', ä: 'ä', A: 'A', _x: '_' }
		)
		const keys = generated
			.split('\n')
			.filter((line) => line.startsWith('\t'))
			.map((line) => line.slice(1, line.indexOf(':')))
		expect(keys).toEqual(["'A'", "'B'", "'_x'", "'a'", "'b'", "'ä'"])
	})

	test('include placeholders and runtime plural counts', () => {
		expect(
			generateCatalogTypes(
				{ runtime: 'vue-i18n', generatedTypeName: 'WidgetParams' },
				{
					items: {
						count: 'No items | One item for {name} | {count} items for {name}'
					}
				}
			)
		).toContain("'items.count': 'count' | 'name'")
		expect(
			generateCatalogTypes(
				{ runtime: 'i18next' },
				{
					items: {
						vehicle_one: '{{ name }} has one vehicle',
						vehicle_other: '{{ name }} has vehicles'
					},
					greeting: 'Hi {{ user }}'
				}
			)
		).toContain("'items.vehicle': 'count' | 'name'")
		expect(
			generateCatalogTypes(
				{ runtime: 'i18next' },
				{ greeting: 'Hi {{ user }}' }
			)
		).toContain("'greeting': 'user'")
	})

	test('does not treat escaped vue-i18n pipes as plurals and escapes newlines in keys', () => {
		const generated = generateCatalogTypes(
			{ runtime: 'vue-i18n' },
			{
				nav: {
					escapedLiteral: "Home {'|'} Settings",
					escapedBackslash: 'A \\| B',
					realPlural: "{'|'} | {'||'}"
				},
				'line1\nline2\r\u2028\u2029': 'Hi'
			}
		)
		expect(generated).toContain("\t'nav.escapedLiteral': never")
		expect(generated).toContain("\t'nav.escapedBackslash': never")
		expect(generated).toContain("\t'nav.realPlural': 'count'")
		expect(generated).toContain("\t'line1\\nline2\\r\\u2028\\u2029': never")
	})

	test('writeCatalogTypes reports missing dirs, missing files, and empty locale dirs without overwriting', () => {
		const root = tree({
			'existing/out.ts': '// keep me'
		})
		mkdirSync(join(root, 'empty-dir/en'), { recursive: true })
		mkdirSync(join(root, 'no-base'), { recursive: true })

		const missingDir = writeCatalogTypes(
			{
				baseLocale: 'en',
				locales: ['en'],
				catalogs: [
					{
						name: 'a',
						dir: 'does-not-exist',
						runtime: 'plain',
						generatedTypes: 'existing/out.ts'
					}
				]
			},
			{ root }
		)
		expect(missingDir.written).toEqual([])
		expect(missingDir.issues[0]?.message).toContain(
			'catalog directory does not exist'
		)

		const missingFile = writeCatalogTypes(
			{
				baseLocale: 'en',
				locales: ['en'],
				catalogs: [
					{
						name: 'b',
						dir: 'no-base',
						runtime: 'plain',
						generatedTypes: 'existing/out.ts'
					}
				]
			},
			{ root }
		)
		expect(missingFile.written).toEqual([])
		expect(missingFile.issues[0]?.message).toContain('missing locale file')
		expect(missingFile.issues[0]?.message).not.toContain('invalid JSON')

		const emptyFolder = writeCatalogTypes(
			{
				baseLocale: 'en',
				locales: ['en'],
				catalogs: [
					{
						name: 'c',
						dir: 'empty-dir',
						runtime: 'plain',
						generatedTypes: 'existing/out.ts'
					}
				]
			},
			{ root }
		)
		expect(emptyFolder.written).toEqual([])
		expect(emptyFolder.issues[0]?.message).toContain('contains no .json files')
		expect(readFileSync(join(root, 'existing/out.ts'), 'utf8')).toBe(
			'// keep me'
		)
	})

	test('writeCatalogTypes writes what the check expects', async () => {
		const root = mkdtempSync(join(tmpdir(), 'hanzio-i18n-'))
		roots.push(root)
		mkdirSync(join(root, 'locales'))
		writeFileSync(join(root, 'locales/en.json'), '{"hi":"Hi {name}"}')
		const config = {
			baseLocale: 'en',
			locales: ['en'],
			catalogs: [
				{
					name: 'app',
					dir: 'locales',
					runtime: 'plain',
					generatedTypes: 'locales/i18n.generated.ts',
					generatedTypeName: 'AppParams'
				}
			]
		} as const
		const generated = join(root, 'locales/i18n.generated.ts')
		expect(await validateCatalogs(config, { root })).toEqual([
			{
				catalog: 'app',
				message: `generated types are stale; run hanzio-i18n generate (${relative(process.cwd(), generated)})`
			}
		])
		const { written } = writeCatalogTypes(config, { root })
		expect(written).toEqual([join(root, 'locales/i18n.generated.ts')])
		expect(readFileSync(written[0]!, 'utf8')).toContain("\t'hi': 'name'")
		expect(await validateCatalogs(config, { root })).toEqual([])
	})

	test('generateCommand names the script that wraps the bin', async () => {
		const root = tree({ 'locales/en.json': '{"hi":"Hi"}' })
		const config = {
			baseLocale: 'en',
			locales: ['en'],
			generateCommand: 'bun i18n:generate',
			catalogs: [
				{
					name: 'app',
					dir: 'locales',
					runtime: 'plain',
					generatedTypes: 'locales/i18n.generated.ts'
				}
			]
		} as const
		const [stale] = await validateCatalogs(config, { root })
		expect(stale?.message).toStartWith(
			'generated types are stale; run bun i18n:generate ('
		)
		const { written } = writeCatalogTypes(config, { root })
		expect(readFileSync(written[0]!, 'utf8')).toContain(
			' * Generated by `bun i18n:generate` from the base catalog.'
		)
		expect(await validateCatalogs(config, { root })).toEqual([])
	})

	test('the stale message names the file relative to the working directory', async () => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), 'hanzio-i18n-')))
		roots.push(repo)
		mkdirSync(join(repo, 'locales'))
		mkdirSync(join(repo, 'scripts/i18n'), { recursive: true })
		writeFileSync(join(repo, 'locales/en.json'), '{"hi":"Hi"}')
		const cwd = process.cwd()
		process.chdir(repo)
		try {
			const issues = await validateCatalogs(
				{
					baseLocale: 'en',
					locales: ['en'],
					catalogs: [
						{
							name: 'app',
							dir: '../../locales',
							runtime: 'plain',
							generatedTypes: '../../locales/i18n.generated.ts'
						}
					]
				},
				{ root: join(repo, 'scripts/i18n') }
			)
			expect(issues.map((issue) => issue.message)).toEqual([
				'generated types are stale; run hanzio-i18n generate (locales/i18n.generated.ts)'
			])
		} finally {
			process.chdir(cwd)
		}
	})
})

describe('banned vocabulary', () => {
	test('rejects a banned word in a translation, not in the base', () => {
		expect(
			rules.bannedWord('automations.empty', 'Ingen workflows endnu', false)
		).toBe('workflows')
		expect(
			rules.bannedWord('automations.empty', 'No workflows yet', true)
		).toBeNull()
	})

	test('does not read a {pipeline} placeholder as the word', () => {
		expect(rules.bannedWord('deals.status', '{pipeline}', false)).toBeNull()
	})

	test('exempts configured key prefixes', () => {
		expect(
			rules.bannedWord('system.worker.payload', 'Payload', false)
		).toBeNull()
		expect(
			rules.bannedWord('landing.foo', 'Videnshul fundet', false)
		).toBeNull()
	})

	test('bans `everywhere` words in the base too', () => {
		expect(rules.bannedWord('gaps.title', 'Videnshuller', true)).toBe(
			'Videnshuller'
		)
	})

	test('matches Unicode words and boundaries in wrongLanguage and bannedWords', () => {
		const unicodeRules = createContentRules({
			wrongLanguage: {
				markers: ['på', 'är', 'für', 'og'],
				letters: 'æøåäöüÆØÅÄÖÜ'
			},
			bannedWords: {
				everywhere: ['naïve', 'køb']
			},
			identical: {
				brands: ['Café']
			}
		})
		expect(unicodeRules.wrongLanguage('k', 'Klik på knappen')).toBe('på')
		expect(unicodeRules.wrongLanguage('k', 'Det är bra')).toBe('är')
		expect(unicodeRules.wrongLanguage('k', 'Das ist für dich')).toBe('für')
		// Does not match inside another word or inside placeholders
		expect(unicodeRules.wrongLanguage('k', 'spå')).toBeNull()
		expect(unicodeRules.wrongLanguage('k', 'Click {på} and {og}')).toBeNull()
		// Banned Unicode words with suffixes
		expect(unicodeRules.bannedWord('k', 'A naïve plan', true)).toBe('naïve')
		expect(unicodeRules.bannedWord('k', 'Ny køber fundet', true)).toBe('køber')
		expect(unicodeRules.bannedWord('k', 'skøb', true)).toBeNull()
		// Unicode brand boundary
		expect(
			unicodeRules.identicalLabel('k', 'da', 'Café Noir', 'Café Noir')
		).toBe(false)
	})
})

describe('identical labels', () => {
	test('flags a short label shipped untranslated', () => {
		expect(
			rules.identicalLabel('doc.label', 'da', 'Document name', 'Document name')
		).toBe(true)
		expect(
			rules.identicalLabel('doc.label', 'da', 'Document name', 'Dokumentnavn')
		).toBe(false)
	})

	test('flags untranslated labels that contain placeholders', () => {
		expect(
			rules.identicalLabel(
				'items.delete',
				'da',
				'Delete {count} items',
				'Delete {count} items'
			)
		).toBe(true)
		expect(
			rules.identicalLabel(
				'status.count',
				'da',
				'Status {count}',
				'Status {count}'
			)
		).toBe(false)
		expect(
			rules.identicalLabel('pair', 'da', '{name}: {value}', '{name}: {value}')
		).toBe(false)
	})

	test('flags a whole sentence shipped untranslated', () => {
		const text = 'A customer is waiting for a human reply.'
		expect(rules.identicalLabel('handover', 'da', text, text)).toBe(true)
	})

	test('ignores single words, brands, company names, URLs and selectors', () => {
		expect(rules.identicalLabel('status', 'da', 'Status', 'Status')).toBe(false)
		expect(rules.identicalLabel('label', 'da', 'Lullu AI', 'Lullu AI')).toBe(
			false
		)
		expect(
			rules.identicalLabel('org', 'da', 'Hansen Biler A/S', 'Hansen Biler A/S')
		).toBe(false)
		expect(
			rules.identicalLabel(
				'site',
				'da',
				'https://example.com',
				'https://example.com'
			)
		).toBe(false)
		expect(
			rules.identicalLabel(
				'selector',
				'da',
				'.vehicle-sidebar',
				'.vehicle-sidebar'
			)
		).toBe(false)
	})

	test('skipNonProse: false checks the words around a link, path or email', () => {
		const checked = createContentRules({ identical: { skipNonProse: false } })
		const sentence = 'Book your session at lasauna.dk today'
		expect(rules.identicalLabel('k', 'da', sentence, sentence)).toBe(false)
		expect(checked.identicalLabel('k', 'da', sentence, sentence)).toBe(true)
		const path = 'Open /settings/billing to pay'
		expect(checked.identicalLabel('k', 'da', path, path)).toBe(true)
		// Nothing but the link and one word is left: still not a sentence.
		for (const value of [
			'https://example.com',
			'support@example.com',
			'.vehicle-sidebar',
			'Visit example.com'
		]) {
			expect(checked.identicalLabel('k', 'da', value, value)).toBe(false)
		}
	})

	test('skipNonAscii: false checks values with non-ASCII letters', () => {
		const checked = createContentRules({ identical: { skipNonAscii: false } })
		const value = 'Vælg en dato'
		expect(rules.identicalLabel('k', 'en', value, value)).toBe(false)
		expect(checked.identicalLabel('k', 'en', value, value)).toBe(true)
	})

	test('strict counts single words unless every word is shared', () => {
		const strict = createContentRules({
			identical: {
				strict: true,
				sharedWords: ['La', 'Sauna', 'Status', 'Team']
			}
		})
		expect(rules.identicalLabel('k', 'da', 'Save', 'Save')).toBe(false)
		expect(strict.identicalLabel('k', 'da', 'Save', 'Save')).toBe(true)
		expect(strict.identicalLabel('k', 'da', 'Status', 'Status')).toBe(false)
		expect(strict.identicalLabel('k', 'da', 'status', 'status')).toBe(false)
		expect(
			strict.identicalLabel('k', 'da', 'La Sauna Team', 'La Sauna Team')
		).toBe(false)
		expect(
			strict.identicalLabel('k', 'da', 'Status {count}', 'Status {count}')
		).toBe(false)
		expect(
			strict.identicalLabel('k', 'da', '{kind} · {place}', '{kind} · {place}')
		).toBe(false)
		expect(strict.identicalLabel('k', 'da', 'Team plan', 'Team plan')).toBe(
			true
		)
	})

	test('sharedWords outside strict lets labels made only of them through', () => {
		const shared = createContentRules({
			identical: { sharedWords: ['Status', 'Video'] }
		})
		expect(
			shared.identicalLabel('k', 'da', 'Status Video', 'Status Video')
		).toBe(false)
		expect(
			shared.identicalLabel('k', 'da', 'Status update', 'Status update')
		).toBe(true)
		expect(shared.identicalLabel('k', 'da', 'Save', 'Save')).toBe(false)
	})

	test('an allowed key is only accepted in its locales', () => {
		expect(
			rules.identicalLabel('deal.sendEmail', 'da', 'Send email', 'Send email')
		).toBe(false)
		expect(
			rules.identicalLabel('deal.sendEmail', 'de', 'Send email', 'Send email')
		).toBe(true)
	})
})

test('defineI18nConfig only accepts declared locales and catalogs', () => {
	const config = defineI18nConfig({
		baseLocale: 'en',
		locales: ['en', 'da'],
		catalogs: [
			{ name: 'platform', dir: 'a', runtime: 'vue-i18n' },
			{ name: 'widget', dir: 'b', runtime: 'vue-i18n' }
		],
		disjointNamespaces: [['platform', 'widget']],
		sameValues: [['platform', 'widget']],
		rules: { identical: { allowKeys: { 'common.send': ['da'] } } }
	})
	expectTypeOf(config.locales).toEqualTypeOf<readonly ('en' | 'da')[]>()

	function typeAssertions() {
		defineI18nConfig({
			// @ts-expect-error not a declared locale
			baseLocale: 'de',
			locales: ['en', 'da'],
			catalogs: []
		})
		defineI18nConfig({
			baseLocale: 'en',
			locales: ['en'],
			catalogs: [{ name: 'platform', dir: 'a', runtime: 'plain' }],
			// @ts-expect-error not a declared catalog
			disjointNamespaces: [['platform', 'widgte']]
		})
		defineI18nConfig({
			baseLocale: 'en',
			locales: ['en'],
			catalogs: [{ name: 'platform', dir: 'a', runtime: 'plain' }],
			// @ts-expect-error not a declared catalog
			sameValues: [['platform', 'expo']]
		})
		defineI18nConfig({
			baseLocale: 'en',
			locales: ['en', 'da'],
			catalogs: [],
			// @ts-expect-error not a declared locale
			rules: { identical: { allowKeys: { 'common.send': ['nb'] } } }
		})
	}
	expectTypeOf(typeAssertions).toBeFunction()
})

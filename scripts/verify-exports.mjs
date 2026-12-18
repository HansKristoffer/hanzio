import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Import every documented subpath from the packed tarball in plain Node, so
// the exports map, the built files and the README can't drift apart.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const temporary = await mkdtemp(join(tmpdir(), 'hanzio-exports-'))

const expectedExports = {
	hanzio: [
		'chunkArray',
		'typedSwitch',
		'typedSwitchGroup',
		'tryCatch',
		'cacheFunction',
		'buildUrl',
		'getErrorMessage',
		'must',
		'isRecord',
		'typedKeys',
		'debounce',
		'createEmitter',
		'truncate',
		'anySignal',
		'contrastText',
		'createTaskPool',
		'escapeHtml',
		'toJsonValue',
		'groupByMap',
		'countByMap',
		'sum',
		'typedKeysNonEmpty',
		'defineRegistry',
		'indexRegistry',
		'assertPairedRegistry',
		'deepFreeze'
	],
	'hanzio/zod': [
		'createZId',
		'zodToTypeString',
		'zOptionalE164',
		'zRegistryUnion',
		'findSchemaFallbacks',
		'zVersioned',
		'defineErrorCatalog',
		'safeZodIssues'
	],
	'hanzio/api-wrapper': [
		'createApiClient',
		'isHttpResponseError',
		'classifyApiWrite'
	],
	'hanzio/api-wrapper/testing': ['createMockFetch', 'jsonResponse'],
	'hanzio/api-wrapper/dev': [
		'createApiProbe',
		'inferZodSchema',
		'inferZodSchemaFromSamples',
		'inspectMiddleware'
	],
	'hanzio/api-wrapper/connection-auth': [
		'ConnectionAuthCache',
		'connectionAuthMiddleware'
	],
	'hanzio/jwt': ['jwtSign', 'jwtVerify', 'jwtDecodePayload'],
	'hanzio/sitemap': ['getDomainSitemap'],
	'hanzio/p-queue': ['default', 'PQueue'],
	'hanzio/cool-console-log': ['createCoolLogger', 'colorize'],
	'hanzio/format': ['formatDuration', 'formatBytes', 'formatCappedCount', 'formatPrice', 'EM_DASH'],
	'hanzio/format/phone': ['formatPhone'],
	'hanzio/crypto': ['safeEqual', 'hmacSign', 'createSealer', 'randomToken', 'randomHex'],
	'hanzio/crypto/node': ['createSealerSync', 'SealerError', 'sha256HexSync', 'hmacSignSync'],
	'hanzio/storage': ['createStorageItem', 'createAsyncStorageItem', 'rawStringCodec'],
	'hanzio/i18n': ['interpolate', 'extractPlaceholders', 'createTranslator', 'defineLocales', 'typedTranslate'],
	'hanzio/i18n/vue': ['createVueI18n'],
	'hanzio/i18n/i18next': ['initI18next'],
	'hanzio/i18n/vite': ['localeCatalogReloadPlugin'],
	'hanzio/i18n/check': ['defineI18nConfig', 'validateCatalogs', 'writeCatalogTypes', 'readLocaleMessages'],
	'hanzio/iso': ['countryNames', 'currencyNames', 'languageNames', 'countryFlag'],
	'hanzio/secrets': ['secret', 'defineSecretSpec', 'defineSecretSet', 'createSecretSet', 'listInfisicalSecretKeys', 'processEnvLoader'],
	'hanzio/secrets/check': ['defineSecretsConfig', 'checkSecretSets'],
	'hanzio/secrets/vite': ['viteSecretSetPlugin', 'getViteDefine', 'readPublicConfig', 'secret', 'defineSecretSpec'],
	'hanzio/secrets/worker': ['defineSecretSet', 'createSecretSet', 'readPublicConfig', 'cloudflareWorkerEnvLoader', 'secret', 'defineSecretSpec'],
	'hanzio/redis': ['createManagedRedis', 'createRedisConcurrencyLimit', 'createLuaScript', 'RedisUnavailableError'],
	'hanzio/http': ['withSseKeepAlive', 'createSseKeepAliveTransform'],
	'hanzio/cli': ['defineCli', 'defineCommand', 'CliError', 'CliUsageError', 'scriptInput'],
	'hanzio/testing': [
		'ModuleMocker',
		'createPrismaMock',
		'connectionAuthContract',
		'installWindowShim',
		'noopLogger',
		'mockCallArg',
		'createTestStorage',
		'seededRandom',
		'roundTripFailures',
		'assertJsonSchemaSafe',
		'forEachRegistered',
		'transitionGraphProblems'
	]
}

// Runs an ESM snippet from inside the temporary project and returns stdout.
const run = (code) =>
	execFileSync(process.execPath, ['--input-type=module', '-e', code], {
		cwd: temporary,
		encoding: 'utf8'
	})

try {
	const packed = JSON.parse(
		execFileSync(
			'npm',
			['pack', '--json', '--ignore-scripts', '--pack-destination', temporary],
			{ cwd: root, encoding: 'utf8' }
		)
	)[0]
	const modules = join(temporary, 'node_modules')
	await mkdir(modules)
	execFileSync('tar', ['-xzf', join(temporary, packed.filename), '-C', temporary])
	await symlink(join(temporary, 'package'), join(modules, 'hanzio'), 'dir')

	const pkg = JSON.parse(
		await readFile(join(temporary, 'package/package.json'), 'utf8')
	)
	const documented = Object.keys(expectedExports).map((name) =>
		name === 'hanzio' ? '.' : `.${name.slice('hanzio'.length)}`
	)
	assert.deepEqual(Object.keys(pkg.exports).sort(), documented.sort())

	// The README imports table lists every subpath, and nothing else.
	const readme = await readFile(join(root, 'README.md'), 'utf8')
	const tabled = [...readme.matchAll(/^\| `(hanzio\/[^`]+)` \|/gm)].map(
		([, name]) => name
	)
	assert.deepEqual(
		tabled.sort(),
		Object.keys(expectedExports)
			.filter((name) => name !== 'hanzio')
			.sort(),
		'README imports table must list exactly the package subpaths'
	)

	for (const [subpath, conditions] of Object.entries(pkg.exports)) {
		for (const file of new Set(Object.values(conditions))) {
			await access(join(temporary, 'package', file)).catch(() => {
				throw new Error(`${subpath} points at missing file ${file}`)
			})
		}
	}

	// The root entry must load without the zod peer dependency installed.
	const rootKeys = JSON.parse(
		run(`console.log(JSON.stringify(Object.keys(await import('hanzio'))))`)
	)
	for (const name of expectedExports.hanzio) {
		assert.ok(rootKeys.includes(name), `hanzio is missing ${name}`)
	}
	assert.ok(
		!rootKeys.includes('createApiClient'),
		'hanzio root must not re-export subpath-only modules'
	)

	// hanzio/testing must load and run in Node with zero optional peers (including zod) installed.
	const testingKeys = JSON.parse(
		run(`
			const testing = await import('hanzio/testing')
			const rand = testing.seededRandom(42)
			if (rand() !== testing.seededRandom(42)()) throw new Error('seededRandom not deterministic')
			const problems = testing.transitionGraphProblems({ initial: 'a', transitions: { a: ['b'], b: [] }, terminal: ['b'] })
			if (problems.length !== 0) throw new Error('unexpected transitionGraphProblems')
			console.log(JSON.stringify(Object.keys(testing)))
		`)
	)
	for (const name of expectedExports['hanzio/testing']) {
		assert.ok(testingKeys.includes(name), `hanzio/testing is missing ${name}`)
	}

	// Optional peers, for the subpaths that load them.
	for (const peer of Object.keys(pkg.peerDependencies)) {
		await mkdir(dirname(join(modules, peer)), { recursive: true })
		await symlink(join(root, 'node_modules', peer), join(modules, peer), 'dir')
	}
	for (const [specifier, names] of Object.entries(expectedExports)) {
		const keys = JSON.parse(
			run(
				`console.log(JSON.stringify(Object.keys(await import(${JSON.stringify(specifier)}))))`
			)
		)
		for (const name of names) {
			assert.ok(keys.includes(name), `${specifier} is missing ${name}`)
		}
	}

	console.log(`Verified ${documented.length} package exports`)
} finally {
	await rm(temporary, { recursive: true, force: true })
}

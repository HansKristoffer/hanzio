import { describe, expect, mock, test } from 'bun:test'
import { z } from 'zod'
import {
	createSecretSet,
	defineSecretSet,
	defineSecretSpec,
	secret,
	type SecretSetLoader
} from './core'
import { withSecretDeadline } from './deadline'
import { resolveSecretEnvironment } from './environment'
import { SecretLoadError } from './errors'
import { processEnvLoader } from './loaders'
import { getViteDefine } from './vite'
import { cloudflareWorkerEnvLoader } from './worker-loader'

const quiet = { logger: false as const }

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((done) => {
		resolve = done
	})

	return { promise, resolve }
}

describe('secret ownership and reload', () => {
	test('loads keys that also exist on Object.prototype', async () => {
		const set = await defineSecretSet(['constructor', 'toString'], {
			...quiet,
			loader: async () => ({
				constructor: 'constructor-value',
				toString: 'string-value'
			})
		})

		expect(set.values()).toEqual({
			constructor: 'constructor-value',
			toString: 'string-value'
		})
	})

	test('preserves original environment values on reload', async () => {
		const env = { A: 'local' }
		const loader = mock(processEnvLoader)
		const set = await defineSecretSet(['A'], { ...quiet, loader }, env)

		await set.reload()

		expect(set.get('A')).toBe('local')
		expect(loader).not.toHaveBeenCalled()
		expect(set.sources()).toEqual({ A: 'process.env' })
	})

	test('does not accept another set’s mirrored values as local overrides', async () => {
		const env: Record<string, string> = {}
		const dev = await defineSecretSet(
			['A'],
			{ ...quiet, environment: 'dev', loader: async () => ({ A: 'dev' }) },
			env
		)
		const fetchProd = mock(async () => ({ A: 'prod' }))
		const prod = await defineSecretSet(
			['A'],
			{ ...quiet, environment: 'prod', loader: fetchProd },
			env
		)

		expect(fetchProd).toHaveBeenCalledTimes(1)
		expect(prod.get('A')).toBe('prod')
		expect(dev.get('A')).toBe('dev')

		await dev.reload()

		expect(dev.get('A')).toBe('dev')
		expect(prod.get('A')).toBe('prod')
	})

	test('isolated sets keep values out of the environment', async () => {
		const env = { A: 'override' }
		const set = await defineSecretSet(
			['A', 'B'],
			{
				...quiet,
				writeToProcessEnv: false,
				loader: async () => ({ B: 'remote' })
			},
			env
		)

		expect(set.values()).toEqual({ A: 'override', B: 'remote' })
		expect(env).toEqual({ A: 'override' })

		await set.reload()

		expect(env).toEqual({ A: 'override' })
	})

	test('preserves local overrides even when equal to fetched values', async () => {
		const env = { A: 'same' }
		const loader = mock(async () => ({ A: 'changed' }))
		const set = await defineSecretSet(['A'], { ...quiet, loader }, env)

		await set.reload()

		expect(set.get('A')).toBe('same')
		expect(loader).not.toHaveBeenCalled()
	})

	test('shares concurrent reload work and retains cache on failed refresh', async () => {
		let calls = 0
		const refresh = deferred<{ A: string }>()
		const loader: SecretSetLoader<'A'> = async () => {
			calls++

			if (calls === 1) {
				return { A: 'old' }
			}

			if (calls === 2) {
				return refresh.promise
			}

			throw new Error('private error')
		}
		const env = {}
		const set = await defineSecretSet(['A'], { ...quiet, loader }, env)
		const first = set.reload()
		const second = set.reload()

		expect(calls).toBe(2)
		expect(set.get('A')).toBe('old')

		refresh.resolve({ A: 'new' })
		await Promise.all([first, second])

		expect(set.get('A')).toBe('new')

		await expect(set.reload()).rejects.toThrow('Secret loader failed.')

		expect(set.get('A')).toBe('new')
		expect(env).toEqual({ A: 'new' })
	})

	test('a caller that gives up on a shared load fails alone', async () => {
		const pending = deferred<{ A: string }>()
		let loaderSignal: AbortSignal | undefined
		const loader = mock<SecretSetLoader<'A'>>(async (ctx) => {
			loaderSignal = ctx.signal

			return pending.promise
		})
		const set = createSecretSet(['A'], { ...quiet, loader }, {})
		const cancelled = new AbortController()
		const first = set.load({ signal: cancelled.signal })
		const timedOut = set.load({ timeoutMs: 10 })
		const patient = set.load({ timeoutMs: 5_000 })

		cancelled.abort()
		await expect(first).rejects.toMatchObject({ code: 'ABORTED' })
		await expect(timedOut).rejects.toMatchObject({ code: 'TIMEOUT' })
		expect(loaderSignal?.aborted).toBe(false)

		pending.resolve({ A: 'value' })
		await patient

		expect(set.get('A')).toBe('value')
		expect(loader).toHaveBeenCalledTimes(1)
	})

	test('a joining caller with a shorter timeout is honored', async () => {
		const pending = deferred<{ A: string }>()
		const set = createSecretSet(
			['A'],
			{ ...quiet, loader: () => pending.promise },
			{}
		)
		const slow = set.load({ timeoutMs: 5_000 })

		await expect(set.reload({ timeoutMs: 10 })).rejects.toMatchObject({
			code: 'TIMEOUT'
		})

		pending.resolve({ A: 'value' })
		await slow

		expect(set.get('A')).toBe('value')
	})

	test('aborts the shared load only when every waiter gave up', async () => {
		const env = {}
		const pending = deferred<{ A: string }>()
		let loaderSignal: AbortSignal | undefined
		let calls = 0
		const set = createSecretSet(
			['A'],
			{
				...quiet,
				loader: async (ctx) => {
					calls++
					loaderSignal = ctx.signal

					return calls === 1 ? pending.promise : { A: 'fresh' }
				}
			},
			env
		)
		const first = new AbortController()
		const second = new AbortController()
		const loads = [
			set.load({ signal: first.signal }),
			set.load({ signal: second.signal })
		]

		first.abort()
		await expect(loads[0]).rejects.toMatchObject({ code: 'ABORTED' })
		expect(loaderSignal?.aborted).toBe(false)

		second.abort()
		await expect(loads[1]).rejects.toMatchObject({ code: 'ABORTED' })
		expect(loaderSignal?.aborted).toBe(true)

		// The abandoned load never commits, and the next load starts afresh.
		pending.resolve({ A: 'too late' })
		await set.load()

		expect(set.get('A')).toBe('fresh')
		expect(env).toEqual({ A: 'fresh' })
		expect(calls).toBe(2)
	})

	test('honors environment overrides made during a fetch', async () => {
		const env: Record<string, string> = {}
		const pending = deferred<{ A: string }>()
		const loading = defineSecretSet(
			['A'],
			{ ...quiet, loader: () => pending.promise },
			env
		)

		env.A = 'new override'
		pending.resolve({ A: 'remote' })

		const set = await loading

		expect(set.get('A')).toBe('new override')
		expect(set.sources()).toEqual({ A: 'process.env' })
	})
})

describe('per-key descriptors, defaults, requiredIn, and schemas', () => {
	test.each([
		'production-typo',
		'',
		'preview'
	])('rejects unknown explicit SECRETS_ENV: %s', (value) => {
		expect(() =>
			resolveSecretEnvironment(undefined, {
				SECRETS_ENV: value,
				NODE_ENV: 'production'
			})
		).toThrow('Invalid secret environment')
	})

	test('supports explicit custom slugs and environment callbacks', async () => {
		const loader = mock(async () => ({ A: 'value' }))

		await defineSecretSet(['A'], {
			...quiet,
			environment: () => ({ slug: 'preview-123' }),
			loader
		})

		expect(loader.mock.calls[0]).toMatchObject([{ environment: 'preview-123' }])
		expect(() => resolveSecretEnvironment({ slug: '../invalid' })).toThrow()
		expect(resolveSecretEnvironment(undefined, { NODE_ENV: 'test' })).toBe(
			'dev'
		)
	})

	test('per-key schemas parse values for get()/values() while mirroring raw strings', async () => {
		const env: Record<string, string> = {}
		const set = await defineSecretSet(
			{
				URL: secret.required({ schema: z.url() }),
				PORT: secret.required({ schema: z.coerce.number().int().positive() }),
				JSON: secret.required({
					schema: z
						.string()
						.transform((value) => JSON.parse(value) as { enabled: boolean })
				})
			},
			{
				...quiet,
				loader: async () => ({
					URL: 'https://example.com',
					PORT: '5432',
					JSON: '{"enabled":true}'
				})
			},
			env
		)

		const port: number = set.get('PORT')

		expect(port).toBe(5432)
		expect(env.PORT).toBe('5432')

		const copy = set.values()

		copy.JSON.enabled = false
		expect(set.get('JSON').enabled).toBe(true)

		const direct = set.get('JSON')

		direct.enabled = false
		expect(set.get('JSON').enabled).toBe(true)
	})

	test('does not commit failed per-key schema validation or leak validation messages', async () => {
		const env: Record<string, string> = {}
		let value = 'good'
		const set = await defineSecretSet(
			{
				A: secret.required({
					schema: z.literal('good', { error: 'private validation value' })
				})
			},
			{
				...quiet,
				loader: async () => ({ A: value })
			},
			env
		)

		value = 'private bad value'
		await expect(set.reload()).rejects.toThrow(
			'Secret schema validation failed. Invalid keys: A.'
		)

		expect(set.get('A')).toBe('good')
		expect(env).toEqual({ A: 'good' })
	})

	test('optional defaults record "default" source and allow reload() to pick up new remote values', async () => {
		const env: Record<string, string> = {}
		let remote: Record<string, string> = {}
		const set = await defineSecretSet(
			{
				BASE_URL: secret.optional({ default: 'https://feedreply.app' }),
				PORT: secret.optional({ default: '3000', schema: z.coerce.number() })
			},
			{
				...quiet,
				loader: async () => remote
			},
			env
		)

		expect(set.get('BASE_URL')).toBe('https://feedreply.app')
		expect(set.get('PORT')).toBe(3000)
		expect(set.sources()).toEqual({ BASE_URL: 'default', PORT: 'default' })
		// A default stays in the set, so code reading env sees the key as unset.
		expect(env).toEqual({})

		// Newly added remote values supersede defaults on reload.
		remote = { BASE_URL: 'https://custom.feedreply.app', PORT: '8080' }
		await set.reload()

		expect(set.get('BASE_URL')).toBe('https://custom.feedreply.app')
		expect(set.get('PORT')).toBe(8080)
		expect(set.sources()).toEqual({
			BASE_URL: 'custom loader',
			PORT: 'custom loader'
		})
		expect(env).toEqual({
			BASE_URL: 'https://custom.feedreply.app',
			PORT: '8080'
		})

		// Removed upstream: falls back to default again and drops the mirror.
		remote = {}
		await set.reload()

		expect(set.get('BASE_URL')).toBe('https://feedreply.app')
		expect(set.sources()).toEqual({ BASE_URL: 'default', PORT: 'default' })
		expect(env).toEqual({})
	})

	test('requiredIn enforces keys only in matching environments and require() throws when missing', async () => {
		const spec = defineSecretSpec({
			DATABASE_URL: secret.required(),
			RESEND_API_KEY: secret.requiredIn(['staging', 'prod']),
			OPTIONAL_KEY: secret.optional()
		})

		const devSet = await defineSecretSet(
			spec,
			{
				...quiet,
				environment: 'dev',
				loader: async () => ({ DATABASE_URL: 'postgres://dev' })
			},
			{}
		)

		expect(devSet.get('DATABASE_URL')).toBe('postgres://dev')
		expect(devSet.get('RESEND_API_KEY')).toBeUndefined()
		expect(devSet.get('OPTIONAL_KEY')).toBeUndefined()
		expect(() => devSet.require('RESEND_API_KEY')).toThrow(
			'Missing secret: RESEND_API_KEY'
		)
		expect(() => devSet.require('OPTIONAL_KEY')).toThrow(
			'Missing secret: OPTIONAL_KEY'
		)

		// In staging/prod, RESEND_API_KEY is required at load time.
		await expect(
			defineSecretSet(
				spec,
				{
					...quiet,
					environment: 'prod',
					loader: async () => ({ DATABASE_URL: 'postgres://prod' })
				},
				{}
			)
		).rejects.toMatchObject({
			code: 'MISSING_SECRETS',
			message: 'Missing secrets: RESEND_API_KEY'
		})

		const prodSet = await defineSecretSet(
			spec,
			{
				...quiet,
				environment: 'prod',
				loader: async () => ({
					DATABASE_URL: 'postgres://prod',
					RESEND_API_KEY: 're_prod'
				})
			},
			{}
		)

		expect(prodSet.require('RESEND_API_KEY')).toBe('re_prod')
	})

	test('validates descriptor arguments at declaration time', () => {
		expect(() => secret.optional({ default: '' })).toThrow('nonempty string')
		expect(() => secret.requiredIn([])).toThrow('at least one environment')
		expect(() => secret.requiredIn(['production' as 'prod'])).toThrow(
			'Invalid environment "production"'
		)
		expect(() =>
			secret.required({ infisical: ['production' as 'prod'] })
		).toThrow('Invalid environment "production"')
		expect(() =>
			defineSecretSpec({
				A: 'bad' as unknown as ReturnType<typeof secret.required>
			})
		).toThrow('Invalid secret descriptor for key "A"')
		expect(() => defineSecretSpec([''])).toThrow('nonempty strings')
	})

	test('times out ignored cancellation without committing a late result', async () => {
		const env = {}
		const pending = deferred<{ A: string }>()
		const result = defineSecretSet(
			['A'],
			{ ...quiet, timeoutMs: 10, loader: () => pending.promise },
			env
		)

		await expect(result).rejects.toMatchObject({ code: 'TIMEOUT' })
		pending.resolve({ A: 'too late' })
		await new Promise((resolve) => setTimeout(resolve, 5))

		expect(env).toEqual({})
	})

	test('cancellation never exposes user-provided abort reasons', async () => {
		const controller = new AbortController()
		const loader = mock(async () => ({ A: 'value' }))

		controller.abort(new Error('private abort reason'))
		await expect(
			defineSecretSet(['A'], { ...quiet, loader, signal: controller.signal })
		).rejects.toMatchObject({
			code: 'ABORTED',
			message: 'Secret loading was cancelled.'
		})

		expect(loader).not.toHaveBeenCalled()
	})

	test('reload accepts a fresh cancellation signal', async () => {
		const set = await defineSecretSet(['A'], {
			...quiet,
			loader: async () => ({ A: 'value' })
		})
		const controller = new AbortController()

		controller.abort()
		await expect(
			set.reload({ signal: controller.signal })
		).rejects.toMatchObject({ code: 'ABORTED' })

		expect(set.get('A')).toBe('value')

		await set.reload()
	})

	test('reports final source counts only after success, with sanitized failures', async () => {
		const logger = { info: mock(() => {}), error: mock(() => {}) }
		const pending = deferred<{ A: string; B: string }>()
		const env = { A: 'local-private' }
		const loading = defineSecretSet(
			['A', 'B'],
			{
				logger,
				loader: async (ctx) => {
					ctx.reportSource?.('selected source')

					return pending.promise
				}
			},
			env
		)

		expect(logger.info).not.toHaveBeenCalled()

		pending.resolve({ A: 'unused-private', B: 'remote-private' })

		const set = await loading

		expect(logger.info.mock.calls[0]).toMatchObject([
			'Loaded secrets',
			{ count: 2, sources: { 'process.env': 1, 'selected source': 1 } }
		])
		expect(set.sources()).toEqual({ A: 'process.env', B: 'selected source' })

		await expect(
			defineSecretSet(['A'], {
				logger,
				loader: async () => {
					throw new Error('failure-private')
				}
			})
		).rejects.toThrow()

		expect(logger.error.mock.calls[0]).toMatchObject([
			'Secret loading failed',
			{ code: 'LOADER' }
		])
		expect(
			JSON.stringify([logger.info.mock.calls, logger.error.mock.calls])
		).not.toContain('private')
	})

	test('logger failures do not affect results', async () => {
		const set = await defineSecretSet(['A'], {
			logger: {
				info: () => {
					throw new Error('logger failure')
				},
				error: () => {}
			},
			loader: async () => ({ A: 'value' })
		})

		expect(set.get('A')).toBe('value')
	})

	test('Worker bindings run without an environment store and preserve isolation', async () => {
		const bindings = { A: 'first' }
		const set = await defineSecretSet(['A'], {
			...quiet,
			loader: cloudflareWorkerEnvLoader(bindings)
		})

		bindings.A = 'updated'
		await set.reload()

		expect(set.get('A')).toBe('updated')
		expect(set.sources()).toEqual({ A: 'Cloudflare Worker bindings' })
	})
})

describe('cloudflareWorkerEnvLoader', () => {
	test('stringifies text, finite numbers, booleans and plain JSON only', async () => {
		class KvNamespace {
			get = () => null
		}
		const circular: Record<string, unknown> = {}

		circular.self = circular

		const bindings = {
			TEXT: 'text',
			EMPTY: '',
			NUMBER: 42,
			NAN: Number.NaN,
			INFINITE: Number.POSITIVE_INFINITY,
			FLAG: false,
			JSON_OBJECT: { debug: true },
			JSON_BARE: Object.assign(Object.create(null), { a: 1 }),
			JSON_ARRAY: [1, 'two'],
			KV: new KvNamespace(),
			DATE: new Date(0),
			CIRCULAR: circular,
			BIG: { n: 1n },
			BIGINT: 1n,
			FUNCTION: () => 'value',
			SYMBOL: Symbol('value'),
			NULL: null
		}
		const keys = Object.keys(bindings) as (keyof typeof bindings)[]
		const loaded = await cloudflareWorkerEnvLoader<(typeof keys)[number]>(
			bindings
		)({ keys, environment: 'prod', signal: new AbortController().signal })

		expect({ ...loaded }).toEqual({
			TEXT: 'text',
			NUMBER: '42',
			FLAG: 'false',
			JSON_OBJECT: '{"debug":true}',
			JSON_BARE: '{"a":1}',
			JSON_ARRAY: '[1,"two"]'
		})
	})
})

describe('public Vite values', () => {
	test('rejects private keys by default and exports only explicitly selected keys', async () => {
		const set = await defineSecretSet(['PRIVATE', 'VITE_PUBLIC'], {
			...quiet,
			loader: async () => ({
				PRIVATE: 'private-fixture',
				VITE_PUBLIC: 'public-fixture'
			})
		})

		expect(() => getViteDefine(set)).toThrow('VITE_')
		expect(getViteDefine(set, { publicKeys: ['VITE_PUBLIC'] })).toEqual({
			'import.meta.env.VITE_PUBLIC': '"public-fixture"'
		})
		expect(getViteDefine(set, { publicKeys: [] })).toEqual({})
	})

	test('allows VITE_ keys by default', async () => {
		const set = await defineSecretSet(['VITE_PUBLIC'], {
			...quiet,
			loader: async () => ({ VITE_PUBLIC: 'public' })
		})

		expect(getViteDefine(set)).toEqual({
			'import.meta.env.VITE_PUBLIC': '"public"'
		})
	})
})

describe('explicit initialization', () => {
	test('declaration and unreadable getters never run a loader or environment callback', async () => {
		const loader = mock(async () => ({ KEY: 'value' }))
		const environment = mock(() => 'dev' as const)
		const set = createSecretSet(['KEY'], { ...quiet, loader, environment })

		for (const read of [
			() => set.get('KEY'),
			() => set.require('KEY'),
			set.values,
			set.sources
		]) {
			expect(read).toThrow('Await load()')
		}

		// spec metadata is inspectable before load() without triggering I/O.
		expect(Object.keys(set.spec.keys)).toEqual(['KEY'])
		expect(loader).not.toHaveBeenCalled()
		expect(environment).not.toHaveBeenCalled()

		await Promise.all([set.load(), set.load()])
		await set.load()

		expect(loader).toHaveBeenCalledTimes(1)
		expect(environment).toHaveBeenCalledTimes(1)
		expect(set.get('KEY')).toBe('value')

		await set.reload()

		expect(loader).toHaveBeenCalledTimes(2)
	})

	test('retries failed initialization and validates the complete snapshot', async () => {
		let calls = 0
		const set = createSecretSet(
			{ KEY: secret.required({ schema: z.literal('valid') }) },
			{
				...quiet,
				loader: async () => (++calls === 1 ? {} : { KEY: 'valid' })
			}
		)

		await expect(set.load()).rejects.toThrow('Missing secrets: KEY')
		expect(set.values).toThrow('Await load()')
		await set.load()
		expect(set.values()).toEqual({ KEY: 'valid' })
	})
})

describe('optional keys', () => {
	test('per-key schema skips missing optional keys; count counts present values', async () => {
		const logger = { info: mock(() => {}), error: mock(() => {}) }
		const set = await defineSecretSet(
			{
				PORT: secret.required({ schema: z.coerce.number() }),
				SENTRY_DSN: secret.optional({ schema: z.url() }),
				RESEND_API_KEY: secret.optional()
			},
			{
				logger,
				loader: async () => ({ PORT: '8080', RESEND_API_KEY: 're_1' })
			},
			{}
		)
		const values: {
			PORT: number
			SENTRY_DSN: string | undefined
			RESEND_API_KEY: string | undefined
		} = set.values()

		expect(values).toEqual({
			PORT: 8080,
			SENTRY_DSN: undefined,
			RESEND_API_KEY: 're_1'
		})
		expect(logger.info.mock.calls[0]).toMatchObject([
			'Loaded secrets',
			{ count: 2, sources: { 'custom loader': 2 } }
		])
	})

	test('reading an undeclared key throws', async () => {
		const set = await defineSecretSet(
			{ A: secret.required(), B: secret.optional() },
			{
				...quiet,
				loader: async () => ({ A: 'a' })
			}
		)

		expect(() => (set.get as (key: string) => unknown)('NOPE')).toThrow(
			'Secret NOPE is not declared.'
		)
		expect(() => (set.require as (key: string) => unknown)('NOPE')).toThrow(
			'Secret NOPE is not declared.'
		)
	})

	test('getViteDefine skips optional keys without a value', async () => {
		const set = await defineSecretSet(
			{
				VITE_A: secret.required(),
				VITE_B: secret.optional(),
				VITE_C: secret.optional()
			},
			{
				...quiet,
				loader: async () => ({ VITE_A: 'a', VITE_B: 'b' })
			}
		)

		expect(getViteDefine(set)).toEqual({
			'import.meta.env.VITE_A': '"a"',
			'import.meta.env.VITE_B': '"b"'
		})
		expect(getViteDefine(set, { publicKeys: ['VITE_B', 'VITE_C'] })).toEqual({
			'import.meta.env.VITE_B': '"b"'
		})
		expect(() =>
			getViteDefine(set, { publicKeys: ['VITE_D' as 'VITE_C'] })
		).toThrow('configured keys')
	})

	test('an unset optional key in Set 2 never deletes a value mirrored by Set 1', async () => {
		const env: Record<string, string | undefined> = {}
		let firstRemote: Record<string, string> = { A: 'a1', OPT: 'from-set-1' }
		const set1 = await defineSecretSet(
			{ A: secret.required(), OPT: secret.optional() },
			{
				...quiet,
				loader: async () => firstRemote
			},
			env
		)

		expect(env.OPT).toBe('from-set-1')

		const set2 = await defineSecretSet(
			{ B: secret.required(), OPT: secret.optional() },
			{
				...quiet,
				loader: async () => ({ B: 'b2' })
			},
			env
		)

		expect(set2.get('OPT')).toBeUndefined()
		expect(env.OPT).toBe('from-set-1')

		// Set 3 mirroring a newer value must survive Set 1 removing its own optional key.
		const set3 = await defineSecretSet(
			{ C: secret.required(), OPT: secret.optional() },
			{
				...quiet,
				loader: async () => ({ C: 'c3', OPT: 'from-set-3' })
			},
			env
		)

		expect(set3.get('OPT')).toBe('from-set-3')
		expect(env.OPT).toBe('from-set-3')

		firstRemote = { A: 'a1' }
		await set1.reload()
		expect(set1.get('OPT')).toBeUndefined()
		expect(env.OPT).toBe('from-set-3')
	})
})

describe('diagnostics, deadlines, and environment retry semantics', () => {
	function rejection(promise: Promise<unknown>): Promise<SecretLoadError> {
		return promise.then(
			() => {
				throw new Error('Expected a rejection')
			},
			(cause: unknown) => cause as SecretLoadError
		)
	}

	test('per-key schema validation names all invalid keys and never leaks values', async () => {
		const error = await rejection(
			defineSecretSet(
				{
					PORT: secret.required({ schema: z.coerce.number().int().positive() }),
					URL: secret.required({ schema: z.url() }),
					OPT_URL: secret.optional({ schema: z.url() })
				},
				{
					...quiet,
					loader: async () => ({
						PORT: 'not-a-port-secret',
						URL: 'https://example.com',
						OPT_URL: 'not-a-url-secret'
					})
				},
				{}
			)
		)

		expect(error).toMatchObject({ code: 'VALIDATION' })
		expect(error.message).toBe(
			'Secret schema validation failed. Invalid keys: PORT, OPT_URL. Check the configured schema; values are omitted.'
		)
		expect(error.message).not.toContain('not-a-port-secret')
		expect(error.message).not.toContain('not-a-url-secret')
	})

	test('schema validation reports non-structured-cloneable outputs separately and honors abort', async () => {
		await expect(
			defineSecretSet(
				{
					A: secret.required({
						schema: {
							parseAsync: async () => ({ fn: () => 'secret-value' })
						}
					})
				},
				{
					...quiet,
					loader: async () => ({ A: 'secret-value' })
				},
				{}
			)
		).rejects.toMatchObject({
			code: 'VALIDATION',
			message:
				'Secret schema output for A must be structured-cloneable; values are omitted.'
		})

		const error = await defineSecretSet(
			{
				A: secret.required({
					schema: {
						parseAsync: async () => {
							await new Promise((resolve) => setTimeout(resolve, 40))
							throw new Error('late failure')
						}
					}
				})
			},
			{
				...quiet,
				timeoutMs: 15,
				loader: async () => ({ A: 'val' })
			},
			{}
		).catch((cause: unknown) => cause as SecretLoadError)

		expect(error).toMatchObject({ code: 'TIMEOUT' })
	})

	test('nested withSecretDeadline preserves outer TIMEOUT instead of rewriting to ABORTED', async () => {
		const error = await withSecretDeadline({ timeoutMs: 15 }, (outerSignal) =>
			withSecretDeadline(
				{ timeoutMs: 5_000, signal: outerSignal },
				(innerSignal) =>
					new Promise<never>((_resolve, reject) => {
						innerSignal.addEventListener(
							'abort',
							() => reject(innerSignal.reason),
							{ once: true }
						)
					})
			)
		).catch((cause: unknown) => cause as SecretLoadError)

		expect(error).toMatchObject({ code: 'TIMEOUT' })

		const timeoutReason = new SecretLoadError('TIMEOUT', 'Outer timed out.')
		const op = mock(async () => 'never')

		await expect(
			withSecretDeadline({ signal: AbortSignal.abort(timeoutReason) }, op)
		).rejects.toBe(timeoutReason)
		expect(op).not.toHaveBeenCalled()
	})

	test('failed initial load does not permanently latch resolved environment', async () => {
		let current: 'dev' | 'staging' = 'dev'
		let attempt = 0
		const seen: string[] = []
		const set = createSecretSet(
			['KEY'],
			{
				...quiet,
				environment: () => current,
				loader: async (ctx) => {
					seen.push(ctx.environment)

					if (++attempt === 1) {
						return {}
					}

					return { KEY: `val-${ctx.environment}` }
				}
			},
			{}
		)

		await expect(set.load()).rejects.toMatchObject({ code: 'MISSING_SECRETS' })

		current = 'staging'
		await set.load()
		expect(set.get('KEY')).toBe('val-staging')

		// After initial success, reload keeps the committed environment.
		current = 'dev'
		await set.reload()
		expect(set.get('KEY')).toBe('val-staging')
		expect(seen).toEqual(['dev', 'staging', 'staging'])
	})

	test('environment errors name bad values and provenance; Vite errors name offending keys', async () => {
		expect(() =>
			resolveSecretEnvironment(undefined, { SECRETS_ENV: 'prod-typo' })
		).toThrow('Invalid secret environment "prod-typo" from SECRETS_ENV.')
		expect(() => resolveSecretEnvironment('bad-opt' as 'dev')).toThrow(
			'Invalid secret environment "bad-opt" from environment option.'
		)
		expect(() => resolveSecretEnvironment({ slug: '../bad' })).toThrow(
			'got "../bad"'
		)

		const set = await defineSecretSet(['PRIVATE_KEY', 'MODE', 'VITE_OK'], {
			...quiet,
			loader: async () => ({
				PRIVATE_KEY: 'p',
				MODE: 'm',
				VITE_OK: 'ok'
			})
		})

		expect(() => getViteDefine(set)).toThrow(
			'Non-VITE_ keys: PRIVATE_KEY, MODE.'
		)
		expect(() => getViteDefine(set, { publicKeys: ['MODE'] })).toThrow(
			'cannot be overridden by secrets: MODE.'
		)
		expect(() =>
			getViteDefine(set, { publicKeys: ['BAD-KEY' as 'VITE_OK'] })
		).toThrow('"BAD-KEY"')
	})

	test('ignores non-string environment values in readOverrides', async () => {
		const env = { A: 123 as unknown as string }
		const set = await defineSecretSet(
			['A'],
			{
				...quiet,
				writeToProcessEnv: false,
				loader: async () => ({ A: 'from-loader' })
			},
			env
		)

		expect(set.get('A')).toBe('from-loader')
		expect(set.sources()).toEqual({ A: 'custom loader' })
	})
})

describe('blank values', () => {
	test('whitespace-only values count as missing but real values keep their spaces', async () => {
		const env: Record<string, string> = {
			REQUIRED: '   ',
			OPTIONAL: '\t',
			DEFAULTED: ' \n '
		}
		const shape = {
			REQUIRED: secret.required(),
			OPTIONAL: secret.optional(),
			DEFAULTED: secret.optional({ default: 'fallback' }),
			PADDED: secret.optional()
		}

		await expect(
			defineSecretSet(
				shape,
				{ ...quiet, loader: async () => ({ REQUIRED: '  ' }) },
				env
			)
		).rejects.toThrow('Missing secrets: REQUIRED')

		const set = await defineSecretSet(
			shape,
			{
				...quiet,
				loader: async () => ({
					REQUIRED: 'from-loader',
					OPTIONAL: ' ',
					PADDED: ' keep me '
				})
			},
			{ ...env }
		)

		expect(set.values()).toEqual({
			REQUIRED: 'from-loader',
			OPTIONAL: undefined,
			DEFAULTED: 'fallback',
			PADDED: ' keep me '
		})
		expect(set.sources()).toEqual({
			REQUIRED: 'custom loader',
			DEFAULTED: 'default',
			PADDED: 'custom loader'
		})
	})

	test('a whitespace-only default is rejected at declaration', () => {
		expect(() => secret.optional({ default: '  ' })).toThrow(
			'Secret default must be a nonempty string, got "  ".'
		)
	})
})

describe('defaults and process.env', () => {
	test('a default is never written to the environment', async () => {
		const env: Record<string, string> = {}
		const set = await defineSecretSet(
			{ BASE_URL: secret.optional({ default: 'https://feedreply.app' }) },
			{ ...quiet, loader: async () => ({}) },
			env
		)

		expect(set.get('BASE_URL')).toBe('https://feedreply.app')
		expect(set.sources()).toEqual({ BASE_URL: 'default' })
		expect(env).toEqual({})

		// A dev-only override set later is a genuine override, not a stale mirror.
		env.BASE_URL = 'http://localhost:3000'
		await set.reload()
		expect(set.sources()).toEqual({ BASE_URL: 'process.env' })
	})
})

describe('readFromProcessEnv: false', () => {
	test('loads every key from the loader and leaves local values alone', async () => {
		const env: Record<string, string> = {
			DATABASE_URL: 'postgres://localhost/dev'
		}
		const set = await defineSecretSet(
			['DATABASE_URL'],
			{
				...quiet,
				readFromProcessEnv: false,
				loader: async ({ keys }) => {
					expect(keys).toEqual(['DATABASE_URL'])

					return { DATABASE_URL: 'postgres://prod/app' }
				}
			},
			env
		)

		expect(set.get('DATABASE_URL')).toBe('postgres://prod/app')
		expect(set.sources()).toEqual({ DATABASE_URL: 'custom loader' })
		// Writing defaults to off too, so the local value survives.
		expect(env).toEqual({ DATABASE_URL: 'postgres://localhost/dev' })
	})

	test('a key the loader lacks is missing even when set locally', async () => {
		await expect(
			defineSecretSet(
				['DATABASE_URL'],
				{ ...quiet, readFromProcessEnv: false, loader: async () => ({}) },
				{ DATABASE_URL: 'postgres://localhost/dev' }
			)
		).rejects.toThrow('Missing secrets: DATABASE_URL')
	})
})

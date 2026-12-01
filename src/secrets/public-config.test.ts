import { expect, test } from 'bun:test'
import { z } from 'zod'
import { readPublicConfig } from './public-config'
import { defineSecretSpec, secret } from './spec'
import { getViteDefine, viteSecretSetPlugin } from './vite'

test('selects public keys without reading unrelated credentials or mutating inputs', () => {
	const values = {
		VITE_API_URL: 'https://example.test/api',
		get PRIVATE_UPLOAD_TOKEN(): string {
			throw new Error('Private credentials must not be read')
		}
	}
	const config = readPublicConfig(['VITE_API_URL'], values)

	expect(config.values()).toEqual({ VITE_API_URL: 'https://example.test/api' })
	expect(viteSecretSetPlugin(config).config()).toEqual({
		define: { 'import.meta.env.VITE_API_URL': '"https://example.test/api"' }
	})
	config.values().VITE_API_URL = 'changed'
	expect(config.get('VITE_API_URL')).toBe(values.VITE_API_URL)
})

test('reports missing keys without exposing configured values', () => {
	expect(() =>
		readPublicConfig(['URL', 'SITE_KEY'], { URL: 'public-value', SITE_KEY: '' })
	).toThrow('Missing required public configuration: SITE_KEY')
	expect(() => readPublicConfig(['constructor'], {})).toThrow('constructor')
})

test('requires explicit browser exposure for keys without a VITE_ prefix (including optional)', () => {
	const config = readPublicConfig(
		{
			VITE_URL: secret.required(),
			PRIVATE_OPT: secret.optional()
		},
		{ VITE_URL: 'https://example.test' }
	)

	expect(() => getViteDefine(config)).toThrow('Non-VITE_ keys: PRIVATE_OPT.')
	expect(getViteDefine(config, { publicKeys: ['VITE_URL'] })).toEqual({
		'import.meta.env.VITE_URL': '"https://example.test"'
	})
})

test('validates the same snapshot it returns when inputs are getters', () => {
	let reads = 0
	const config = readPublicConfig(['VITE_URL'], {
		get VITE_URL() {
			return ++reads === 1 ? 'https://example.test' : undefined
		}
	})

	expect(config.get('VITE_URL')).toBe('https://example.test')
	expect(reads).toBe(1)
})

test('supports optional keys, defaults, requiredIn, specs, and require()', () => {
	const spec = defineSecretSpec({
		VITE_API_URL: secret.required(),
		VITE_POSTHOG_HOST: secret.optional({
			default: 'https://eu.i.posthog.com'
		}),
		VITE_SENTRY_DSN: secret.requiredIn(['prod']),
		VITE_OPT_EMPTY: secret.optional()
	})

	const devConfig = readPublicConfig(
		spec,
		{ VITE_API_URL: 'https://example.test', VITE_OPT_EMPTY: '' },
		{ environment: 'dev' }
	)

	expect(devConfig.get('VITE_API_URL')).toBe('https://example.test')
	expect(devConfig.get('VITE_POSTHOG_HOST')).toBe('https://eu.i.posthog.com')
	expect(devConfig.get('VITE_SENTRY_DSN')).toBeUndefined()
	expect(devConfig.get('VITE_OPT_EMPTY')).toBeUndefined()
	expect(() => devConfig.require('VITE_SENTRY_DSN')).toThrow(
		'Missing public configuration: VITE_SENTRY_DSN'
	)
	expect(devConfig.sources()).toEqual({
		VITE_API_URL: 'public config',
		VITE_POSTHOG_HOST: 'default'
	})
	expect(getViteDefine(devConfig)).toEqual({
		'import.meta.env.VITE_API_URL': '"https://example.test"',
		'import.meta.env.VITE_POSTHOG_HOST': '"https://eu.i.posthog.com"'
	})

	expect(() =>
		readPublicConfig(
			spec,
			{ VITE_API_URL: 'https://example.test' },
			{ environment: 'prod' }
		)
	).toThrow('Missing required public configuration: VITE_SENTRY_DSN')
})

test('rejects per-key async schemas in synchronous readPublicConfig', () => {
	expect(() =>
		readPublicConfig(
			{ VITE_URL: secret.required({ schema: z.url() }) },
			{ VITE_URL: 'https://example.test' }
		)
	).toThrow('readPublicConfig is synchronous')
})

test('accepts typed interface env objects, deduplicates keys, and reports optional sources', () => {
	interface ImportMetaEnvLike {
		readonly VITE_API_URL: string
		readonly VITE_SENTRY_DSN?: string
		readonly MODE: string
	}

	let reads = 0
	const env: ImportMetaEnvLike = {
		get VITE_API_URL() {
			reads++

			return 'https://example.test'
		},
		VITE_SENTRY_DSN: 'https://sentry.example.test',
		MODE: 'production'
	}
	const config = readPublicConfig(
		{
			VITE_API_URL: secret.required(),
			VITE_SENTRY_DSN: secret.optional()
		},
		env
	)

	expect(reads).toBe(1)
	expect(config.get('VITE_API_URL')).toBe('https://example.test')
	expect(config.get('VITE_SENTRY_DSN')).toBe('https://sentry.example.test')
	expect(config.require('VITE_SENTRY_DSN')).toBe('https://sentry.example.test')
	expect(config.sources()).toEqual({
		VITE_API_URL: 'public config',
		VITE_SENTRY_DSN: 'public config'
	})
	expect(() => readPublicConfig(['VITE_MISSING', 'VITE_MISSING'], {})).toThrow(
		'Missing required public configuration: VITE_MISSING'
	)
})

import { expect, test } from 'bun:test'
import { readPublicConfig } from './public-config'
import { getViteDefine, viteSecretSetPlugin } from './vite'

test('selects public keys without reading unrelated credentials or mutating inputs', () => {
	const values = {
		VITE_API_URL: 'https://example.test/api',
		get PRIVATE_UPLOAD_TOKEN(): string {
			throw new Error('Private credentials must not be read')
		}
	}
	const config = readPublicConfig(['VITE_API_URL'], values)

	expect(config.secrets()).toEqual({ VITE_API_URL: 'https://example.test/api' })
	expect(viteSecretSetPlugin(config).config()).toEqual({
		define: { 'import.meta.env.VITE_API_URL': '"https://example.test/api"' }
	})
	config.secrets().VITE_API_URL = 'changed'
	expect(config.secret('VITE_API_URL')).toBe(values.VITE_API_URL)
})

test('reports missing keys without exposing configured values', () => {
	expect(() =>
		readPublicConfig(['URL', 'SITE_KEY'], { URL: 'public-value', SITE_KEY: '' })
	).toThrow('Missing required public configuration: SITE_KEY')
	expect(() => readPublicConfig(['constructor'], {})).toThrow('constructor')
})

test('requires explicit browser exposure for keys without a VITE_ prefix', () => {
	const config = readPublicConfig(['PUBLIC_URL'], {
		PUBLIC_URL: 'https://example.test'
	})

	expect(() => getViteDefine(config)).toThrow('VITE_')
	expect(getViteDefine(config, { publicKeys: ['PUBLIC_URL'] })).toEqual({
		'import.meta.env.PUBLIC_URL': '"https://example.test"'
	})
})

test('validates the same snapshot it returns when inputs are getters', () => {
	let reads = 0
	const config = readPublicConfig(['VITE_URL'], {
		get VITE_URL() {
			return ++reads === 1 ? 'https://example.test' : undefined
		}
	})

	expect(config.secret('VITE_URL')).toBe('https://example.test')
	expect(reads).toBe(1)
})

test('optional public keys may be missing and are skipped by getViteDefine', () => {
	const config = readPublicConfig(
		['VITE_API_URL'],
		{ VITE_API_URL: 'https://example.test', VITE_POSTHOG_KEY: '' },
		{ optional: ['VITE_POSTHOG_KEY', 'VITE_SENTRY_DSN'] }
	)
	const posthog: string | undefined = config.optional('VITE_POSTHOG_KEY')

	expect(posthog).toBeUndefined()
	expect(config.secrets()).toEqual({ VITE_API_URL: 'https://example.test' })
	expect(
		getViteDefine(config, { publicKeys: ['VITE_API_URL', 'VITE_SENTRY_DSN'] })
	).toEqual({ 'import.meta.env.VITE_API_URL': '"https://example.test"' })
	expect(() =>
		readPublicConfig(['VITE_A'], { VITE_A: 'a' }, { optional: ['VITE_A'] })
	).toThrow('both required and optional: VITE_A')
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
	const config = readPublicConfig(['VITE_API_URL', 'VITE_API_URL'], env, {
		optional: ['VITE_SENTRY_DSN', 'VITE_SENTRY_DSN']
	})

	expect(reads).toBe(1)
	expect(config.secret('VITE_API_URL')).toBe('https://example.test')
	expect(config.optional('VITE_SENTRY_DSN')).toBe('https://sentry.example.test')
	expect(config.sources()).toEqual({
		VITE_API_URL: 'public config',
		VITE_SENTRY_DSN: 'public config'
	})
	expect(() => readPublicConfig(['VITE_MISSING', 'VITE_MISSING'], {})).toThrow(
		'Missing required public configuration: VITE_MISSING'
	)
})

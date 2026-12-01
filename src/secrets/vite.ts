import type { SecretSet } from './core'
import { SecretLoadError } from './errors'
import type { SecretShape } from './spec'

export type ViteSecretSetPlugin = {
	name: string
	config: () => { define: Record<string, string> }
}

export type ViteSecretSetOptions<K extends string> = {
	/** Explicit acknowledgement that these values may be shipped to browsers. */
	readonly publicKeys?: readonly K[] | undefined
}

/** A secret set or `readPublicConfig` result. */
export type ViteSecretSource<Shape extends SecretShape = SecretShape> = Pick<
	SecretSet<Shape>,
	'spec' | 'values'
>

export function getViteDefine<Shape extends SecretShape>(
	secretSet: ViteSecretSource<Shape>,
	options: ViteSecretSetOptions<NoInfer<keyof Shape & string>> = {}
): Record<string, string> {
	const values = secretSet.values() as Record<string, unknown>
	const declaredKeys = Object.keys(secretSet.spec.keys)
	const keys = options.publicKeys ?? declaredKeys

	// An explicit allowlist is required before exposing non-prefixed values.
	if (!options.publicKeys) {
		const nonViteKeys = declaredKeys.filter((key) => !key.startsWith('VITE_'))

		if (nonViteKeys.length) {
			throw new SecretLoadError(
				'CONFIGURATION',
				`Vite secret sets must contain only VITE_ keys, or provide an explicit publicKeys list. Non-VITE_ keys: ${nonViteKeys.join(', ')}.`
			)
		}
	}

	const unknownKey = (key: string) =>
		new SecretLoadError(
			'CONFIGURATION',
			`Vite publicKeys must reference configured keys with valid JavaScript identifiers: ${JSON.stringify(key)}.`
		)
	const define: Record<string, string> = {}

	for (const key of keys) {
		if (!/^[A-Za-z_$][\w$]*$/.test(key)) {
			throw unknownKey(key)
		}

		if (['MODE', 'BASE_URL', 'PROD', 'DEV', 'SSR'].includes(key)) {
			throw new SecretLoadError(
				'CONFIGURATION',
				`Vite built-in environment constants cannot be overridden by secrets: ${key}.`
			)
		}

		if (!Object.hasOwn(secretSet.spec.keys, key)) {
			throw unknownKey(key)
		}

		const value = values[key]

		// An optional key without a value is left out of the bundle.
		if (value !== undefined) {
			define[`import.meta.env.${key}`] = JSON.stringify(value)
		}
	}

	return define
}

export function viteSecretSetPlugin<Shape extends SecretShape>(
	secretSet: ViteSecretSource<Shape>,
	options: ViteSecretSetOptions<NoInfer<keyof Shape & string>> = {}
): ViteSecretSetPlugin {
	return {
		name: 'hanzio-secret-set',
		config: () => ({ define: getViteDefine(secretSet, options) })
	}
}

export { readPublicConfig, type PublicConfig } from './public-config'
export { defineSecretSpec, secret } from './spec'

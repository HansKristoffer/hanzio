import type { SecretSet, SecretValues } from './core'
import { SecretLoadError } from './errors'

/**
 * Read only explicitly listed public values. No process globals, secret loader,
 * environment writes, or async initialization; safe in frontend tooling.
 * Validate application-specific formats with your schema after secrets().
 */
export function readPublicConfig<
	const Keys extends readonly string[],
	const O extends string = never
>(
	keys: Keys,
	values: object,
	options: { readonly optional?: readonly O[] | undefined } = {}
): Pick<
	SecretSet<Keys[number], Record<Keys[number], string>, O>,
	'secret' | 'secrets' | 'optional' | 'sources'
> {
	type K = Keys[number]

	const keySet = [...new Set(keys)] as K[]
	const requiredKeySet = new Set<string>(keySet)
	const optionalKeys = [...new Set(options.optional ?? [])] as O[]
	const optionalKeySet = new Set<string>(optionalKeys)
	const both = optionalKeys.filter((key) => requiredKeySet.has(key))

	if (both.length) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`Public keys cannot be both required and optional: ${both.join(', ')}`
		)
	}

	const source = values as Record<string, unknown>

	// Read each listed key once, so getters cannot change between check and use.
	const snapshot = Object.fromEntries(
		[...keySet, ...optionalKeys].flatMap((key) => {
			const value = Object.hasOwn(source, key) ? source[key] : undefined

			return typeof value === 'string' && value ? [[key, value]] : []
		})
	) as Record<string, string>
	const missing = keySet.filter((key) => !Object.hasOwn(snapshot, key))

	if (missing.length) {
		throw new SecretLoadError(
			'MISSING_SECRETS',
			`Missing required public configuration: ${missing.join(', ')}`
		)
	}

	const configured = Object.fromEntries(
		keySet.map((key) => [key, snapshot[key]])
	) as Record<K, string>

	return {
		secret(key) {
			if (!Object.hasOwn(configured, key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Public key ${key} is not configured.`
				)
			}

			return configured[key]
		},
		optional(key) {
			if (!optionalKeySet.has(key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Public key ${key} is not declared in optional.`
				)
			}

			return Object.hasOwn(snapshot, key) ? snapshot[key] : undefined
		},
		secrets: () => ({ ...configured }),
		sources: () =>
			Object.fromEntries(
				Object.keys(snapshot).map((key) => [key, 'public config'])
			) as SecretValues<K, O>
	}
}

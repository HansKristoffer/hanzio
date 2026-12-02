import type { SecretSet } from './core'
import {
	resolveSecretEnvironment,
	type SecretEnvironmentOption
} from './environment'
import { SecretLoadError } from './errors'
import {
	createSpecObject,
	isKeyRequiredInEnvironment,
	isSecretSpec,
	normalizeSecretShape,
	type InferSecretShape,
	type SecretDescriptorRequiredValue,
	type SecretDescriptorValue,
	type SecretKeysInput,
	type SecretSetSources,
	type SecretSetValues,
	type SecretShape,
	type SecretSpec
} from './spec'

export type PublicConfig<Shape extends SecretShape = SecretShape> = Pick<
	SecretSet<Shape>,
	'spec' | 'get' | 'require' | 'values' | 'sources'
>

/**
 * Read only explicitly listed public values. No process globals, secret loader,
 * environment writes, or async initialization; safe in frontend tooling.
 */
export function readPublicConfig<
	const Input extends SecretSpec<SecretShape, boolean> | SecretKeysInput
>(
	input: Input,
	values: object,
	options: { readonly environment?: SecretEnvironmentOption | undefined } = {}
): PublicConfig<InferSecretShape<Input>> {
	type Shape = InferSecretShape<Input>
	type K = keyof Shape & string

	const spec = (
		isSecretSpec(input)
			? input
			: createSpecObject(normalizeSecretShape(input), undefined)
	) as SecretSpec<Shape>
	const allKeys = Object.keys(spec.keys) as K[]

	for (const key of allKeys) {
		if (spec.keys[key]!.schema) {
			throw new SecretLoadError(
				'CONFIGURATION',
				`readPublicConfig is synchronous and does not support per-key schemas (key ${key}).`
			)
		}
	}

	const environment =
		options.environment !== undefined
			? resolveSecretEnvironment(options.environment)
			: 'dev'
	const source = values as Record<string, unknown>

	// Read each listed key once, so getters cannot change between check and use.
	const snapshot: Record<string, string | undefined> = Object.create(null)
	const sources: Record<string, string> = Object.create(null)

	for (const key of allKeys) {
		const raw = Object.hasOwn(source, key) ? source[key] : undefined
		const fallback = spec.keys[key]!.default

		// A blank value counts as unset, as it does when a set loads.
		if (typeof raw === 'string' && raw.trim() !== '') {
			snapshot[key] = raw
			sources[key] = 'public config'
		} else if (fallback !== undefined) {
			snapshot[key] = fallback
			sources[key] = 'default'
		} else {
			snapshot[key] = undefined
		}
	}

	const missing = allKeys.filter(
		(key) =>
			isKeyRequiredInEnvironment(spec.keys[key]!, environment) &&
			snapshot[key] === undefined
	)

	if (missing.length) {
		throw new SecretLoadError(
			'MISSING_SECRETS',
			`Missing required public configuration: ${missing.join(', ')}`
		)
	}

	return {
		spec,
		get(key) {
			if (!Object.hasOwn(spec.keys, key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Public key ${key} is not configured.`
				)
			}

			return snapshot[key] as SecretDescriptorValue<Shape[typeof key]>
		},
		require(key) {
			const value = this.get(key)

			if (value === undefined) {
				throw new SecretLoadError(
					'MISSING_SECRETS',
					`Missing public configuration: ${key}`
				)
			}

			return value as SecretDescriptorRequiredValue<Shape[typeof key]>
		},
		values: () =>
			Object.fromEntries(
				allKeys.map((key) => [key, snapshot[key]])
			) as SecretSetValues<Shape>,
		sources: () =>
			Object.fromEntries(Object.entries(sources)) as SecretSetSources<Shape>
	}
}

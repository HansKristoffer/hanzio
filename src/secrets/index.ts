import {
	createSecretSet as createCoreSecretSet,
	type CommonSecretSetOptions,
	type LazySecretSet,
	type SecretSet,
	type SecretSetLoader
} from './core'
import { MAX_SECRET_TIMEOUT_MS } from './deadline'
import {
	getProcessEnvironment,
	resolveSecretEnvironment,
	type SecretEnvironment
} from './environment'
import { SecretLoadError } from './errors'
import { loadInfisicalSecrets } from './infisical'
import {
	DEFAULT_INFISICAL_SITE_URL,
	type InfisicalAuthMode,
	type InfisicalProjectOptions
} from './infisical-config'
import {
	buildInfisicalSpec,
	createSpecObject,
	isKeyInInfisicalForEnvironment,
	isSecretSpec,
	normalizeSecretShape,
	type NormalizeSecretShape,
	type PartialInfisicalOptions,
	type SecretKeysInput,
	type SecretShape,
	type SecretSpec,
	type SecretSpecInfisical
} from './spec'

export * from './core'
export * from './infisical'
export * from './loaders'
export type { SecretRequestOptions } from './deadline'
export {
	DEFAULT_INFISICAL_SITE_URL,
	type InfisicalAuthMode,
	type InfisicalProjectOptions,
	type InfisicalScope
} from './infisical-config'

type InfisicalSecretSetLoaderOptions<K extends string> =
	InfisicalProjectOptions & {
		readonly auth?: InfisicalAuthMode | undefined
		readonly clientIdEnvKey?: string | undefined
		readonly clientSecretEnvKey?: string | undefined
		/** Replaces Infisical, for example `processEnvLoader` in tests. */
		readonly loader?: SecretSetLoader<NoInfer<K>> | undefined
	}

export type InfisicalDefineSecretSetOptions<K extends string = string> =
	CommonSecretSetOptions & InfisicalSecretSetLoaderOptions<K>

export type DefineSecretSetOptions<K extends string = string> =
	CommonSecretSetOptions &
		(
			| InfisicalSecretSetLoaderOptions<K>
			| { readonly loader: SecretSetLoader<NoInfer<K>> }
		)

export type SecretSetOverrides<K extends string = string> =
	CommonSecretSetOptions &
		PartialInfisicalOptions & {
			readonly loader?: SecretSetLoader<NoInfer<K>> | undefined
		}

export function getSecretEnvironment(): SecretEnvironment {
	return resolveSecretEnvironment(
		undefined,
		getProcessEnvironment()
	) as SecretEnvironment
}

function mergeInfisicalOptions(
	base: SecretSpecInfisical | undefined,
	overrides: PartialInfisicalOptions | undefined
): PartialInfisicalOptions {
	return {
		organizationId: overrides?.organizationId ?? base?.organizationId,
		projectId: overrides?.projectId ?? base?.projectId,
		siteUrl: overrides?.siteUrl ?? base?.siteUrl,
		secretPath: overrides?.secretPath ?? base?.secretPath,
		auth: overrides?.auth ?? base?.auth,
		clientIdEnvKey: overrides?.clientIdEnvKey ?? base?.clientIdEnvKey,
		clientSecretEnvKey:
			overrides?.clientSecretEnvKey ?? base?.clientSecretEnvKey
	}
}

export function createSecretSet<Shape extends SecretShape>(
	spec: SecretSpec<Shape, true>,
	options?: SecretSetOverrides<keyof Shape & string>
): LazySecretSet<Shape>
export function createSecretSet<Shape extends SecretShape>(
	spec: SecretSpec<Shape, false>,
	options: DefineSecretSetOptions<keyof Shape & string>
): LazySecretSet<Shape>
export function createSecretSet<const Input extends SecretKeysInput>(
	keys: Input,
	options: DefineSecretSetOptions<keyof NormalizeSecretShape<Input> & string>
): LazySecretSet<NormalizeSecretShape<Input>>
export function createSecretSet(
	input: SecretSpec<SecretShape, boolean> | SecretKeysInput,
	options: SecretSetOverrides<string> = {}
): LazySecretSet<SecretShape> {
	const baseSpec = isSecretSpec(input) ? input : undefined
	const shape = baseSpec
		? baseSpec.keys
		: normalizeSecretShape(input as SecretKeysInput)
	const mergedInfisical = mergeInfisicalOptions(baseSpec?.infisical, options)

	let loader = options.loader
	let resolvedInfisical: SecretSpecInfisical | undefined

	if (!loader) {
		// Without a loader only the Infisical variant fits. Validate even when
		// environment overrides satisfy every key.
		resolvedInfisical = buildInfisicalSpec(mergedInfisical, true)

		if (!resolvedInfisical) {
			throw new SecretLoadError(
				'CONFIGURATION',
				'Infisical organizationId and projectId are required unless a custom loader is provided.'
			)
		}

		loader = createDefaultInfisicalLoader(shape, resolvedInfisical)
	} else {
		// Preserve Infisical metadata on `spec` even when a conditional loader
		// replaces it (e.g. `processEnvLoader` in tests), so tooling can inspect it.
		resolvedInfisical =
			buildInfisicalSpec(mergedInfisical, false) ?? baseSpec?.infisical
	}

	const spec = createSpecObject(shape, resolvedInfisical, baseSpec?.name)

	// Supply process.env only from this Node/Bun entry point, keeping the core portable.
	return createCoreSecretSet(
		spec,
		{ ...options, loader },
		getProcessEnvironment()
	)
}

function createDefaultInfisicalLoader(
	shape: SecretShape,
	infisical: SecretSpecInfisical
): SecretSetLoader<string> {
	return (context) => {
		const infisicalKeys = context.keys.filter((key) => {
			const descriptor = shape[key]

			return descriptor
				? isKeyInInfisicalForEnvironment(descriptor, context.environment)
				: true
		})

		if (infisicalKeys.length === 0) {
			return Promise.resolve({})
		}

		return loadInfisicalSecrets({
			...context,
			keys: infisicalKeys,
			timeoutMs: MAX_SECRET_TIMEOUT_MS,
			projectId: infisical.projectId,
			organizationId: infisical.organizationId,
			siteUrl: infisical.siteUrl ?? DEFAULT_INFISICAL_SITE_URL,
			secretPath: infisical.secretPath,
			auth: infisical.auth,
			clientIdEnvKey: infisical.clientIdEnvKey ?? 'INFISICAL_CLIENT_ID',
			clientSecretEnvKey:
				infisical.clientSecretEnvKey ?? 'INFISICAL_CLIENT_SECRET'
		})
	}
}

/** Eager API: load immediately and fail before application startup. */
export async function defineSecretSet<Shape extends SecretShape>(
	spec: SecretSpec<Shape, true>,
	options?: SecretSetOverrides<keyof Shape & string>
): Promise<SecretSet<Shape>>
export async function defineSecretSet<Shape extends SecretShape>(
	spec: SecretSpec<Shape, false>,
	options: DefineSecretSetOptions<keyof Shape & string>
): Promise<SecretSet<Shape>>
export async function defineSecretSet<const Input extends SecretKeysInput>(
	keys: Input,
	options: DefineSecretSetOptions<keyof NormalizeSecretShape<Input> & string>
): Promise<SecretSet<NormalizeSecretShape<Input>>>
export async function defineSecretSet(
	input: SecretSpec<SecretShape, boolean> | SecretKeysInput,
	options?: SecretSetOverrides<string>
): Promise<SecretSet<SecretShape>> {
	return createSecretSet(input as SecretSpec<SecretShape, true>, options).load()
}

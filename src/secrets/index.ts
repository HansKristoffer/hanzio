import {
	createSecretSet as createCoreSecretSet,
	type LazySecretSet,
	type CommonSecretSetOptions,
	type SecretSet,
	type SecretSetLoader
} from './core'
import { MAX_SECRET_TIMEOUT_MS } from './deadline'
import {
	getProcessEnvironment,
	resolveSecretEnvironment,
	type SecretEnvironment
} from './environment'
import {
	DEFAULT_INFISICAL_SITE_URL,
	loadInfisicalSecrets,
	type InfisicalAuthMode
} from './infisical'
import {
	validateInfisicalAuthMode,
	validateInfisicalProject,
	type InfisicalProjectOptions
} from './infisical-config'

export * from './core'
export * from './infisical'
export * from './loaders'
export type { SecretRequestOptions } from './deadline'

type InfisicalSecretSetLoaderOptions<
	K extends string,
	O extends string = never
> = InfisicalProjectOptions & {
	readonly auth?: InfisicalAuthMode | undefined
	readonly clientIdEnvKey?: string | undefined
	readonly clientSecretEnvKey?: string | undefined
	/** Replaces Infisical, for example `processEnvLoader` in tests. */
	readonly loader?: SecretSetLoader<NoInfer<K | O>> | undefined
}

export type InfisicalDefineSecretSetOptions<
	K extends string = string,
	Parsed = Record<K, string>,
	O extends string = never
> = CommonSecretSetOptions<K, Parsed, O> & InfisicalSecretSetLoaderOptions<K, O>

export type DefineSecretSetOptions<
	K extends string,
	Parsed = Record<K, string>,
	O extends string = never
> = CommonSecretSetOptions<K, Parsed, O> &
	(
		| InfisicalSecretSetLoaderOptions<K, O>
		| { readonly loader: SecretSetLoader<NoInfer<K | O>> }
	)

export function getSecretEnvironment(): SecretEnvironment {
	return resolveSecretEnvironment(
		undefined,
		getProcessEnvironment()
	) as SecretEnvironment
}

export function createSecretSet<
	const Keys extends readonly string[],
	Parsed = Record<Keys[number], string>,
	const O extends string = never
>(
	keys: Keys,
	options: DefineSecretSetOptions<Keys[number], Parsed, O>
): LazySecretSet<Keys[number], Parsed, O> {
	let loader = options.loader

	if (!loader) {
		// Without a loader only the Infisical variant fits. Validate even when
		// environment overrides satisfy every key.
		const infisical = options as InfisicalDefineSecretSetOptions<
			Keys[number],
			Parsed,
			O
		>

		validateInfisicalProject(infisical)
		validateInfisicalAuthMode(infisical.auth)
		loader = createDefaultInfisicalLoader(infisical)
	}

	// Supply process.env only from this Node/Bun entry point, keeping the core portable.
	return createCoreSecretSet(
		keys,
		{ ...options, loader },
		getProcessEnvironment()
	)
}

function createDefaultInfisicalLoader<
	K extends string,
	Parsed,
	O extends string
>(
	options: InfisicalDefineSecretSetOptions<K, Parsed, O>
): SecretSetLoader<K | O> {
	return (context) =>
		loadInfisicalSecrets({
			...context,
			timeoutMs: MAX_SECRET_TIMEOUT_MS,
			projectId: options.projectId,
			organizationId: options.organizationId,
			siteUrl: options.siteUrl ?? DEFAULT_INFISICAL_SITE_URL,
			secretPath: options.secretPath,
			auth: options.auth,
			clientIdEnvKey: options.clientIdEnvKey ?? 'INFISICAL_CLIENT_ID',
			clientSecretEnvKey:
				options.clientSecretEnvKey ?? 'INFISICAL_CLIENT_SECRET'
		})
}

/** Compatibility API: load immediately and fail before application startup. */
export async function defineSecretSet<
	const Keys extends readonly string[],
	Parsed = Record<Keys[number], string>,
	const O extends string = never
>(
	keys: Keys,
	options: DefineSecretSetOptions<Keys[number], Parsed, O>
): Promise<SecretSet<Keys[number], Parsed, O>> {
	return createSecretSet(keys, options).load()
}

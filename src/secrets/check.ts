import { createTaskPool } from '../promise'
import type { SecretSet } from './core'
import { type SecretRequestOptions, withSecretDeadline } from './deadline'
import type { SecretEnvironment } from './environment'
import { SecretLoadError } from './errors'
import {
	type InfisicalFolderSnapshot,
	type InfisicalTokenCache,
	loadInfisicalFolder
} from './infisical'
import {
	DEFAULT_INFISICAL_SITE_URL,
	type InfisicalAuthMode,
	validateInfisicalAuthMode,
	validateInfisicalProject
} from './infisical-config'
import {
	isKeyInInfisicalForEnvironment,
	isKeyRequiredInEnvironment,
	isSecretSpec,
	normalizeSecretEnvironments,
	type SecretShape,
	type SecretSpec,
	type SecretSpecInfisical
} from './spec'

const DEFAULT_ENVIRONMENTS: readonly SecretEnvironment[] = [
	'dev',
	'staging',
	'prod'
]

export type SecretSpecSource =
	| SecretSpec<SecretShape, boolean>
	| Pick<SecretSet<SecretShape>, 'spec'>

export type SecretCheckSet =
	| SecretSpecSource
	| {
			readonly name?: string | undefined
			readonly spec: SecretSpecSource
			readonly environments?: readonly SecretEnvironment[] | undefined
			readonly checkValues?: boolean | readonly SecretEnvironment[] | undefined
	  }

export type SecretsConfig = {
	readonly sets: readonly SecretCheckSet[]
	/** Default `['dev', 'staging', 'prod']`. */
	readonly environments?: readonly SecretEnvironment[] | undefined
	/**
	 * Fetch plaintext values to check empty strings and per-key schemas (needs
	 * `readValue`). Default `false` (metadata-only, safe with `describeSecret`).
	 */
	readonly checkValues?: boolean | readonly SecretEnvironment[] | undefined
	readonly auth?: InfisicalAuthMode | undefined
	readonly clientIdEnvKey?: string | undefined
	readonly clientSecretEnvKey?: string | undefined
}

export type CheckSecretSetsOptions = SecretRequestOptions & {
	readonly environments?: readonly SecretEnvironment[] | undefined
	readonly checkValues?: boolean | undefined
	readonly unused?: boolean | undefined
	readonly auth?: InfisicalAuthMode | undefined
}

export type SecretCheckIssue = {
	readonly set: string
	readonly environment?: string | undefined
	readonly projectId?: string | undefined
	readonly secretPath?: string | undefined
	readonly kind: 'missing' | 'empty' | 'invalid' | 'configuration' | 'fetch'
	readonly keys?: readonly string[] | undefined
	readonly message: string
}

export type SecretCheckSummary = {
	readonly set: string
	readonly projectId: string
	readonly secretPath: string
	readonly environment: string
	readonly mode: 'keys' | 'values'
	/** Keys checked: required keys, or every Infisical key in `values` mode. */
	readonly checkedCount: number
	/** Required keys in this environment that Infisical has. */
	readonly requiredCount: number
	/** Optional keys Infisical has (with a value that is not blank in `values` mode). */
	readonly optionalPresent: readonly string[]
	/** Optional keys Infisical lacks in this environment. */
	readonly optionalMissing: readonly string[]
	readonly ok: boolean
}

export type SecretUnusedKeys = {
	readonly projectId: string
	readonly secretPath: string
	readonly environment: string
	readonly keys: readonly string[]
}

export type SecretCheckResult = {
	readonly ok: boolean
	readonly issues: readonly SecretCheckIssue[]
	readonly summaries: readonly SecretCheckSummary[]
	readonly unused: readonly SecretUnusedKeys[]
}

/** Types a `secrets.config.ts` default export. */
export function defineSecretsConfig<const Config extends SecretsConfig>(
	config: Config
): Config {
	return config
}

type FolderCheck = {
	readonly infisical: SecretSpecInfisical
	readonly environment: SecretEnvironment
	readonly auth: InfisicalAuthMode | undefined
	readonly clientIdEnvKey: string
	readonly clientSecretEnvKey: string
	readonly declaredKeys: Set<string>
	viewSecretValue: boolean
	snapshot?: InfisicalFolderSnapshot | undefined
	error?: unknown
}

type SetEnvCheck = {
	readonly name: string
	readonly spec: SecretSpec<SecretShape, boolean>
	readonly environment: SecretEnvironment
	readonly checkValues: boolean
	readonly infisicalKeys: readonly string[]
	readonly requiredKeys: readonly string[]
	readonly folder: FolderCheck | undefined
}

function unwrapSpec(
	source: unknown,
	index: number
): SecretSpec<SecretShape, boolean> {
	if (isSecretSpec(source)) return source

	if (
		typeof source === 'object' &&
		source !== null &&
		'spec' in source &&
		isSecretSpec((source as { spec?: unknown }).spec)
	) {
		return (source as { spec: SecretSpec<SecretShape, boolean> }).spec
	}

	throw new SecretLoadError(
		'CONFIGURATION',
		`Invalid secret set entry at index ${index}. Pass a SecretSpec, SecretSet, or { name, spec }.`
	)
}

function normalizeCheckValues(
	value: boolean | readonly SecretEnvironment[] | undefined,
	fallback: boolean | readonly SecretEnvironment[],
	field: string
): boolean | readonly SecretEnvironment[] {
	const resolved = value ?? fallback

	if (Array.isArray(resolved)) {
		normalizeSecretEnvironments(resolved, field, true)
	}

	return resolved
}

function formatFetchError(error: unknown, folder: FolderCheck): string {
	const base =
		error instanceof SecretLoadError
			? error.message
			: 'Failed to read secrets from Infisical.'
	const permission = folder.viewSecretValue ? 'readValue' : 'describeSecret'
	const needsGuidance =
		error instanceof SecretLoadError &&
		(error.code === 'AUTHENTICATION' ||
			error.code === 'CLI' ||
			(error.code === 'HTTP' && (error.status === 401 || error.status === 403)))

	if (!needsGuidance) return base

	const hints = [
		!base.includes(permission) &&
			`For CI, set ${folder.clientIdEnvKey} and ${folder.clientSecretEnvKey} for a machine identity with ${permission} permission.`,
		!base.includes('infisical login') &&
			`Locally, run infisical login --domain=${folder.infisical.siteUrl}.`
	].filter(Boolean)

	return hints.length ? `${base} ${hints.join(' ')}` : base
}

/**
 * Verify declared secret sets against Infisical across environments.
 * Defaults to metadata-only listing (`viewSecretValue: false`), safe with
 * `describeSecret`-only RBAC on `prod` and `staging`.
 */
export async function checkSecretSets(
	config: SecretsConfig,
	options: CheckSecretSetsOptions = {}
): Promise<SecretCheckResult> {
	validateInfisicalAuthMode(config.auth)
	validateInfisicalAuthMode(options.auth)

	const defaultEnvs =
		config.environments !== undefined
			? normalizeSecretEnvironments(config.environments, 'config.environments')
			: DEFAULT_ENVIRONMENTS
	const filterEnvs =
		options.environments !== undefined
			? normalizeSecretEnvironments(options.environments, 'environments')
			: undefined
	const defaultCheckValues = normalizeCheckValues(
		config.checkValues,
		false,
		'config.checkValues'
	)

	const issues: SecretCheckIssue[] = []
	const summaries: SecretCheckSummary[] = []
	const unused: SecretUnusedKeys[] = []
	const folders = new Map<string, FolderCheck>()
	const checks: SetEnvCheck[] = []
	const knownEnvs = new Set<SecretEnvironment>()

	for (const [index, entry] of config.sets.entries()) {
		const isDirect =
			isSecretSpec(entry) ||
			(typeof entry === 'object' &&
				entry !== null &&
				'get' in entry &&
				typeof (entry as { get?: unknown }).get === 'function')
		const wrapped = isDirect
			? undefined
			: (entry as Exclude<SecretCheckSet, SecretSpecSource>)
		const spec = unwrapSpec(wrapped ? wrapped.spec : entry, index)
		const name = wrapped?.name ?? spec.name ?? `set-${index + 1}`
		const entryEnvs =
			wrapped?.environments !== undefined
				? normalizeSecretEnvironments(
						wrapped.environments,
						`sets[${index}].environments`
					)
				: defaultEnvs
		const entryCheckValues = normalizeCheckValues(
			wrapped?.checkValues,
			defaultCheckValues,
			`sets[${index}].checkValues`
		)
		const environments = filterEnvs
			? entryEnvs.filter((env) => filterEnvs.includes(env))
			: entryEnvs

		for (const env of entryEnvs) knownEnvs.add(env)
		const allKeys = Object.keys(spec.keys)
		const infisical = spec.infisical

		if (!infisical) {
			if (
				environments.some((env) =>
					allKeys.some((key) =>
						isKeyInInfisicalForEnvironment(spec.keys[key]!, env)
					)
				)
			) {
				issues.push({
					set: name,
					kind: 'configuration',
					message: `Set "${name}" has Infisical keys but no Infisical project configuration.`
				})
			}

			continue
		}

		try {
			validateInfisicalProject(infisical)
			validateInfisicalAuthMode(infisical.auth)
		} catch (error) {
			issues.push({
				set: name,
				projectId: infisical.projectId,
				secretPath: infisical.secretPath,
				kind: 'configuration',
				message:
					error instanceof SecretLoadError
						? error.message
						: 'Invalid Infisical project configuration.'
			})
			continue
		}

		const auth = options.auth ?? config.auth ?? infisical.auth
		const clientIdEnvKey =
			config.clientIdEnvKey ?? infisical.clientIdEnvKey ?? 'INFISICAL_CLIENT_ID'
		const clientSecretEnvKey =
			config.clientSecretEnvKey ??
			infisical.clientSecretEnvKey ??
			'INFISICAL_CLIENT_SECRET'
		const siteUrl = infisical.siteUrl || DEFAULT_INFISICAL_SITE_URL
		const secretPath = infisical.secretPath || '/'

		for (const environment of environments) {
			const infisicalKeys = allKeys.filter((key) =>
				isKeyInInfisicalForEnvironment(spec.keys[key]!, environment)
			)
			const requiredKeys = infisicalKeys.filter((key) =>
				isKeyRequiredInEnvironment(spec.keys[key]!, environment)
			)
			const checkValues =
				options.checkValues === true ||
				entryCheckValues === true ||
				(Array.isArray(entryCheckValues) &&
					entryCheckValues.includes(environment))
			// Optional keys are fetched too, so the summary can say which are set.
			const needsFetch = infisicalKeys.length > 0 || options.unused === true

			let folder: FolderCheck | undefined

			if (needsFetch) {
				const folderKey = [
					siteUrl,
					infisical.organizationId,
					infisical.projectId,
					secretPath,
					environment,
					auth ?? 'auto',
					clientIdEnvKey,
					clientSecretEnvKey
				].join('\0')

				folder = folders.get(folderKey)
				if (folder) {
					folder.viewSecretValue = folder.viewSecretValue || checkValues
				} else {
					folder = {
						infisical: { ...infisical, siteUrl, secretPath },
						environment,
						auth,
						clientIdEnvKey,
						clientSecretEnvKey,
						declaredKeys: new Set(),
						viewSecretValue: checkValues
					}
					folders.set(folderKey, folder)
				}

				for (const key of infisicalKeys) folder.declaredKeys.add(key)
			}

			checks.push({
				name,
				spec,
				environment,
				checkValues,
				infisicalKeys,
				requiredKeys,
				folder
			})
		}
	}

	// A filter no set covers would check nothing and pass, which hides a typo
	// or a missing environment in the config.
	const unknownEnvs = filterEnvs?.filter((env) => !knownEnvs.has(env)) ?? []

	if (unknownEnvs.length) {
		const known = DEFAULT_ENVIRONMENTS.filter((env) => knownEnvs.has(env))

		throw new SecretLoadError(
			'CONFIGURATION',
			`No secret set checks ${unknownEnvs.join(', ')}. Known environments: ${known.join(', ') || 'none'}.`
		)
	}

	if (folders.size > 0) {
		await withSecretDeadline(options, async (signal) => {
			// Share Universal Auth logins and CLI org exchanges within this check run.
			const tokenCache: InfisicalTokenCache = new Map()
			const pool = createTaskPool({
				concurrency: 4,
				signal,
				stopOnError: false
			})

			await Promise.all(
				[...folders.values()].map((folder) =>
					pool.run(async () => {
						try {
							folder.snapshot = await loadInfisicalFolder({
								...folder.infisical,
								environment: folder.environment,
								auth: folder.auth,
								clientIdEnvKey: folder.clientIdEnvKey,
								clientSecretEnvKey: folder.clientSecretEnvKey,
								viewSecretValue: folder.viewSecretValue,
								tokenCache,
								signal
							})
						} catch (error) {
							folder.error = error
						}
					})
				)
			)
		})
	}

	for (const check of checks) {
		const { projectId, secretPath } = check.spec.infisical!
		const mode = check.checkValues ? 'values' : 'keys'
		const issueBase = {
			set: check.name,
			environment: check.environment,
			projectId,
			secretPath
		}

		const optionalKeys = check.infisicalKeys.filter(
			(key) => !check.requiredKeys.includes(key)
		)

		if (!check.folder) {
			summaries.push({
				...issueBase,
				mode,
				checkedCount: 0,
				requiredCount: 0,
				optionalPresent: [],
				optionalMissing: [],
				ok: true
			})
			continue
		}

		if (check.folder.error || !check.folder.snapshot) {
			issues.push({
				...issueBase,
				kind: 'fetch',
				message: formatFetchError(check.folder.error, check.folder)
			})
			summaries.push({
				...issueBase,
				mode,
				checkedCount: check.requiredKeys.length,
				requiredCount: 0,
				optionalPresent: [],
				optionalMissing: optionalKeys,
				ok: false
			})
			continue
		}

		const { snapshot } = check.folder
		const remoteKeys = new Set(snapshot.keys)
		const values = check.checkValues ? snapshot.values : undefined
		// A blank value loads as missing, so it is only set when it is not blank.
		const isSet = (key: string) =>
			remoteKeys.has(key) && (!values || (values.get(key)?.trim() ?? '') !== '')
		const missing = check.requiredKeys.filter((key) => !remoteKeys.has(key))
		const empty = values
			? check.requiredKeys.filter((key) => remoteKeys.has(key) && !isSet(key))
			: []
		const invalid: string[] = []

		if (check.checkValues && snapshot.values) {
			for (const key of check.infisicalKeys) {
				const schema = check.spec.keys[key]!.schema
				const value = snapshot.values.get(key)
				if (!schema || !value?.trim()) continue

				try {
					const parsed = await schema.parseAsync(value)
					if (typeof parsed === 'object' && parsed !== null) {
						structuredClone(parsed)
					}
				} catch {
					invalid.push(key)
				}
			}
		}

		if (missing.length) {
			issues.push({
				...issueBase,
				kind: 'missing',
				keys: missing,
				message: `Missing required Infisical key(s): ${missing.join(', ')}`
			})
		}

		if (empty.length) {
			issues.push({
				...issueBase,
				kind: 'empty',
				keys: empty,
				message: `Empty required Infisical key(s): ${empty.join(', ')}`
			})
		}

		if (invalid.length) {
			issues.push({
				...issueBase,
				kind: 'invalid',
				keys: invalid,
				message: `Schema validation failed for Infisical key(s): ${invalid.join(', ')}. Values are omitted.`
			})
		}

		summaries.push({
			...issueBase,
			mode,
			checkedCount: check.checkValues
				? check.infisicalKeys.length
				: check.requiredKeys.length,
			requiredCount: check.requiredKeys.filter(isSet).length,
			optionalPresent: optionalKeys.filter(isSet),
			optionalMissing: optionalKeys.filter((key) => !isSet(key)),
			ok: missing.length === 0 && empty.length === 0 && invalid.length === 0
		})
	}

	if (options.unused) {
		for (const folder of folders.values()) {
			if (!folder.snapshot) continue

			const extra = folder.snapshot.keys.filter(
				(key) => !folder.declaredKeys.has(key)
			)

			if (extra.length) {
				unused.push({
					projectId: folder.infisical.projectId,
					secretPath: folder.infisical.secretPath,
					environment: folder.environment,
					keys: extra
				})
			}
		}
	}

	return { ok: issues.length === 0, issues, summaries, unused }
}

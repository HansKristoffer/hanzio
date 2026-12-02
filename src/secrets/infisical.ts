import { z } from 'zod'
import {
	createApiClient,
	HttpResponseError,
	NetworkError,
	type OnRetryContext,
	RequestTimeoutError
} from '../api-wrapper'
import { exponentialBackoff } from '../promise'
import type { SecretRetry } from './core'
import { type SecretRequestOptions, withSecretDeadline } from './deadline'
import { getProcessEnvironment } from './environment'
import { SecretLoadError } from './errors'
import { readInfisicalCliToken } from './infisical-cli'
import {
	DEFAULT_INFISICAL_SITE_URL,
	type InfisicalAuthMode,
	type InfisicalProjectOptions,
	type InfisicalScope,
	validateInfisicalAuthMode,
	validateInfisicalScope
} from './infisical-config'
import { readInfisicalIdentityFile } from './infisical-identity-file'
import { parseInfisicalSessionToken } from './infisical-session'

export { DEFAULT_INFISICAL_SITE_URL, type InfisicalAuthMode }

type ReportRetry = {
	readonly reportRetry?: ((retry: SecretRetry) => void) | undefined
}

const defaultFetch = globalThis.fetch

// Validate provider responses before exposing any values to a secret set.
const infisicalAuthResponseSchema = /* @__PURE__ */ z.object({
	accessToken: z.string()
})
const infisicalSecretSchema = /* @__PURE__ */ z.object({
	secretKey: z.string(),
	secretValue: z.string().nullable().optional(),
	secretValueHidden: z.boolean().optional()
})
const infisicalImportedSecretsSchema = /* @__PURE__ */ z.object({
	secrets: /* @__PURE__ */ z.array(infisicalSecretSchema)
})
const infisicalSecretsResponseSchema = /* @__PURE__ */ z.object({
	secrets: /* @__PURE__ */ z.array(infisicalSecretSchema),
	imports: /* @__PURE__ */ z.array(infisicalImportedSecretsSchema).optional()
})
const selectOrganizationHeadersSchema = /* @__PURE__ */ z.object({
	Authorization: z.string(),
	'User-Agent': z.string()
})
const selectOrganizationBodySchema = /* @__PURE__ */ z.object({
	organizationId: z.string()
})
const selectOrganizationResponseSchema = /* @__PURE__ */ z.object({
	token: z.string().optional(),
	isMfaEnabled: z.boolean().optional()
})
const loginBodySchema = /* @__PURE__ */ z.object({
	clientId: z.string(),
	clientSecret: z.string()
})
const listSecretsHeadersSchema = /* @__PURE__ */ z.object({
	Authorization: z.string()
})
const listSecretsQuerySchema = /* @__PURE__ */ z.object({
	projectId: z.string(),
	environment: z.string(),
	secretPath: z.string(),
	viewSecretValue: z.boolean(),
	expandSecretReferences: z.boolean(),
	includeImports: z.boolean()
})

type ClientCredentials = {
	readonly clientId: string
	readonly clientSecret: string
}

/** Ephemeral per-run token cache passed by `checkSecretSets` (all targets share one signal). */
export type InfisicalTokenCache = Map<string, Promise<string>>

export type InfisicalFolderSnapshot = {
	readonly keys: readonly string[]
	readonly values?: ReadonlyMap<string, string> | undefined
}

function cachedToken(
	cache: InfisicalTokenCache | undefined,
	key: string,
	acquire: () => Promise<string>
): Promise<string> {
	if (!cache) return acquire()

	const hit = cache.get(key)
	if (hit) return hit

	const pending = acquire().catch((error) => {
		if (cache.get(key) === pending) cache.delete(key)
		throw error
	})
	cache.set(key, pending)

	return pending
}

function normalizeSiteUrlKey(siteUrl: string): string {
	try {
		const url = new URL(siteUrl)

		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
	} catch {
		return siteUrl.replace(/\/+$/, '')
	}
}

export async function fetchInfisicalSecrets<K extends string>(
	options: InfisicalScope<K> & ReportRetry & ClientCredentials
): Promise<Partial<Record<K, string>>> {
	validateInfisicalScope(options)

	return withSecretDeadline(options, async (signal) => {
		const snapshot = await fetchFolderWithClientCredentials(
			{ ...options, viewSecretValue: true, signal },
			'the client id and secret'
		)

		return filterRequestedValues(snapshot.values, options.keys)
	})
}

/**
 * Takes a spec's Infisical options as they are (`{ ...spec.infisical, keys,
 * environment }`). `siteUrl`, `clientIdEnvKey` and `clientSecretEnvKey`
 * default as they do for a set.
 */
export type LoadInfisicalSecretsFromEnvOptions<K extends string> = Omit<
	InfisicalScope<K>,
	'siteUrl'
> &
	ReportRetry & {
		readonly siteUrl?: string | undefined
		/** Default `INFISICAL_CLIENT_ID`. */
		readonly clientIdEnvKey?: string | undefined
		/** Default `INFISICAL_CLIENT_SECRET`. */
		readonly clientSecretEnvKey?: string | undefined
		readonly auth?: InfisicalAuthMode | undefined
		readonly reportSource?: ((source: string) => void) | undefined
	}

export async function loadInfisicalSecrets<K extends string>(
	options: LoadInfisicalSecretsFromEnvOptions<K>
): Promise<Partial<Record<K, string>>> {
	const snapshot = await loadInfisicalFolder({
		...options,
		viewSecretValue: true
	})

	return filterRequestedValues(snapshot.values, options.keys)
}

export type ListInfisicalSecretKeysOptions = InfisicalProjectOptions &
	SecretRequestOptions &
	ReportRetry & {
		readonly environment: string
		readonly auth?: InfisicalAuthMode | undefined
		readonly clientIdEnvKey?: string | undefined
		readonly clientSecretEnvKey?: string | undefined
		readonly reportSource?: ((source: string) => void) | undefined
	}

/**
 * List secret key names without requesting plaintext values
 * (`viewSecretValue: false`, `expandSecretReferences: false`, `includeImports: true`).
 * Safe with Infisical `describeSecret`-only RBAC.
 */
export async function listInfisicalSecretKeys(
	options: ListInfisicalSecretKeysOptions
): Promise<readonly string[]> {
	const snapshot = await loadInfisicalFolder({
		...options,
		viewSecretValue: false
	})

	return snapshot.keys
}

/** Internal folder loader shared by `loadInfisicalSecrets`, `listInfisicalSecretKeys`, and `checkSecretSets`. */
export async function loadInfisicalFolder(
	options: ListInfisicalSecretKeysOptions & {
		readonly viewSecretValue: boolean
		readonly tokenCache?: InfisicalTokenCache | undefined
	}
): Promise<InfisicalFolderSnapshot> {
	const siteUrl = options.siteUrl ?? DEFAULT_INFISICAL_SITE_URL
	const clientIdEnvKey = options.clientIdEnvKey ?? 'INFISICAL_CLIENT_ID'
	const clientSecretEnvKey =
		options.clientSecretEnvKey ?? 'INFISICAL_CLIENT_SECRET'
	const mode = options.auth ?? 'auto'

	validateInfisicalScope({ ...options, siteUrl, keys: [] })
	validateInfisicalAuthMode(mode)

	return withSecretDeadline(options, async (signal) => {
		const env = getProcessEnvironment()

		// Environment credentials win; with neither set, a machine identity file
		// stands in for them (see readInfisicalIdentityFile).
		const fromEnv = Boolean(env?.[clientIdEnvKey] || env?.[clientSecretEnvKey])
		const file =
			mode === 'cli' || fromEnv
				? undefined
				: await readInfisicalIdentityFile(env, siteUrl, signal)
		const clientId = fromEnv ? env?.[clientIdEnvKey] : file?.clientId
		const clientSecret = fromEnv
			? env?.[clientSecretEnvKey]
			: file?.clientSecret

		signal.throwIfAborted()

		// Explicit modes take precedence. Auto mode uses HTTP only when both
		// credentials exist; a failed HTTP request must not switch accounts.
		const useHttp =
			mode === 'http' || (mode === 'auto' && Boolean(clientId && clientSecret))

		if (useHttp) {
			if (!clientId || !clientSecret) {
				const missing = [
					!clientId && clientIdEnvKey,
					!clientSecret && clientSecretEnvKey
				].filter(Boolean)

				throw new SecretLoadError(
					'AUTHENTICATION',
					`Infisical HTTP authentication requires both client credentials. Missing ${missing.join(' and ')}.`
				)
			}

			options.reportSource?.(
				file ? 'Infisical HTTP (identity file)' : 'Infisical HTTP'
			)

			return fetchFolderWithClientCredentials(
				{ ...options, siteUrl, clientId, clientSecret, signal },
				file
					? 'the clientId and clientSecret in the Infisical identity file'
					: `${clientIdEnvKey} and ${clientSecretEnvKey}`
			)
		}

		options.reportSource?.(
			`Infisical CLI session (organization=${options.organizationId} project=${options.projectId} environment=${options.environment})`
		)

		return fetchFolderWithCliSession({ ...options, siteUrl, signal })
	})
}

function filterRequestedValues<K extends string>(
	values: ReadonlyMap<string, string> | undefined,
	keys: readonly K[]
): Partial<Record<K, string>> {
	if (!values) return {}

	const wanted = new Set<string>(keys)

	return Object.fromEntries(
		[...values].filter(([key]) => wanted.has(key))
	) as Partial<Record<K, string>>
}

type FolderRequest = InfisicalProjectOptions &
	ReportRetry & {
		readonly environment: string
		readonly siteUrl: string
		readonly viewSecretValue: boolean
		readonly signal: AbortSignal
		readonly tokenCache?: InfisicalTokenCache | undefined
	}

/** `credentials` names where they came from, for a failed login's message. */
async function fetchFolderWithClientCredentials(
	options: FolderRequest & ClientCredentials,
	credentials: string
): Promise<InfisicalFolderSnapshot> {
	if (
		typeof options.clientId !== 'string' ||
		!options.clientId.trim() ||
		typeof options.clientSecret !== 'string' ||
		!options.clientSecret.trim()
	) {
		throw new SecretLoadError(
			'AUTHENTICATION',
			`Infisical HTTP authentication requires both client credentials. Check ${credentials}.`
		)
	}

	const { signal } = options
	let operation = 'login'

	try {
		const infisical = createInfisicalApiClient(
			options.siteUrl,
			options.reportRetry
		)
		const cacheKey = `login:${normalizeSiteUrlKey(options.siteUrl)}\0${options.clientId}\0${options.clientSecret}`
		const accessToken = await cachedToken(
			options.tokenCache,
			cacheKey,
			async () => {
				const { data } = await infisical.request('login', {
					signal,
					reqBody: {
						clientId: options.clientId,
						clientSecret: options.clientSecret
					}
				})

				return data.accessToken
			}
		)

		// Authentication and fetching share a deadline. Do not start a second
		// request if the caller cancelled while authentication was in progress.
		signal.throwIfAborted()
		operation = 'listSecrets'

		return await listInfisicalFolder(infisical, accessToken, options)
	} catch (error) {
		throwInfisicalHttpError(error, operation, signal, options, credentials)
	}
}

async function fetchFolderWithCliSession(
	options: FolderRequest
): Promise<InfisicalFolderSnapshot> {
	const { signal } = options
	const siteKey = normalizeSiteUrlKey(options.siteUrl)

	// The CLI reads its local session, so only the HTTP calls below retry.
	const baseToken = await cachedToken(
		options.tokenCache,
		`cli:${siteKey}`,
		() => readInfisicalCliToken(options)
	)

	signal.throwIfAborted()

	const session = parseInfisicalSessionToken(baseToken)
	const infisical = createInfisicalApiClient(
		options.siteUrl,
		options.reportRetry
	)
	let operation = 'selectOrganization'

	try {
		// JWT claims only guide routing; Infisical verifies authentication and access.
		// An already scoped session needs no exchange (or additional MFA challenge).
		const token =
			session.organizationId === options.organizationId
				? baseToken
				: await cachedToken(
						options.tokenCache,
						`org:${siteKey}\0${options.organizationId}`,
						async () => {
							const { data } = await infisical.request('selectOrganization', {
								signal,
								reqHeaders: {
									Authorization: `Bearer ${baseToken}`,
									'User-Agent': 'hanzio/secrets'
								},
								reqBody: { organizationId: options.organizationId }
							})

							signal.throwIfAborted()

							if (data.isMfaEnabled) {
								throw new SecretLoadError(
									'AUTHENTICATION',
									'Infisical requires MFA for this organization. Complete infisical login for the target organization and configured domain before loading secrets.',
									{ operation }
								)
							}

							if (!data.token) {
								throw new SecretLoadError(
									'AUTHENTICATION',
									'Infisical returned an empty user session token. Run infisical login for the configured domain.',
									{ operation }
								)
							}

							const scoped = parseInfisicalSessionToken(data.token)

							if (scoped.organizationId !== options.organizationId) {
								throw new SecretLoadError(
									'AUTHENTICATION',
									'Infisical returned a session for a different organization.',
									{ operation }
								)
							}

							// Keep the exchanged token local: concurrent sets must never share or
							// overwrite the CLI's persisted session or another organization's token.
							return data.token
						}
					)

		signal.throwIfAborted()
		operation = 'listSecrets'

		return await listInfisicalFolder(infisical, token, options)
	} catch (error) {
		throwInfisicalHttpError(error, operation, signal, options)
	}
}

async function listInfisicalFolder(
	infisical: ReturnType<typeof createInfisicalApiClient>,
	token: string,
	options: FolderRequest
): Promise<InfisicalFolderSnapshot> {
	const { data } = await infisical.request('listSecrets', {
		signal: options.signal,
		reqHeaders: { Authorization: `Bearer ${token}` },
		reqQuery: {
			environment: options.environment,
			projectId: options.projectId,
			secretPath: options.secretPath ?? '/',
			viewSecretValue: options.viewSecretValue,
			expandSecretReferences: options.viewSecretValue,
			includeImports: true
		}
	})

	// Apply imports first so native folder secrets win.
	const keySet = new Set<string>()
	const values = options.viewSecretValue ? new Map<string, string>() : undefined
	const allSecrets = [
		...(data.imports ?? []).flatMap((imported) => imported.secrets),
		...data.secrets
	]

	for (const entry of allSecrets) {
		keySet.add(entry.secretKey)

		if (values && typeof entry.secretValue === 'string') {
			values.set(entry.secretKey, entry.secretValue)
		}
	}

	const keys = [...keySet].sort()

	return values ? { keys, values } : { keys }
}

function throwInfisicalHttpError(
	error: unknown,
	operation: string,
	signal: AbortSignal,
	scope: FolderRequest,
	credentials?: string
): never {
	if (signal.aborted) {
		throw signal.reason
	}

	if (error instanceof SecretLoadError) {
		throw error
	}

	// API-wrapper errors can retain request bodies and raw responses.
	// Copy safe metadata only; never preserve the original error as a cause.
	const status = error instanceof HttpResponseError ? error.status : undefined
	const guidance = describeFix(operation, status, scope, credentials)

	throw new SecretLoadError(
		'HTTP',
		`Infisical HTTP ${operation} failed${status ? ` (status ${status})` : ''}.${guidance}`,
		{ operation, status }
	)
}

// Say what to fix. Names keys, IDs and paths only, never secret values.
function describeFix(
	operation: string,
	status: number | undefined,
	scope: FolderRequest,
	credentials?: string
): string {
	const denied = status === 401 || status === 403

	if (operation === 'login' && credentials && (denied || status === 400)) {
		return ` Check ${credentials}.`
	}

	if (operation === 'listSecrets' && status === 401) {
		return credentials
			? ` Check ${credentials}.`
			: ` Run infisical login --domain=${scope.siteUrl} and verify your session.`
	}

	if (operation === 'listSecrets' && (status === 403 || status === 404)) {
		if (!scope.viewSecretValue) {
			return credentials
				? ` The identity cannot list secret metadata for project ${scope.projectId}, environment ${scope.environment}, path ${scope.secretPath ?? '/'}. Grant describeSecret in Infisical RBAC for CI checks.`
				: ` The session cannot list secret metadata for project ${scope.projectId}, environment ${scope.environment}, path ${scope.secretPath ?? '/'}. Verify project access or run infisical login --domain=${scope.siteUrl}.`
		}

		return ` The identity cannot read project ${scope.projectId}, environment ${scope.environment}, path ${scope.secretPath ?? '/'}.`
	}

	if (operation === 'selectOrganization' && denied) {
		return ` Run infisical login --domain=${scope.siteUrl} for the target organization, then verify your access.`
	}

	return ''
}

// A process that boots during a short network outage should wait it out, not
// crash. Network errors, per-attempt timeouts, 429 and 5xx retry with capped,
// jittered backoff until the caller's deadline aborts the signal. Other 4xx
// responses, such as a wrong client secret, fail on the first answer.
function createInfisicalApiClient(
	siteUrl: string,
	reportRetry?: ((retry: SecretRetry) => void) | undefined
) {
	return createApiClient({
		name: 'infisical',
		baseApiUrls: {
			infisical: siteUrl
		},
		defaultBaseApiUrl: 'infisical',
		fetch: getFetch(),
		retries: Number.POSITIVE_INFINITY,
		// A blackholed connection must not use up the whole deadline in one attempt.
		timeoutMs: 10_000,
		retryDelayMs: (attempt) =>
			exponentialBackoff(attempt + 1, { baseMs: 500, maxMs: 5_000 }),
		// Also caps a Retry-After header.
		maxRetryDelayMs: 5_000,
		onRetry: (context) =>
			reportRetry?.({
				operation: context.endpoint?.replace(/^infisical\./, '') ?? 'request',
				attempt: context.nextAttempt,
				delayMs: context.delayMs,
				reason: describeRetryReason(context)
			}),
		endpoints: {
			// Internal endpoint also used by Infisical CLI init. Keep its contract
			// isolated here so upstream authentication changes have one integration point.
			selectOrganization: {
				method: 'POST',
				path: '/api/v3/auth/select-organization',
				reqHeadersSchema: selectOrganizationHeadersSchema,
				reqBodySchema: selectOrganizationBodySchema,
				resSchema: selectOrganizationResponseSchema,
				reqBodyFormat: 'json',
				// Selecting an organization and logging in change nothing on retry.
				idempotent: true
			},
			login: {
				method: 'POST',
				path: '/api/v1/auth/universal-auth/login',
				reqBodySchema: loginBodySchema,
				resSchema: infisicalAuthResponseSchema,
				reqBodyFormat: 'json',
				idempotent: true
			},
			listSecrets: {
				method: 'GET',
				path: '/api/v4/secrets',
				reqHeadersSchema: listSecretsHeadersSchema,
				reqQuerySchema: listSecretsQuerySchema,
				resSchema: infisicalSecretsResponseSchema
			}
		}
	})
}

// Raw errors can carry URLs, headers or bodies; keep a status, or a short code
// such as ECONNREFUSED (Node puts it on the cause, Bun on the error itself).
function describeRetryReason({ response, error }: OnRetryContext): string {
	if (response) {
		return `status ${response.status}`
	}

	if (error instanceof RequestTimeoutError) {
		return 'timeout'
	}

	const cause = error instanceof NetworkError ? error.cause : undefined
	const code =
		readErrorCode(cause) ?? readErrorCode((cause as { cause?: unknown })?.cause)

	return code ?? 'network error'
}

function readErrorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null | undefined)?.code

	return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)
		? code
		: undefined
}

function getFetch(): typeof fetch {
	const fetchFn = globalThis.fetch ?? defaultFetch

	// A retry may wake after the overall deadline; stop before issuing fetch.
	return ((input, init) => {
		init?.signal?.throwIfAborted()

		return fetchFn(input, init)
	}) as typeof fetch
}

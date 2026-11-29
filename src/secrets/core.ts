import {
	raceAbort,
	withSecretDeadline,
	type SecretRequestOptions
} from './deadline'
import {
	resolveSecretEnvironment,
	type EnvironmentVariables,
	type SecretEnvironmentOption
} from './environment'
import { SecretLoadError } from './errors'

export type { SecretEnvironment, SecretEnvironmentOption } from './environment'
export { SecretLoadError } from './errors'

export type SecretLogAttributes = {
	readonly environment: string
	readonly count: number
	readonly durationMs: number
	readonly source?: string | undefined
	readonly sources?: Readonly<Record<string, number>> | undefined
	readonly code?: string | undefined
}

/** A transient failure a loader is about to retry. Holds no values, tokens or responses. */
export type SecretRetry = {
	readonly operation: string
	/** 1-based number of the retry about to start. */
	readonly attempt: number
	readonly delayMs: number
	/** `status 503`, `timeout`, or a network error code such as `ECONNREFUSED`. */
	readonly reason: string
}

export type SecretRetryLogAttributes = SecretRetry & {
	readonly environment: string
}

export type SecretLogger = {
	info: (message: string, attributes: SecretLogAttributes) => void
	error: (message: string, attributes: SecretLogAttributes) => void
	/** Called before each retry, so a slow startup shows why it is waiting. */
	warn?:
		| ((message: string, attributes: SecretRetryLogAttributes) => void)
		| undefined
}

/** Required keys as strings, plus the optional keys that have a value. */
export type SecretValues<K extends string, O extends string = never> = Record<
	K,
	string
> &
	Partial<Record<O, string>>

export type SecretSchema<K extends string, Parsed, O extends string = never> = {
	parseAsync: (values: SecretValues<K, O>) => Promise<Parsed>
}

export type CommonSecretSetOptions<
	K extends string,
	Parsed = Record<K, string>,
	O extends string = never
> = SecretRequestOptions & {
	readonly environment?: SecretEnvironmentOption | undefined
	readonly writeToProcessEnv?: boolean | undefined
	readonly logger?: SecretLogger | false | undefined
	/** Keys that may be missing. List them here only, not in the required keys. */
	readonly optional?: readonly O[] | undefined
	readonly schema?: SecretSchema<K, Parsed, O> | undefined
}

export type CustomLoaderDefineSecretSetOptions<
	K extends string,
	Parsed = Record<K, string>,
	O extends string = never
> = CommonSecretSetOptions<K, Parsed, O> & {
	readonly loader: SecretSetLoader<NoInfer<K | O>>
}

export type SecretSetLoaderContext<K extends string> = {
	readonly keys: readonly K[]
	readonly environment: string
	/**
	 * Aborts once every caller waiting on this load has timed out or been
	 * cancelled. It is the load's only deadline: concurrent callers share one
	 * load, each with its own timeout.
	 */
	readonly signal: AbortSignal

	/** Report the source actually selected by a dynamic loader. */
	readonly reportSource?: ((source: string) => void) | undefined

	/** Report a transient failure before retrying it; logged as `Retrying secret load`. */
	readonly reportRetry?: ((retry: SecretRetry) => void) | undefined
}

export type SecretSetLoader<K extends string> = ((
	context: SecretSetLoaderContext<K>
) => Promise<Partial<Record<K, string>>>) & {
	readonly source?: string | undefined
}

export type SecretSet<
	K extends string,
	Parsed = Record<K, string>,
	O extends string = never
> = {
	secret: (key: K) => string
	/** An optional key's value, or undefined when it is missing or empty. */
	optional: (key: O) => string | undefined
	/** Required keys only. */
	secrets: () => Record<K, string>
	parsed: () => Parsed
	/** Labels for required keys and for the optional keys that have a value. */
	sources: () => SecretValues<K, O>
	reload: (options?: SecretRequestOptions) => Promise<SecretSet<K, Parsed, O>>
}

/** A declaration that must be loaded explicitly before its values can be read. */
export type LazySecretSet<
	K extends string,
	Parsed = Record<K, string>,
	O extends string = never
> = SecretSet<K, Parsed, O> & {
	/** Initialize once. Concurrent calls share a load; use reload to refresh. */
	load: (options?: SecretRequestOptions) => Promise<LazySecretSet<K, Parsed, O>>
}

type SharedLoad = {
	readonly promise: Promise<void>
	readonly controller: AbortController
	waiting: number
}

const REGISTRY_KEY = 'hanzio.secrets.environmentWrites.v1'

type SharedEnvironmentRegistry = typeof globalThis & {
	[key: symbol]: WeakMap<EnvironmentVariables, Map<string, string>> | undefined
}

// Shared across bundled entry points and package copies in the same JS realm,
// initialized lazily on first environment access so importing has no side effects.
function getEnvironmentWrites(): WeakMap<
	EnvironmentVariables,
	Map<string, string>
> {
	const key = Symbol.for(REGISTRY_KEY)
	const shared = globalThis as SharedEnvironmentRegistry
	let writes = shared[key]

	if (!writes) {
		writes = new WeakMap<EnvironmentVariables, Map<string, string>>()
		shared[key] = writes
	}

	return writes
}

// Duck-type schema validation issues without importing zod in core.ts.
// Only top-level key names declared on the set are surfaced; never values or messages.
function extractInvalidSchemaKeys(
	error: unknown,
	allowedKeys: ReadonlySet<string>
): string[] {
	const issues = (error as { issues?: unknown } | null | undefined)?.issues

	if (!Array.isArray(issues)) {
		return []
	}

	const keys = new Set<string>()

	for (const issue of issues) {
		const path = (issue as { path?: unknown } | null | undefined)?.path

		if (
			Array.isArray(path) &&
			typeof path[0] === 'string' &&
			allowedKeys.has(path[0])
		) {
			keys.add(path[0])
		}
	}

	return [...keys]
}

const defaultLogger: SecretLogger = {
	// stderr, so a CLI that prints JSON on stdout stays parseable.
	info: (message, attrs) =>
		console.error(
			`${message} environment=${attrs.environment} count=${attrs.count} source=${attrs.source} durationMs=${attrs.durationMs}`,
			{ sources: attrs.sources }
		),
	error: (message, attrs) => console.error(message, attrs),
	warn: (message, attrs) =>
		console.warn(
			`${message} environment=${attrs.environment} operation=${attrs.operation} attempt=${attrs.attempt} delayMs=${attrs.delayMs} reason=${attrs.reason}`
		)
}

function readOverrides<K extends string>(
	keys: readonly K[],
	env?: EnvironmentVariables
): Partial<Record<K, string>> {
	if (!env) {
		return {}
	}

	const writes = getEnvironmentWrites().get(env)

	return Object.fromEntries(
		keys.flatMap((key) => {
			const value = Object.hasOwn(env, key) ? env[key] : undefined

			// A matching helper write is a mirror, not an explicit user override.
			if (writes?.has(key)) {
				if (writes.get(key) === value) {
					return []
				}

				// An external change gives ownership back to the environment.
				writes.delete(key)
			}

			return typeof value === 'string' && value ? [[key, value]] : []
		})
	) as Partial<Record<K, string>>
}

export function createSecretSet<
	const Keys extends readonly string[],
	Parsed = Record<Keys[number], string>,
	const O extends string = never
>(
	keys: Keys,
	options: CustomLoaderDefineSecretSetOptions<Keys[number], Parsed, O>,
	environmentVariables?: EnvironmentVariables
): LazySecretSet<Keys[number], Parsed, O> {
	type K = Keys[number]

	const keySet = [...new Set(keys)] as K[]
	const requiredKeySet = new Set<string>(keySet)
	const optionalKeys = [...new Set(options.optional ?? [])] as O[]
	const optionalKeySet = new Set<string>(optionalKeys)
	const both = optionalKeys.filter((key) => requiredKeySet.has(key))

	if (both.length) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`Secret keys cannot be both required and optional: ${both.join(', ')}`
		)
	}

	const allKeys: (K | O)[] = [...keySet, ...optionalKeys]
	const allKeySet = new Set<string>(allKeys)
	const ownWrites = new Map<string, string>()
	let environment: string | undefined
	let initialized = false
	const logger =
		options.logger === false ? undefined : (options.logger ?? defaultLogger)

	// These snapshots change together only after an entire load succeeds.
	let cached: Record<K, string>
	let optionalValues: Partial<Record<O, string>>
	let parsed: Parsed
	let sources: SecretValues<K, O>
	let inFlight: SharedLoad | undefined

	const log = (
		level: 'info' | 'error',
		message: string,
		attributes: SecretLogAttributes
	) => {
		try {
			logger?.[level](message, attributes)
		} catch {
			/* Logging cannot change a load result. */
		}
	}

	// Build, validate, and commit one snapshot unless the shared signal aborts.
	const loadSnapshot = async (
		signal: AbortSignal,
		resolvedEnvironment: string
	) => {
		// Fetch only keys that lack genuine local overrides.
		const local = readOverrides(allKeys, environmentVariables)
		const missing = allKeys.filter((key) => !Object.hasOwn(local, key))
		let loaderSource = options.loader.source ?? 'custom loader'
		let loaded: Partial<Record<K | O, string>> = {}

		if (missing.length) {
			try {
				loaded = await options.loader({
					keys: missing,
					environment: resolvedEnvironment,
					signal,
					reportSource: (source) => {
						loaderSource = source
					},
					reportRetry: (retry) => {
						try {
							logger?.warn?.('Retrying secret load', {
								environment: resolvedEnvironment,
								...retry
							})
						} catch {
							/* Logging cannot change a load result. */
						}
					}
				})
			} catch (error) {
				if (error instanceof SecretLoadError) {
					throw error
				}

				throw new SecretLoadError('LOADER', 'Secret loader failed.')
			}
		}

		// Honor overrides changed while the loader was running. Keep only
		// nonempty strings: a missing optional key is simply absent.
		const overrides = readOverrides(allKeys, environmentVariables)
		const values = Object.fromEntries(
			allKeys.flatMap((key) => {
				const value = Object.hasOwn(overrides, key)
					? overrides[key]
					: Object.hasOwn(loaded, key)
						? loaded[key]
						: undefined

				return typeof value === 'string' && value ? [[key, value]] : []
			})
		) as Partial<Record<K | O, string>>
		const missingKeys = keySet.filter((key) => !Object.hasOwn(values, key))

		if (missingKeys.length) {
			throw new SecretLoadError(
				'MISSING_SECRETS',
				`Missing secrets: ${missingKeys.join(', ')}`
			)
		}

		const next = Object.fromEntries(
			keySet.map((key) => [key, values[key]])
		) as Record<K, string>

		// Validate the merged snapshot before touching the cache or environment.
		let nextParsed: Parsed

		if (options.schema) {
			try {
				nextParsed = await options.schema.parseAsync({
					...values
				} as SecretValues<K, O>)
			} catch (error) {
				if (signal.aborted) {
					throw signal.reason
				}

				const invalidKeys = extractInvalidSchemaKeys(error, allKeySet)
				const detail = invalidKeys.length
					? ` Invalid keys: ${invalidKeys.join(', ')}.`
					: ''

				throw new SecretLoadError(
					'VALIDATION',
					`Secret schema validation failed.${detail} Check the configured schema; values are omitted.`
				)
			}

			// Validate copyability before committing anything.
			try {
				nextParsed = structuredClone(nextParsed)
			} catch {
				throw new SecretLoadError(
					'VALIDATION',
					'Secret schema output must be structured-cloneable; values are omitted.'
				)
			}
		} else {
			nextParsed = { ...next } as Parsed
		}

		// A custom loader or schema may ignore cancellation while awaiting.
		// Its late result must never replace the last successful snapshot.
		signal.throwIfAborted()

		const nextSources = Object.fromEntries(
			Object.keys(values).map((key) => [
				key,
				Object.hasOwn(overrides, key) ? 'process.env' : loaderSource
			])
		) as SecretValues<K, O>

		// Register only fetched values so future loads can identify our mirrors.
		if (options.writeToProcessEnv !== false && environmentVariables) {
			const environmentWrites = getEnvironmentWrites()
			let writes = environmentWrites.get(environmentVariables)

			if (!writes) {
				writes = new Map()
				environmentWrites.set(environmentVariables, writes)
			}

			for (const key of allKeys) {
				if (Object.hasOwn(overrides, key)) {
					ownWrites.delete(key)
					continue
				}

				const value = values[key]

				if (value !== undefined) {
					environmentVariables[key] = value
					writes.set(key, value)
					ownWrites.set(key, value)
				} else if (ownWrites.has(key)) {
					const ownValue = ownWrites.get(key)

					ownWrites.delete(key)

					// An optional key removed upstream: drop our mirror only if still ours.
					if (
						writes.get(key) === ownValue &&
						environmentVariables[key] === ownValue
					) {
						delete environmentVariables[key]
						writes.delete(key)
					}
				}
			}
		}

		cached = next
		optionalValues = Object.fromEntries(
			optionalKeys.flatMap((key) =>
				Object.hasOwn(values, key) ? [[key, values[key]]] : []
			)
		) as Partial<Record<O, string>>
		parsed = nextParsed
		sources = nextSources
		environment = resolvedEnvironment
		initialized = true
	}

	// One load for every concurrent caller, logged once, committed only if it
	// finishes before its signal aborts.
	const runLoad = async (signal: AbortSignal) => {
		const start = Date.now()
		let resolvedEnvironment = environment

		try {
			resolvedEnvironment ??= resolveSecretEnvironment(
				options.environment,
				environmentVariables
			)
			await loadSnapshot(signal, resolvedEnvironment)

			// Report the sources of committed values, not attempted fetches.
			const sourceCounts = new Map<string, number>()
			const labels = Object.values<string>(sources)

			for (const source of labels) {
				sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1)
			}

			const counts = Object.fromEntries(sourceCounts)

			log('info', 'Loaded secrets', {
				environment: resolvedEnvironment,
				count: labels.length,
				durationMs: Date.now() - start,
				source: Object.keys(counts).join(' + ') || 'none',
				sources: counts
			})
		} catch (error) {
			const safe =
				error instanceof SecretLoadError
					? error
					: new SecretLoadError('LOADER', 'Secret loading failed.')

			log('error', 'Secret loading failed', {
				environment: resolvedEnvironment ?? 'unresolved',
				count: keySet.length,
				durationMs: Date.now() - start,
				code: safe.code
			})

			throw safe
		}
	}

	// Each caller waits under its own timeout and signal. Giving up fails only
	// that caller; the shared load is cancelled when the last waiter leaves.
	const load = (request: SecretRequestOptions = {}): Promise<void> =>
		withSecretDeadline(
			{
				timeoutMs: request.timeoutMs ?? options.timeoutMs,
				signal: request.signal ?? options.signal
			},
			async (signal) => {
				if (!inFlight) {
					const controller = new AbortController()
					const promise = runLoad(controller.signal).finally(() => {
						if (inFlight?.controller === controller) {
							inFlight = undefined
						}
					})

					// Callers observe the result; a load nobody waits for must not crash.
					promise.catch(() => {})
					inFlight = { promise, controller, waiting: 0 }
				}

				const shared = inFlight

				shared.waiting++

				try {
					// Leave as soon as this caller gives up, not when the load settles.
					await raceAbort(shared.promise, signal)
				} finally {
					if (--shared.waiting === 0 && signal.aborted) {
						if (inFlight === shared) {
							inFlight = undefined
						}

						shared.controller.abort(signal.reason)
					}
				}
			}
		)

	const assertLoaded = () => {
		if (!initialized) {
			throw new SecretLoadError(
				'CONFIGURATION',
				'Secret set has not been loaded. Await load() before reading values.'
			)
		}
	}

	const secretSet: LazySecretSet<K, Parsed, O> = {
		secret(key) {
			assertLoaded()

			if (!Object.hasOwn(cached, key)) {
				throw new SecretLoadError('MISSING_SECRETS', `Secret ${key} not found`)
			}

			return cached[key]
		},
		optional(key) {
			assertLoaded()

			if (!optionalKeySet.has(key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Secret ${key} is not declared in optional.`
				)
			}

			return Object.hasOwn(optionalValues, key)
				? optionalValues[key]
				: undefined
		},

		// Return copies so consumers cannot mutate the internal snapshots.
		secrets() {
			assertLoaded()

			return { ...cached }
		},
		parsed() {
			assertLoaded()

			return options.schema
				? structuredClone(parsed)
				: ({ ...cached } as Parsed)
		},
		sources() {
			assertLoaded()

			return { ...sources }
		},

		async load(request) {
			if (!initialized) {
				await load(request)
			}

			return secretSet
		},

		async reload(request) {
			await load(request)

			return secretSet
		}
	}

	return secretSet
}

/** Compatibility API: declares and loads a complete snapshot before returning. */
export async function defineSecretSet<
	const Keys extends readonly string[],
	Parsed = Record<Keys[number], string>,
	const O extends string = never
>(
	keys: Keys,
	options: CustomLoaderDefineSecretSetOptions<Keys[number], Parsed, O>,
	environmentVariables?: EnvironmentVariables
): Promise<SecretSet<Keys[number], Parsed, O>> {
	return createSecretSet(keys, options, environmentVariables).load()
}

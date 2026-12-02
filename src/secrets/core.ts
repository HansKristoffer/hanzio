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

export type { SecretEnvironment, SecretEnvironmentOption } from './environment'
export { SecretLoadError } from './errors'
export {
	defineSecretSpec,
	secret,
	type InferSecretShape,
	type SecretDescriptor,
	type SecretInfisicalScope,
	type SecretKeysInput,
	type SecretSetSources,
	type SecretSetValues,
	type SecretShape,
	type SecretSpec,
	type SecretSpecInfisical,
	type SecretValueSchema
} from './spec'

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

export type CommonSecretSetOptions = SecretRequestOptions & {
	readonly environment?: SecretEnvironmentOption | undefined
	/**
	 * Default `true`: a key set in `process.env` wins over the loader. Pass
	 * `false` to load every key from the loader even when it is set locally,
	 * for example a script that reads production next to a local `.env`.
	 * Writing to `process.env` then defaults to off as well.
	 */
	readonly readFromProcessEnv?: boolean | undefined
	/**
	 * Default `true` (`false` when `readFromProcessEnv` is `false`): mirror
	 * values from the loader into `process.env`. Defaults are never mirrored.
	 */
	readonly writeToProcessEnv?: boolean | undefined
	readonly logger?: SecretLogger | false | undefined
}

export type CustomLoaderDefineSecretSetOptions<K extends string = string> =
	CommonSecretSetOptions & {
		readonly loader: SecretSetLoader<NoInfer<K>>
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

export type SecretSet<Shape extends SecretShape = SecretShape> = {
	/** Read-only declaration metadata (keys and Infisical config, never values). */
	readonly spec: SecretSpec<Shape>
	/** Return the resolved value for a declared key. */
	get: <K extends keyof Shape & string>(
		key: K
	) => SecretDescriptorValue<Shape[K]>
	/**
	 * Return the resolved value for an optional or `requiredIn` key, or throw
	 * `SecretLoadError('MISSING_SECRETS', ...)` when it is missing.
	 */
	require: <K extends keyof Shape & string>(
		key: K
	) => SecretDescriptorRequiredValue<Shape[K]>
	/** Shallow copy of all declared keys with their resolved values. */
	values: () => SecretSetValues<Shape>
	/** Source labels for every key that has a value (including `'default'`). */
	sources: () => SecretSetSources<Shape>
	reload: (options?: SecretRequestOptions) => Promise<SecretSet<Shape>>
}

/** A declaration that must be loaded explicitly before its values can be read. */
export type LazySecretSet<Shape extends SecretShape = SecretShape> =
	SecretSet<Shape> & {
		/** Initialize once. Concurrent calls share a load; use reload to refresh. */
		load: (options?: SecretRequestOptions) => Promise<LazySecretSet<Shape>>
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

function cloneValue<T>(value: T): T {
	return typeof value === 'object' && value !== null
		? structuredClone(value)
		: value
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

/** Empty and whitespace-only strings count as missing. Values are never trimmed. */
function hasValue(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== ''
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

			return hasValue(value) ? [[key, value]] : []
		})
	) as Partial<Record<K, string>>
}

export function createSecretSet<
	const Input extends SecretSpec<SecretShape, boolean> | SecretKeysInput
>(
	input: Input,
	options: CustomLoaderDefineSecretSetOptions<
		keyof InferSecretShape<Input> & string
	>,
	environmentVariables?: EnvironmentVariables
): LazySecretSet<InferSecretShape<Input>> {
	type Shape = InferSecretShape<Input>
	type K = keyof Shape & string

	const spec = (
		isSecretSpec(input)
			? input
			: createSpecObject(normalizeSecretShape(input), undefined)
	) as SecretSpec<Shape>
	const allKeys = Object.keys(spec.keys) as K[]
	const ownWrites = new Map<string, string>()
	let environment: string | undefined
	let initialized = false
	const logger =
		options.logger === false ? undefined : (options.logger ?? defaultLogger)
	const readEnvironment =
		options.readFromProcessEnv === false ? undefined : environmentVariables
	const writeEnvironment =
		(options.writeToProcessEnv ?? options.readFromProcessEnv !== false)
			? environmentVariables
			: undefined

	// These snapshots change together only after an entire load succeeds.
	let cachedValues: Record<string, unknown>
	let cachedSources: Record<string, string>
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
		const local = readOverrides(allKeys, readEnvironment)
		const missing = allKeys.filter((key) => !Object.hasOwn(local, key))
		let loaderSource = options.loader.source ?? 'custom loader'
		let loaded: Partial<Record<K, string>> = {}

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
		// values that are not blank; absent keys with a default fall back to `default`.
		const overrides = readOverrides(allKeys, readEnvironment)
		const rawValues = new Map<K, string>()
		const nextSources: Record<string, string> = Object.create(null)

		for (const key of allKeys) {
			const descriptor = spec.keys[key]!

			if (Object.hasOwn(overrides, key)) {
				rawValues.set(key, overrides[key]!)
				nextSources[key] = 'process.env'
			} else if (Object.hasOwn(loaded, key) && hasValue(loaded[key])) {
				rawValues.set(key, loaded[key]!)
				nextSources[key] = loaderSource
			} else if (descriptor.default !== undefined) {
				rawValues.set(key, descriptor.default)
				nextSources[key] = 'default'
			}
		}

		const missingKeys = allKeys.filter(
			(key) =>
				isKeyRequiredInEnvironment(spec.keys[key]!, resolvedEnvironment) &&
				!rawValues.has(key)
		)

		if (missingKeys.length) {
			throw new SecretLoadError(
				'MISSING_SECRETS',
				`Missing secrets: ${missingKeys.join(', ')}`
			)
		}

		// Validate per-key schemas before touching the cache or environment.
		const nextValues: Record<string, unknown> = Object.create(null)
		const invalidKeys: string[] = []
		let nonCloneableKey: string | undefined

		for (const key of allKeys) {
			const raw = rawValues.get(key)

			if (raw === undefined) {
				nextValues[key] = undefined
				continue
			}

			const descriptor = spec.keys[key]!

			if (!descriptor.schema) {
				nextValues[key] = raw
				continue
			}

			let parsedValue: unknown

			try {
				parsedValue = await descriptor.schema.parseAsync(raw)
			} catch {
				if (signal.aborted) {
					throw signal.reason
				}

				invalidKeys.push(key)
				continue
			}

			// Validate copyability before committing anything.
			try {
				nextValues[key] = cloneValue(parsedValue)
			} catch {
				nonCloneableKey ??= key
			}
		}

		if (invalidKeys.length) {
			throw new SecretLoadError(
				'VALIDATION',
				`Secret schema validation failed. Invalid keys: ${invalidKeys.join(', ')}. Check the configured schema; values are omitted.`
			)
		}

		if (nonCloneableKey !== undefined) {
			throw new SecretLoadError(
				'VALIDATION',
				`Secret schema output for ${nonCloneableKey} must be structured-cloneable; values are omitted.`
			)
		}

		// A custom loader or schema may ignore cancellation while awaiting.
		// Its late result must never replace the last successful snapshot.
		signal.throwIfAborted()

		// Mirror loaded raw strings while tracking our writes so reload() never
		// mistakes a mirror for a genuine override. A default stays inside the
		// set: code that reads process.env itself sees the key as unset, and
		// reload() still asks the loader for it.
		if (writeEnvironment) {
			const environmentWrites = getEnvironmentWrites()
			let writes = environmentWrites.get(writeEnvironment)

			if (!writes) {
				writes = new Map()
				environmentWrites.set(writeEnvironment, writes)
			}

			for (const key of allKeys) {
				if (Object.hasOwn(overrides, key)) {
					ownWrites.delete(key)
					continue
				}

				const raw =
					nextSources[key] === 'default' ? undefined : rawValues.get(key)

				if (raw !== undefined) {
					writeEnvironment[key] = raw
					writes.set(key, raw)
					ownWrites.set(key, raw)
				} else if (ownWrites.has(key)) {
					const ownValue = ownWrites.get(key)

					ownWrites.delete(key)

					// An optional key removed upstream: drop our mirror only if still ours.
					if (
						writes.get(key) === ownValue &&
						writeEnvironment[key] === ownValue
					) {
						delete writeEnvironment[key]
						writes.delete(key)
					}
				}
			}
		}

		cachedValues = nextValues
		cachedSources = nextSources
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
			const labels = Object.values(cachedSources)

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
				count: resolvedEnvironment
					? allKeys.filter((key) =>
							isKeyRequiredInEnvironment(spec.keys[key]!, resolvedEnvironment!)
						).length
					: allKeys.length,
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

	const secretSet: LazySecretSet<Shape> = {
		spec,
		get(key) {
			assertLoaded()

			if (!Object.hasOwn(spec.keys, key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Secret ${key} is not declared.`
				)
			}

			return cloneValue(cachedValues[key]) as SecretDescriptorValue<
				Shape[typeof key]
			>
		},
		require(key) {
			assertLoaded()

			if (!Object.hasOwn(spec.keys, key)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Secret ${key} is not declared.`
				)
			}

			const value = cachedValues[key]

			if (value === undefined) {
				throw new SecretLoadError('MISSING_SECRETS', `Missing secret: ${key}`)
			}

			return cloneValue(value) as SecretDescriptorRequiredValue<
				Shape[typeof key]
			>
		},

		// Return copies so consumers cannot mutate the internal snapshots.
		values() {
			assertLoaded()

			return Object.fromEntries(
				allKeys.map((key) => [key, cloneValue(cachedValues[key])])
			) as SecretSetValues<Shape>
		},
		sources() {
			assertLoaded()

			return Object.fromEntries(
				Object.entries(cachedSources)
			) as SecretSetSources<Shape>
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

/** Eager API: declares and loads a complete snapshot before returning. */
export async function defineSecretSet<
	const Input extends SecretSpec<SecretShape, boolean> | SecretKeysInput
>(
	input: Input,
	options: CustomLoaderDefineSecretSetOptions<
		keyof InferSecretShape<Input> & string
	>,
	environmentVariables?: EnvironmentVariables
): Promise<SecretSet<InferSecretShape<Input>>> {
	return createSecretSet(input, options, environmentVariables).load()
}

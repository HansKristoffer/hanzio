import { stableStringify } from '../string'

type AnyFunction = (...args: never[]) => unknown

export type CachedFunction<
	T extends AnyFunction,
	TPeek = Awaited<ReturnType<T>> | undefined
> = T & {
	clearCache: () => void
	/** Drops the entry (and any in-flight call) for these arguments. */
	invalidate: (...args: Parameters<T>) => void
	/**
	 * What a call would return from the cache right now (including a stale
	 * value with refreshInBackground), without calling fn, starting a refresh
	 * or counting as a use for maxEntries. `undefined` on a miss. With a
	 * `store` this reads the store and returns a Promise.
	 */
	peek: (...args: Parameters<T>) => TPeek
}

export type CacheStoreEntry = {
	value: unknown
	timestamp: number
}

type MemoryCacheEntry = CacheStoreEntry & {
	isPromise: boolean
}

/**
 * Contract for external cache stores (e.g. a Redis adapter).
 * Serialization is the adapter's responsibility; this library never imports
 * the underlying client.
 */
export type CacheStore = {
	get: (key: string) => Promise<CacheStoreEntry | undefined>
	/** `ttlMs` maps to the store's native expiry (e.g. Redis `PX`). */
	set: (key: string, entry: CacheStoreEntry, ttlMs: number) => Promise<void>
	delete: (key: string) => Promise<void>
	/** Optional; called by clearCache when defined. */
	clear?: (() => Promise<void>) | undefined
}

export type CacheFunctionOptions<T extends AnyFunction> = {
	name: string
	fn: T
	cacheTimeMs?: number | undefined
	refreshInBackground?: boolean | undefined
	cacheKeyArgs?: readonly number[] | undefined
	cacheKeyFn?: ((...args: Parameters<T>) => readonly unknown[]) | undefined
	/** Called when a background refresh fails (default: silent). */
	onBackgroundRefreshError?:
		| ((error: unknown, context: { name: string }) => void)
		| undefined
	/**
	 * External cache store (e.g. a Redis adapter). Only supported for async
	 * functions; when omitted the built-in in-memory cache is used.
	 */
	store?: ReturnType<T> extends Promise<unknown>
		? CacheStore | undefined
		: never
	/** Called when a store get/set/delete/clear fails (default: silent). */
	onStoreError?:
		| ((error: unknown, context: { name: string }) => void)
		| undefined
	/**
	 * Evicts the least recently used entry beyond this many entries (default:
	 * unbounded). Applies to the in-memory cache only.
	 */
	maxEntries?: number | undefined
}

function unrefInterval(timer: ReturnType<typeof setInterval>): void {
	;(timer as { unref?: () => void }).unref?.()
}

export function cacheFunction<T extends AnyFunction>(
	options: CacheFunctionOptions<T> & { store: CacheStore }
): CachedFunction<T, Promise<Awaited<ReturnType<T>> | undefined>>
export function cacheFunction<T extends AnyFunction>(
	options: CacheFunctionOptions<T> & { store?: undefined }
): CachedFunction<T>
/** A store that may be undefined: `peek` returns a value or a Promise. */
export function cacheFunction<T extends AnyFunction>(
	options: CacheFunctionOptions<T>
): CachedFunction<
	T,
	| Awaited<ReturnType<T>>
	| undefined
	| Promise<Awaited<ReturnType<T>> | undefined>
>
export function cacheFunction<T extends AnyFunction>(
	options: CacheFunctionOptions<T>
): CachedFunction<T, unknown> {
	const {
		name,
		fn,
		cacheTimeMs = 10 * 60 * 1000,
		refreshInBackground = false,
		cacheKeyArgs,
		cacheKeyFn,
		onBackgroundRefreshError,
		store,
		onStoreError,
		maxEntries
	} = options

	if (!Number.isFinite(cacheTimeMs) || cacheTimeMs <= 0) {
		throw new RangeError(
			`cacheTimeMs must be a positive finite number, got ${cacheTimeMs}`
		)
	}
	if (
		maxEntries !== undefined &&
		(!Number.isInteger(maxEntries) || maxEntries < 1)
	) {
		throw new RangeError(
			`maxEntries must be a positive integer, got ${maxEntries}`
		)
	}

	const externalStore = store as CacheStore | undefined

	const cache = new Map<string, MemoryCacheEntry>()
	const pendingPromises = new Map<string, Promise<unknown>>()
	const pendingLookups = new Map<string, Promise<CacheStoreEntry | undefined>>()

	// Stale entries are kept for an extra TTL so refreshInBackground can serve
	// them while revalidating. Past it an entry is never served, swept or not.
	const entryLifetimeMs = refreshInBackground ? cacheTimeMs * 2 : cacheTimeMs

	let cleanupInterval: ReturnType<typeof setInterval> | undefined

	const stopCleanup = () => {
		if (cleanupInterval !== undefined) {
			clearInterval(cleanupInterval)
			cleanupInterval = undefined
		}
	}

	// Created lazily on first write and unref'd so it never keeps the process
	// alive. Stops itself once the cache is empty and restarts on the next
	// write, so clearCache does not permanently disable sweeping.
	const ensureCleanup = () => {
		if (cleanupInterval !== undefined) {
			return
		}
		cleanupInterval = setInterval(
			() => {
				const now = Date.now()
				for (const [key, entry] of cache.entries()) {
					if (now - entry.timestamp >= entryLifetimeMs) {
						cache.delete(key)
					}
				}
				if (cache.size === 0) {
					stopCleanup()
				}
			},
			Math.min(cacheTimeMs / 2, 5 * 60 * 1000)
		)
		unrefInterval(cleanupInterval)
	}

	// cacheKeyFn takes precedence over cacheKeyArgs; with neither, every argument is in the key.
	const keyArgsOf = (args: Parameters<T>) => {
		if (cacheKeyFn) return cacheKeyFn(...args)
		if (cacheKeyArgs) return cacheKeyArgs.map((i) => args[i])
		return args
	}

	const buildKey = (args: Parameters<T>): string =>
		`${name}:${stableStringify(keyArgsOf(args))}`

	const isFresh = (entry: CacheStoreEntry) =>
		Date.now() - entry.timestamp < cacheTimeMs

	// In-memory entries die at entryLifetimeMs even if the sweep has not run.
	const liveEntry = (key: string): MemoryCacheEntry | undefined => {
		const entry = cache.get(key)
		if (entry && Date.now() - entry.timestamp >= entryLifetimeMs) {
			cache.delete(key)
			return undefined
		}
		return entry
	}

	// The value a call would return straight from the store, if any.
	const servable = <E extends CacheStoreEntry>(
		entry: E | undefined
	): E | undefined =>
		entry && (refreshInBackground || isFresh(entry)) ? entry : undefined

	// Map keeps insertion order, so re-inserting on every hit and write makes
	// the first key the least recently used.
	const touch = (key: string, entry: MemoryCacheEntry) => {
		cache.delete(key)
		cache.set(key, entry)
		if (maxEntries !== undefined && cache.size > maxEntries) {
			cache.delete(cache.keys().next().value as string)
		}
	}

	// A failing store degrades to calling fn: the error goes to onStoreError and the call goes on.
	const guardStore = async <R>(
		operation: () => Promise<R>
	): Promise<R | undefined> => {
		try {
			return await operation()
		} catch (error) {
			onStoreError?.(error, { name })
			return undefined
		}
	}

	const save = (key: string, value: unknown, isPromise: boolean) => {
		const timestamp = Date.now()
		if (externalStore) {
			return guardStore(() =>
				externalStore.set(key, { value, timestamp }, entryLifetimeMs)
			)
		}
		const entry: MemoryCacheEntry = { value, timestamp, isPromise }
		if (maxEntries !== undefined) {
			touch(key, entry)
		} else {
			cache.set(key, entry)
		}
		ensureCleanup()
	}

	// Calls fn and saves the result. Async calls are tracked in
	// pendingPromises for dedupe. A failed background refresh (`stale` given)
	// resolves to the stale value instead of rejecting.
	const run = (
		key: string,
		args: Parameters<T>,
		stale?: CacheStoreEntry
	): unknown => {
		let result: unknown
		try {
			result = fn(...args)
		} catch (error) {
			if (!stale) throw error
			onBackgroundRefreshError?.(error, { name })
			return stale.value
		}

		if (!isPromiseLike(result)) {
			save(key, result, false)
			return result
		}

		const promise: Promise<unknown> = Promise.resolve(result)
			.then(
				async (value) => {
					// Skip the save when invalidate/clearCache ran meanwhile.
					if (pendingPromises.get(key) === promise) {
						await save(key, value, true)
					}
					return value
				},
				(error: unknown) => {
					if (!stale) throw error
					onBackgroundRefreshError?.(error, { name })
					return stale.value
				}
			)
			.finally(() => {
				if (pendingPromises.get(key) === promise) {
					pendingPromises.delete(key)
				}
			})

		pendingPromises.set(key, promise)
		return promise
	}

	// Serves a cached entry, starting a background refresh when it is stale.
	const serve = (key: string, args: Parameters<T>, entry: CacheStoreEntry) => {
		if (!isFresh(entry) && !pendingPromises.has(key)) {
			run(key, args, entry)
		}
		return entry.value
	}

	const getFromStore = (
		cacheStore: CacheStore,
		key: string
	): Promise<CacheStoreEntry | undefined> => {
		const existing = pendingLookups.get(key)
		if (existing) return existing

		let lookup: Promise<CacheStoreEntry | undefined> | undefined
		let settled = false
		lookup = (async () => {
			try {
				return await cacheStore.get(key)
			} catch (error) {
				onStoreError?.(error, { name })
				return undefined
			} finally {
				settled = true
				if (lookup !== undefined && pendingLookups.get(key) === lookup) {
					pendingLookups.delete(key)
				}
			}
		})()
		if (!settled) {
			pendingLookups.set(key, lookup)
		}
		return lookup
	}

	const callWithStore = (
		cacheStore: CacheStore,
		key: string,
		args: Parameters<T>
	): Promise<unknown> => {
		const pending = pendingPromises.get(key)
		// Background refresh callers can still use an entry from the store.
		if (pending && !refreshInBackground) {
			return pending
		}

		return (async () => {
			const entry = await getFromStore(cacheStore, key)
			const cached = servable(entry)

			if (cached) {
				return serve(key, args, cached)
			}

			// A concurrent caller may have started a fetch while we awaited the
			// store lookup.
			return pendingPromises.get(key) ?? run(key, args)
		})()
	}

	const wrappedFn = (...args: Parameters<T>): ReturnType<T> => {
		const key = buildKey(args)

		if (externalStore) {
			return callWithStore(externalStore, key, args) as ReturnType<T>
		}

		const cached = liveEntry(key)
		if (cached) {
			if (maxEntries !== undefined) {
				touch(key, cached)
			}
			const value = serve(key, args, cached)
			return (
				cached.isPromise ? Promise.resolve(value) : value
			) as ReturnType<T>
		}

		return (pendingPromises.get(key) ?? run(key, args)) as ReturnType<T>
	}

	wrappedFn.clearCache = () => {
		cache.clear()
		pendingPromises.clear()
		pendingLookups.clear()
		stopCleanup()
		const clearStore = externalStore?.clear?.bind(externalStore)
		if (clearStore) {
			void guardStore(clearStore)
		}
	}

	wrappedFn.invalidate = (...args: Parameters<T>) => {
		const key = buildKey(args)
		cache.delete(key)
		pendingPromises.delete(key)
		pendingLookups.delete(key)
		if (externalStore) {
			void guardStore(() => externalStore.delete(key))
		}
	}

	wrappedFn.peek = (...args: Parameters<T>): unknown => {
		const key = buildKey(args)
		if (externalStore) {
			return guardStore(() => externalStore.get(key)).then(
				(entry) => servable(entry)?.value
			)
		}
		return liveEntry(key)?.value
	}

	return wrappedFn as unknown as CachedFunction<T, unknown>
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'then' in value &&
		typeof value.then === 'function'
	)
}
export * from './createCache'

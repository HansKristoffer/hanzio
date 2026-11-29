type Entry = {
	value?: unknown
	hasValue: boolean
	expiresAt?: number | undefined
	/** `expiresAt - staleMarginMs`: getOrSet refreshes from here on. */
	refreshAt?: number | undefined
	inflight?: Promise<unknown> | undefined
}

export type CacheSetOptions<T = unknown> = {
	/**
	 * Lifetime of the entry; a function derives it from the value (e.g. a
	 * token's `expires_in`). Zero, negative or NaN means already expired: the
	 * value isn't stored, though getOrSet still returns it.
	 */
	ttlMs?: number | ((value: T) => number) | undefined
	/** getOrSet recomputes this long before expiry; get still returns the entry until it expires. */
	staleMarginMs?: number | undefined
}

export type CreateCacheOptions = {
	/** TTL used when a call doesn't pass `ttlMs` (default: no expiry). */
	defaultTtlMs?: number | undefined
	/** `staleMarginMs` used when a call doesn't pass one (default: 0). */
	staleMarginMs?: number | undefined
	/** Evicts the least recently used entry beyond this size (default: unbounded). */
	maxEntries?: number | undefined
	/** Clock, for tests (default: `Date.now`). */
	now?: (() => number) | undefined
}

export type KeyValueCache<V = unknown> = {
	/**
	 * Get-or-compute. Concurrent callers share one in-flight call; rejections
	 * aren't cached (a stale value stays readable until it expires).
	 */
	getOrSet<T extends V = V>(
		key: string,
		fn: () => Promise<T> | T,
		options?: CacheSetOptions<T>
	): Promise<T>
	get<T extends V = V>(key: string): T | undefined
	has(key: string): boolean
	set<T extends V = V>(
		key: string,
		value: T,
		options?: CacheSetOptions<T>
	): void
	delete(key: string): void
	clear(): void
	readonly size: number
}

function assertDefaultTtl(value: number | undefined): void {
	if (value !== undefined && !(value >= 0)) {
		throw new RangeError(
			`defaultTtlMs must be a non-negative number, got ${value}`
		)
	}
}

function assertStaleMargin(value: number | undefined): void {
	if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
		throw new RangeError(
			`staleMarginMs must be a non-negative finite number, got ${value}`
		)
	}
}

/** A small in-memory key/value cache with TTL, LRU bound and in-flight dedupe. */
export function createCache<V = unknown>(
	options: CreateCacheOptions = {}
): KeyValueCache<V> {
	const {
		defaultTtlMs,
		staleMarginMs: defaultStaleMarginMs = 0,
		maxEntries,
		now = Date.now
	} = options

	// A per-call ttlMs is often computed and may already be in the past; a
	// cache-wide default is configuration, so a bad one is a bug worth throwing.
	assertDefaultTtl(defaultTtlMs)
	assertStaleMargin(defaultStaleMarginMs)
	if (
		maxEntries !== undefined &&
		(!Number.isInteger(maxEntries) || maxEntries < 1)
	) {
		throw new RangeError(
			`maxEntries must be a positive integer, got ${maxEntries}`
		)
	}

	const store = new Map<string, Entry>()

	// Stores `value` on `entry` with an expiry counted from `startedAt`. The
	// caller drops the entry when it comes back already expired.
	const fill = <T>(
		entry: Entry,
		value: T,
		startedAt: number,
		setOptions: CacheSetOptions<T> = {}
	) => {
		const { ttlMs = defaultTtlMs, staleMarginMs = defaultStaleMarginMs } =
			setOptions
		assertStaleMargin(staleMarginMs)
		const ttl = typeof ttlMs === 'function' ? ttlMs(value) : ttlMs
		entry.value = value
		entry.hasValue = true
		// `ttl >= 0` is false for NaN, so NaN expires like a negative ttl.
		entry.expiresAt =
			ttl === undefined ? undefined : startedAt + (ttl >= 0 ? ttl : 0)
		entry.refreshAt =
			entry.expiresAt === undefined
				? undefined
				: entry.expiresAt - staleMarginMs
		return entry
	}

	const isExpired = (entry: Entry, currentTime = now()) =>
		entry.expiresAt !== undefined && entry.expiresAt <= currentTime

	const hasFreshValue = (entry: Entry | undefined, currentTime = now()) =>
		entry?.hasValue === true && !isExpired(entry, currentTime)

	const evictIfNeeded = () => {
		if (maxEntries === undefined || store.size <= maxEntries) return
		const currentTime = now()
		// Drop expired entries before evicting live ones.
		for (const [key, entry] of store) {
			if (!entry.inflight && isExpired(entry, currentTime)) {
				store.delete(key)
				if (store.size <= maxEntries) return
			}
		}
		while (store.size > maxEntries) {
			const oldest = store.keys().next().value
			if (oldest === undefined) break
			store.delete(oldest)
		}
	}

	// Map keeps insertion order, so re-inserting makes the first key the least
	// recently used. Skipped when unbounded.
	const promote = (key: string, entry: Entry) => {
		if (maxEntries === undefined) return
		store.delete(key)
		store.set(key, entry)
	}

	const write = (key: string, entry: Entry) => {
		if (maxEntries === undefined) {
			store.set(key, entry)
			return
		}
		store.delete(key)
		store.set(key, entry)
		evictIfNeeded()
	}

	const lookup = (key: string): Entry | undefined => {
		const entry = store.get(key)
		if (!entry) return undefined
		if (isExpired(entry) && !entry.inflight) {
			store.delete(key)
			return undefined
		}
		return entry
	}

	return {
		async getOrSet<T extends V = V>(
			key: string,
			fn: () => Promise<T> | T,
			setOptions?: CacheSetOptions<T>
		): Promise<T> {
			assertStaleMargin(setOptions?.staleMarginMs)
			const existing = lookup(key)
			if (existing?.inflight) {
				promote(key, existing)
				return existing.inflight as Promise<T>
			}
			const currentTime = now()
			const isStale =
				existing?.refreshAt !== undefined && existing.refreshAt <= currentTime
			if (hasFreshValue(existing, currentTime) && !isStale) {
				promote(key, existing!)
				return existing!.value as T
			}

			// Refresh in place so get() keeps serving a stale value meanwhile.
			const entry: Entry = existing ?? { hasValue: false }
			const startedAt = currentTime
			// Chain fill + cleanup onto the stored inflight promise so concurrent
			// callers observe fill/ttlMs errors and populated state identically.
			const inflight = (async () => fn())()
				.then((value) => {
					fill(entry, value, startedAt, setOptions)
					if (isExpired(entry) && store.get(key) === entry) {
						store.delete(key)
					}
					return value
				})
				.catch((error: unknown) => {
					if (!hasFreshValue(entry) && store.get(key) === entry) {
						store.delete(key)
					}
					throw error
				})
				.finally(() => {
					if (entry.inflight === inflight) {
						entry.inflight = undefined
					}
				})
			entry.inflight = inflight
			write(key, entry)
			return inflight
		},
		get<T extends V = V>(key: string): T | undefined {
			const entry = lookup(key)
			if (!hasFreshValue(entry)) return undefined
			promote(key, entry!)
			return entry!.value as T
		},
		has(key: string): boolean {
			return hasFreshValue(lookup(key))
		},
		set<T extends V = V>(
			key: string,
			value: T,
			setOptions?: CacheSetOptions<T>
		): void {
			const currentTime = now()
			const entry = fill({ hasValue: false }, value, currentTime, setOptions)
			if (isExpired(entry, currentTime)) {
				store.delete(key)
			} else {
				write(key, entry)
			}
		},
		delete(key: string): void {
			store.delete(key)
		},
		clear(): void {
			store.clear()
		},
		get size() {
			return store.size
		}
	}
}

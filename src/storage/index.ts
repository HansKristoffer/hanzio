/** The part of the Web `Storage` API (`localStorage`, `sessionStorage`) used here. */
export interface SyncStorageLike {
	getItem(key: string): string | null
	setItem(key: string, value: string): void
	removeItem(key: string): void
}

/** An async key-value store such as React Native's `AsyncStorage`. */
export interface AsyncStorageLike {
	getItem(key: string): Promise<string | null>
	setItem(key: string, value: string): Promise<void>
	removeItem(key: string): Promise<void>
}

export interface StorageItemOptions<T> {
	key: string
	/** Returned when nothing is stored or the stored value can't be read. */
	fallback: T
	/** Validates the deserialized value, e.g. `schema.parse`. Throwing means `fallback`. */
	parse?: ((raw: unknown) => T) | undefined
	/** Defaults to `JSON.stringify`. */
	serialize?: ((value: T) => string) | undefined
	/** Defaults to `JSON.parse`. */
	deserialize?: ((raw: string) => unknown) | undefined
}

export interface StorageItem<T> {
	readonly key: string
	get(): T
	set(value: T): void
	remove(): void
	/**
	 * Calls `listener` when another tab changes this key (the `storage` event).
	 * A no-op outside browsers. Returns an unsubscribe function.
	 */
	subscribe(listener: (value: T) => void): () => void
}

export interface AsyncStorageItem<T> {
	readonly key: string
	get(): Promise<T>
	set(value: T): Promise<void>
	remove(): Promise<void>
}

/** A `Map`-backed `SyncStorageLike`, for tests, SSR, or as a stand-in. */
export function createMemoryStorage(): SyncStorageLike {
	const map = new Map<string, string>()
	return {
		getItem: (key) => map.get(key) ?? null,
		setItem: (key, value) => {
			map.set(key, String(value))
		},
		removeItem: (key) => {
			map.delete(key)
		}
	}
}

type StorageEventLike = { key: string | null; storageArea: unknown }
type EventTargetLike = Record<
	'addEventListener' | 'removeEventListener',
	(type: 'storage', listener: (event: StorageEventLike) => void) => void
>

let sharedMemoryStorage: SyncStorageLike | undefined

function isSyncStorageLike(value: unknown): value is SyncStorageLike {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Partial<SyncStorageLike>).getItem === 'function' &&
		typeof (value as Partial<SyncStorageLike>).setItem === 'function' &&
		typeof (value as Partial<SyncStorageLike>).removeItem === 'function'
	)
}

// Reading `localStorage` itself throws in sandboxed iframes and some private modes.
// Node 25+ also exposes a stub `localStorage` object without Storage methods when no file is set.
function defaultStorage(): SyncStorageLike {
	try {
		const storage = (globalThis as { localStorage?: unknown }).localStorage
		if (isSyncStorageLike(storage)) return storage
	} catch {
		// Fall through to the shared in-memory store.
	}
	sharedMemoryStorage ??= createMemoryStorage()
	return sharedMemoryStorage
}

function createCodec<T>(options: StorageItemOptions<T>) {
	const {
		fallback,
		parse = (raw) => raw as T,
		serialize = JSON.stringify,
		deserialize = JSON.parse
	} = options
	return {
		serialize,
		decode(raw: string | null): T {
			if (raw === null) return fallback
			try {
				return parse(deserialize(raw))
			} catch {
				return fallback
			}
		}
	}
}

/**
 * A typed value persisted in `localStorage` (or any `SyncStorageLike`). Never
 * throws: missing, corrupt or invalid data reads as `fallback`, and when the
 * storage throws (quota, Safari private mode, sandboxed iframes) the latest
 * value is kept in memory for this item, so reads stay consistent this session.
 */
export function createStorageItem<T>(options: {
	key: string
	fallback: NoInfer<T>
	parse: (raw: unknown) => T
	serialize?: ((value: NoInfer<T>) => string) | undefined
	deserialize?: ((raw: string) => unknown) | undefined
	storage?: SyncStorageLike | undefined
}): StorageItem<T>
export function createStorageItem<T>(
	options: Omit<StorageItemOptions<T>, 'parse'> & {
		parse?: undefined
		storage?: SyncStorageLike | undefined
	}
): StorageItem<T>
export function createStorageItem<T>(
	options: StorageItemOptions<T> & { storage?: SyncStorageLike | undefined }
): StorageItem<T> {
	const { key, fallback, storage: explicitStorage } = options
	const resolveStorage = () => explicitStorage ?? defaultStorage()
	const { serialize, decode } = createCodec(options)
	// Set when a write failed; wins over whatever the storage still holds.
	let mirror: { value: T } | undefined

	const write = (value: T, action: () => void) => {
		try {
			action()
			mirror = undefined
		} catch {
			mirror = { value }
		}
	}

	const get = () => {
		if (mirror) return mirror.value
		try {
			return decode(resolveStorage().getItem(key))
		} catch {
			return fallback
		}
	}

	return {
		key,
		get,
		set: (value) =>
			write(value, () => {
				const storage = resolveStorage()
				const serialized = serialize(value)
				if (typeof serialized !== 'string') {
					storage.removeItem(key)
				} else {
					storage.setItem(key, serialized)
				}
			}),
		remove: () => write(fallback, () => resolveStorage().removeItem(key)),
		subscribe(listener) {
			const target = globalThis as unknown as Partial<EventTargetLike>
			if (!target.addEventListener || !target.removeEventListener) {
				return () => {}
			}
			const onStorage = (event: StorageEventLike) => {
				// `key` is null when the other tab called `storage.clear()`.
				if (event.storageArea !== resolveStorage()) return
				if (event.key !== key && event.key !== null) return
				mirror = undefined
				listener(get())
			}
			target.addEventListener('storage', onStorage)
			return () => target.removeEventListener?.('storage', onStorage)
		}
	}
}

/**
 * `createStorageItem` for async stores such as React Native's `AsyncStorage`.
 * Never rejects; same fallback and in-memory mirror behavior.
 */
export function createAsyncStorageItem<T>(options: {
	key: string
	fallback: NoInfer<T>
	parse: (raw: unknown) => T
	serialize?: ((value: NoInfer<T>) => string) | undefined
	deserialize?: ((raw: string) => unknown) | undefined
	storage: AsyncStorageLike
}): AsyncStorageItem<T>
export function createAsyncStorageItem<T>(
	options: Omit<StorageItemOptions<T>, 'parse'> & {
		parse?: undefined
		storage: AsyncStorageLike
	}
): AsyncStorageItem<T>
export function createAsyncStorageItem<T>(
	options: StorageItemOptions<T> & { storage: AsyncStorageLike }
): AsyncStorageItem<T> {
	const { key, fallback, storage } = options
	const { serialize, decode } = createCodec(options)
	let mirror: { value: T } | undefined
	let writeSeq = 0

	const write = async (value: T, action: () => Promise<void>) => {
		const seq = ++writeSeq
		try {
			await action()
			if (seq === writeSeq) mirror = undefined
		} catch {
			if (seq === writeSeq) mirror = { value }
		}
	}

	return {
		key,
		async get() {
			if (mirror) return mirror.value
			try {
				return decode(await storage.getItem(key))
			} catch {
				return fallback
			}
		},
		set: (value) =>
			write(value, () => {
				const serialized = serialize(value)
				return typeof serialized !== 'string'
					? storage.removeItem(key)
					: storage.setItem(key, serialized)
			}),
		remove: () => write(fallback, () => storage.removeItem(key))
	}
}

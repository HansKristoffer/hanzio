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

/**
 * What `createStorageItem` needs of a store. Without `removeItem`, `remove()`
 * writes the serialized `fallback` instead.
 */
type ItemStorage = Pick<SyncStorageLike, 'getItem' | 'setItem'> & {
	removeItem?: ((key: string) => void) | undefined
}

/**
 * A store, `null` to keep the value in memory only, or a function that returns
 * either. The function runs on each access, so `() => sessionStorage` is safe
 * where reading `sessionStorage` throws: a throwing function means `null`.
 */
type ItemStorageOption = ItemStorage | null | (() => ItemStorage | null)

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

function isItemStorage(value: unknown): value is ItemStorage {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Partial<ItemStorage>).getItem === 'function' &&
		typeof (value as Partial<ItemStorage>).setItem === 'function'
	)
}

function isSyncStorageLike(value: unknown): value is SyncStorageLike {
	return (
		isItemStorage(value) &&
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

function resolveStorage(
	storage: ItemStorageOption | undefined
): ItemStorage | null {
	if (storage === undefined) return defaultStorage()
	if (typeof storage !== 'function') return storage
	try {
		const resolved = storage()
		return isItemStorage(resolved) ? resolved : null
	} catch {
		return null
	}
}

/**
 * Stores strings as they are instead of as JSON. Spread it into the options:
 * `createStorageItem({ key: 'locale', fallback: 'en', ...rawStringCodec })`.
 * Next to a spread, TypeScript cannot infer the type from an inline `parse`
 * unless its parameter is annotated: `parse: (raw: unknown) => …`.
 */
export const rawStringCodec = {
	serialize: (value: string): string => value,
	deserialize: (raw: string): string => raw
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
 * A typed value persisted in `localStorage` (or any store with `getItem` and
 * `setItem`). Never throws: missing, corrupt or invalid data reads as
 * `fallback`, and when the storage throws (quota, Safari private mode,
 * sandboxed iframes) or is `null`, the latest value is kept in memory for this
 * item, so reads stay consistent this session.
 */
export function createStorageItem<T>(options: {
	key: string
	fallback: NoInfer<T>
	parse: (raw: unknown) => T
	serialize?: ((value: NoInfer<T>) => string) | undefined
	deserialize?: ((raw: string) => unknown) | undefined
	storage?: ItemStorageOption | undefined
}): StorageItem<T>
export function createStorageItem<T>(
	options: Omit<StorageItemOptions<T>, 'parse'> & {
		parse?: undefined
		storage?: ItemStorageOption | undefined
	}
): StorageItem<T>
export function createStorageItem<T>(
	options: StorageItemOptions<T> & {
		storage?: ItemStorageOption | undefined
	}
): StorageItem<T> {
	const { key, fallback, storage: storageOption } = options
	const resolve = () => resolveStorage(storageOption)
	const { serialize, decode } = createCodec(options)
	// Set when a write was not persisted; wins over whatever the storage still holds.
	let mirror: { value: T } | undefined

	// Writes `serialized`, or clears the key when it is not a string. A store
	// without `removeItem` gets the serialized fallback. False: nothing written.
	const persist = (storage: ItemStorage, serialized: unknown) => {
		if (typeof serialized === 'string') {
			storage.setItem(key, serialized)
		} else if (storage.removeItem) {
			storage.removeItem(key)
		} else {
			const cleared: unknown = serialize(fallback)
			if (typeof cleared !== 'string') return false
			storage.setItem(key, cleared)
		}
		return true
	}

	const write = (value: T, toSerialized: () => unknown) => {
		try {
			const storage = resolve()
			if (storage && persist(storage, toSerialized())) {
				mirror = undefined
				return
			}
		} catch {
			// Kept in memory below.
		}
		mirror = { value }
	}

	const get = () => {
		if (mirror) return mirror.value
		try {
			const storage = resolve()
			return storage ? decode(storage.getItem(key)) : fallback
		} catch {
			return fallback
		}
	}

	return {
		key,
		get,
		set: (value) => write(value, () => serialize(value)),
		remove: () => write(fallback, () => undefined),
		subscribe(listener) {
			const target = globalThis as unknown as Partial<EventTargetLike>
			if (!target.addEventListener || !target.removeEventListener) {
				return () => {}
			}
			const onStorage = (event: StorageEventLike) => {
				// `key` is null when the other tab called `storage.clear()`.
				const storage = resolve()
				if (!storage || event.storageArea !== storage) return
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

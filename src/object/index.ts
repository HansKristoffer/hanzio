import type { DeepReadonly } from '../types'

type ObjectKey<T> = (keyof T & string) | `${keyof T & number}`

type ObjectValue<T> = T[keyof T & (string | number)]

type ObjectEntry<T> =
	| { [K in keyof T & string]: [K, T[K]] }[keyof T & string]
	| { [K in keyof T & number]: [`${K}`, T[K]] }[keyof T & number]

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
	? Omit<T, K>
	: never

function setOwnProperty(
	target: object,
	key: PropertyKey,
	value: unknown
): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true
		})
	} else {
		;(target as Record<PropertyKey, unknown>)[key] = value
	}
}

/** `Object.keys` typed as the object's string and stringified numeric keys. */
export function typedKeys<T extends object>(object: T): ObjectKey<T>[] {
	return Object.keys(object) as ObjectKey<T>[]
}

// String and numeric keys a value of `T` always has, so `Object.keys` can't
// be empty. Index-signature and optional keys don't count.
type RequiredObjectKey<T> = {
	// biome-ignore lint/complexity/noBannedTypes: Empty-object assignability detects optional and index signature keys.
	[K in keyof T]-?: {} extends Pick<T, K> ? never : K
}[keyof T] &
	(string | number)

/**
 * `typedKeys` as a non-empty tuple, for APIs such as `z.enum` that need one.
 * Only accepts objects with at least one required key, and throws when the
 * object has no own enumerable keys at runtime.
 */
export function typedKeysNonEmpty<T extends object>(
	object: T &
		([RequiredObjectKey<T>] extends [never]
			? { 'typedKeysNonEmpty needs an object with a required key': never }
			: unknown)
): [ObjectKey<T>, ...ObjectKey<T>[]] {
	const keys = Object.keys(object)
	if (keys.length === 0) {
		throw new Error(
			'typedKeysNonEmpty expects an object with at least one own enumerable key, got none'
		)
	}
	return keys as [ObjectKey<T>, ...ObjectKey<T>[]]
}

/** `Object.entries` typed as `[key, value]` pairs per key. */
export function typedEntries<T extends object>(object: T): ObjectEntry<T>[] {
	return Object.entries(object) as ObjectEntry<T>[]
}

/** `Object.fromEntries` typed as `Record<K, V>`. */
export function typedFromEntries<const K extends PropertyKey, V>(
	entries: Iterable<readonly [K, V]>
): Record<K, V> {
	return Object.fromEntries(entries) as Record<K, V>
}

/** Builds a record with one entry per key. */
export function recordFromKeys<const K extends PropertyKey, V>(
	keys: readonly K[],
	fn: (key: K) => V
): Record<K, V> {
	return typedFromEntries(keys.map((key) => [key, fn(key)] as const))
}

// Same keys as `T` (numeric ones stringified, like `Object.keys`), keeping
// `?` but dropping `readonly`, with every value replaced by `R`.
type MappedValues<T, R> = {
	-readonly [K in keyof T as K extends string
		? K
		: K extends number
			? `${K}`
			: never]: R
}

/** Maps each own enumerable value; optional keys stay optional. */
export function mapValues<T extends object, R>(
	object: T,
	fn: (value: ObjectValue<T>, key: ObjectKey<T>) => R
): MappedValues<T, R> {
	const result: Record<string, R> = {}
	for (const key of Object.keys(object)) {
		const value = object[key as keyof T] as ObjectValue<T>
		setOwnProperty(result, key, fn(value, key as ObjectKey<T>))
	}
	return result as MappedValues<T, R>
}

export function pick<T extends object, const K extends keyof T>(
	object: T,
	keys: readonly K[]
): Pick<T, K> {
	const result = {} as Pick<T, K>
	for (const key of keys) {
		if (Object.hasOwn(object, key)) {
			setOwnProperty(result, key, object[key])
		}
	}
	return result
}

export function omit<T extends object, const K extends keyof T>(
	object: T,
	keys: readonly K[]
): DistributiveOmit<T, K> {
	const result = { ...object }
	for (const key of keys) delete result[key]
	return result as unknown as DistributiveOmit<T, K>
}

type Path = string | readonly (string | number)[]

const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d{0,8})$/

function isUnsafeKey(key: string): boolean {
	return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

function isArrayIndex(segment: string | number): boolean {
	return typeof segment === 'number'
		? Number.isInteger(segment) && segment >= 0 && segment < 1_000_000_000
		: ARRAY_INDEX_PATTERN.test(segment)
}

function toPath(path: Path): readonly (string | number)[] {
	if (typeof path !== 'string') return path
	return path === '' ? [] : path.split('.')
}

function assertSafePath(keys: readonly (string | number)[]): void {
	for (const key of keys) {
		if (isUnsafeKey(String(key))) {
			throw new Error(`Unsafe path segment: ${key}`)
		}
	}
}

/** Reads a nested value by dot path (`a.b.0.c`) or segment array; undefined when missing. */
export function getAtPath(object: unknown, path: Path): unknown {
	const keys = toPath(path)
	assertSafePath(keys)
	let current = object
	for (const key of keys) {
		if (current === null || typeof current !== 'object') return undefined
		current = (current as Record<PropertyKey, unknown>)[key]
	}
	return current
}

/** Writes a nested value in place, creating arrays for numeric segments and objects otherwise. */
export function setAtPath(object: object, path: Path, value: unknown): void {
	const keys = toPath(path)
	if (keys.length === 0) throw new Error('Path must not be empty')
	assertSafePath(keys)

	let current = object as Record<PropertyKey, unknown>
	for (let index = 0; index < keys.length - 1; index++) {
		const key = keys[index]!
		let next = Object.hasOwn(current, key) ? current[key] : undefined
		if (next === null || typeof next !== 'object') {
			next = isArrayIndex(keys[index + 1]!) ? [] : {}
			current[key] = next
		}
		current = next as Record<PropertyKey, unknown>
	}
	current[keys.at(-1)!] = value
}

function isFreezable(value: unknown): value is object {
	if (typeof value !== 'object' || value === null) return false
	if ('_zod' in value) return false
	const prototype = Object.getPrototypeOf(value)
	if (Array.isArray(value)) return prototype === Array.prototype
	return prototype === Object.prototype || prototype === null
}

function freezeValue(value: unknown, seen: WeakSet<object>): void {
	if (!isFreezable(value)) return
	if (seen.has(value)) return
	seen.add(value)
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)
		if (descriptor && 'value' in descriptor) {
			freezeValue(descriptor.value, seen)
		}
	}
	Object.freeze(value)
}

/**
 * Recursively freezes plain objects (prototype `Object.prototype` or `null`) and arrays,
 * including symbol keys (`Reflect.ownKeys`), cycle-safe via `WeakSet`. Skips functions,
 * Zod schemas (`_zod`), and any object with a non-plain prototype (class instances,
 * `Date`, `RegExp`, `Map`, `Set`, `TypedArray`).
 */
export function deepFreeze<T>(value: T): DeepReadonly<T> {
	freezeValue(value, new WeakSet())
	return value as DeepReadonly<T>
}

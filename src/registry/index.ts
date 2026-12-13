/** Keys present in `T` that do not exist in `Reference`; each maps to `never`. */
export type NoExtraKeys<T, Reference> = {
	readonly [K in Exclude<keyof T, keyof Reference>]: never
}

/** Enforces that any entry declaring `{ readonly key: string }` sits under its own key. */
export type KeyedUnder<E> = {
	readonly [K in keyof E]: E[K] extends { readonly key: string }
		? { readonly key: K }
		: unknown
}

type KeyedEntry = { readonly key: string }

// A slot with key 'a' | 'b' guarantees neither key. A string or template
// index signature also permits an empty record.
type SingleKey<K extends string, All = K> = K extends unknown
	? [All] extends [K]
		? Record<never, never> extends Record<K, unknown>
			? never
			: K
		: never
	: never

// Only fixed tuple positions guarantee an entry, even with a spread tail.
type RegisteredKey<E extends readonly KeyedEntry[]> = {
	[I in keyof E & `${number}`]: SingleKey<E[I]['key']>
}[keyof E & `${number}`]

export type RegistryIndex<E extends readonly KeyedEntry[]> = {
	readonly keys: { readonly [I in keyof E]: E[I]['key'] }
	readonly get: {
		<K extends RegisteredKey<E>>(
			key: K
		): Extract<E[number], { readonly key: K }>
		(key: string): E[number] | undefined
	}
}

/**
 * Index ordered definitions by their unique string keys. A known tuple key
 * selects its exact entry. Open lookups can miss, including on dynamic lists.
 */
export function indexRegistry<const E extends readonly KeyedEntry[]>(
	entries: E
): RegistryIndex<E>
export function indexRegistry(entries: readonly KeyedEntry[]) {
	const byKey = new Map<string, KeyedEntry>()
	for (const entry of entries) {
		const key = entry?.key
		if (typeof key !== 'string') {
			throw new TypeError(`Expected a string registry key, got ${String(key)}`)
		}
		if (byKey.has(key)) throw new Error(`Duplicate registry key "${key}"`)
		byKey.set(key, entry)
	}

	return Object.freeze({
		keys: Object.freeze([...byKey.keys()]),
		get: (key: string) => byKey.get(key)
	})
}

/**
 * Freezes a shallow copy of a keyed registry after checking `entry.key === registryKey`
 * at compile time (`KeyedUnder`) and runtime.
 */
export function defineRegistry<const E extends KeyedUnder<E>>(
	entries: E
): Readonly<E> {
	for (const registryKey of Object.keys(entries)) {
		const entry: unknown = (entries as Record<string, unknown>)[registryKey]
		if (typeof entry !== 'object' || entry === null || !('key' in entry)) {
			continue
		}
		const { key } = entry
		if (typeof key === 'string' && key !== registryKey) {
			throw new Error(
				`Registry entry "${registryKey}" declares mismatched key "${key}"`
			)
		}
	}
	return Object.freeze({ ...entries }) as Readonly<E>
}

/**
 * Runtime 1:1 parity and contract-identity check for paired contract/implementation registries
 * (checks missing keys, extra keys, and `impl.contract === contracts[key]`, then returns a
 * frozen shallow copy). Wrap with a domain-typed 2-arg function using `NoExtraKeys<I, C>` so
 * each engine keeps its own `Implemented<C[K]>` constraint.
 */
export function assertPairedRegistry<
	const C extends Readonly<Record<string, object>>,
	const I extends Readonly<Record<string, { readonly contract: object }>>
>(contracts: C, implementations: I): Readonly<I> {
	const contractKeys = Object.keys(contracts)
	const implementationKeys = Object.keys(implementations)

	const missing = contractKeys.filter(
		(key) => !Object.hasOwn(implementations, key)
	)
	const extra = implementationKeys.filter(
		(key) => !Object.hasOwn(contracts, key)
	)

	if (missing.length > 0 || extra.length > 0) {
		const parts: string[] = []
		if (missing.length > 0) {
			parts.push(`missing: ${missing.join(', ')}`)
		}
		if (extra.length > 0) {
			parts.push(`extra: ${extra.join(', ')}`)
		}
		throw new Error(`Paired registry key mismatch (${parts.join('; ')})`)
	}

	for (const key of contractKeys) {
		const contract = contracts[key]
		const impl = implementations[key]
		if (
			typeof impl !== 'object' ||
			impl === null ||
			impl.contract !== contract
		) {
			throw new Error(
				`Paired registry entry "${key}" does not reference the registered contract instance`
			)
		}
	}

	return Object.freeze({ ...implementations }) as Readonly<I>
}

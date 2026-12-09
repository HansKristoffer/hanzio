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

/**
 * Freezes a shallow copy of a keyed registry after checking `entry.key === registryKey`
 * at compile time (`KeyedUnder`) and runtime.
 */
export function defineRegistry<const E extends KeyedUnder<E>>(
	entries: E
): Readonly<E> {
	for (const registryKey of Object.keys(entries)) {
		const entry = (entries as Record<string, unknown>)[registryKey]
		if (
			typeof entry === 'object' &&
			entry !== null &&
			'key' in entry &&
			typeof (entry as { readonly key?: unknown }).key === 'string' &&
			(entry as { readonly key: string }).key !== registryKey
		) {
			throw new Error(
				`Registry entry "${registryKey}" declares mismatched key "${(entry as { readonly key: string }).key}"`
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

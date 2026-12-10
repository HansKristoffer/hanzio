import { isDeepStrictEqual } from 'node:util'
import type { NoExtraKeys } from '../registry'

/** Deterministic PRNG returning floats in `[0, 1)` (Mulberry32). */
export function seededRandom(seed: number): () => number {
	if (!Number.isFinite(seed)) {
		throw new RangeError(`seededRandom expects a finite seed, got ${seed}`)
	}
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/** Structural shape satisfied by Zod 4 classic schemas without importing `zod`. */
export interface JsonSchemaConvertible {
	toJSONSchema(params?: { io?: 'input' | 'output' }): Record<string, unknown>
}

export interface SafeCodec<V> {
	safeEncode(
		value: V
	):
		| { readonly success: true; readonly data: unknown }
		| { readonly success: false; readonly error: { readonly issues: unknown } }
	safeDecode(
		input: unknown
	):
		| { readonly success: true; readonly data: V }
		| { readonly success: false; readonly error: { readonly issues: unknown } }
}

export type RoundTripFailure<V> = {
	readonly value: V
	readonly encoded: unknown
	readonly decoded: unknown
}

/** Synchronously checks `safeDecode(safeEncode(x))` equals `x` (`isDeepStrictEqual` default). */
export function roundTripFailures<V>(
	codec: SafeCodec<V>,
	samples: readonly V[],
	options?: { readonly equals?: (a: V, b: V) => boolean }
): RoundTripFailure<V>[] {
	const equals = options?.equals ?? isDeepStrictEqual
	const failures: RoundTripFailure<V>[] = []

	for (const value of samples) {
		let encoded: ReturnType<SafeCodec<V>['safeEncode']>
		try {
			encoded = codec.safeEncode(value)
		} catch (error) {
			failures.push({ value, encoded: error, decoded: undefined })
			continue
		}
		if (!encoded.success) {
			failures.push({ value, encoded: encoded.error, decoded: undefined })
			continue
		}
		let decoded: ReturnType<SafeCodec<V>['safeDecode']>
		try {
			decoded = codec.safeDecode(encoded.data)
		} catch (error) {
			failures.push({ value, encoded: encoded.data, decoded: error })
			continue
		}
		if (!decoded.success) {
			failures.push({ value, encoded: encoded.data, decoded: decoded.error })
			continue
		}
		if (!equals(value, decoded.data)) {
			failures.push({ value, encoded: encoded.data, decoded: decoded.data })
		}
	}

	return failures
}

/**
 * Synchronously calls `schema.toJSONSchema({ io: 'input' })` and `{ io: 'output' }`
 * (in Zod 4, only `io: 'output'` throws on `.transform()`). Throws naming direction on failure.
 */
export function assertJsonSchemaSafe(
	schema: JsonSchemaConvertible,
	label?: string
): void {
	const prefix = label ? `Schema "${label}"` : 'Schema'
	for (const io of ['input', 'output'] as const) {
		try {
			schema.toJSONSchema({ io })
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			throw new Error(
				`${prefix} is not JSON-Schema-safe for io: "${io}": ${detail}`,
				{ cause: error }
			)
		}
	}
}

/**
 * Loops every key of `registry` paired with a total `fixtures` map (`NoExtraKeys` at compile time
 * and exact key-set parity at runtime). Fixtures are typed per key where declared and passed to
 * `visit` at the erased/union view when running.
 */
export function forEachRegistered<
	const R extends { readonly [K in keyof R]: unknown },
	const F extends { readonly [K in keyof R]: unknown }
>(
	registry: R,
	fixtures: F & NoExtraKeys<F, R>,
	visit: (key: keyof R & string, entry: R[keyof R], fixture: F[keyof R]) => void
): void {
	const registryKeys = Object.keys(registry)
	const fixtureKeys = Object.keys(fixtures)

	const missing = registryKeys.filter((key) => !Object.hasOwn(fixtures, key))
	const extra = fixtureKeys.filter((key) => !Object.hasOwn(registry, key))

	if (missing.length > 0 || extra.length > 0) {
		const parts: string[] = []
		if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`)
		if (extra.length > 0) parts.push(`extra: ${extra.join(', ')}`)
		throw new Error(`forEachRegistered key mismatch (${parts.join('; ')})`)
	}

	for (const key of registryKeys) {
		const typedKey = key as keyof R & string
		visit(typedKey, registry[typedKey], fixtures[typedKey])
	}
}

export type TransitionGraphProblem<S extends string = string> =
	| { readonly kind: 'unreachable'; readonly state: S }
	| { readonly kind: 'unknown-target'; readonly from: S; readonly to: string }
	| {
			readonly kind: 'terminal-has-outgoing'
			readonly state: S
			readonly targets: readonly S[]
	  }

/**
 * Pure graph-level conformance check for any finite state machine transition table
 * (including `createStateMachine(...).config.stateTransitions`): flags unreachable states
 * from `initial`, edges pointing to undeclared states, and terminal states with outgoing edges.
 */
export function transitionGraphProblems<const S extends string>(spec: {
	readonly initial: NoInfer<S>
	readonly transitions: Readonly<Record<S, readonly NoInfer<S>[]>>
	readonly terminal?: readonly NoInfer<S>[]
}): TransitionGraphProblem<S>[] {
	const declared = Object.keys(spec.transitions) as S[]
	const declaredSet = new Set<string>(declared)

	if (!declaredSet.has(spec.initial)) {
		throw new Error(
			`transitionGraphProblems: initial state "${spec.initial}" is not declared in transitions`
		)
	}

	const problems: TransitionGraphProblem<S>[] = []

	for (const from of declared) {
		for (const to of spec.transitions[from]) {
			if (!declaredSet.has(to)) {
				problems.push({ kind: 'unknown-target', from, to })
			}
		}
	}

	if (spec.terminal) {
		for (const state of new Set(spec.terminal)) {
			if (!declaredSet.has(state)) {
				throw new Error(
					`transitionGraphProblems: terminal state "${state}" is not declared in transitions`
				)
			}
			const targets = spec.transitions[state]
			if (targets.length > 0) {
				problems.push({
					kind: 'terminal-has-outgoing',
					state,
					targets: [...targets]
				})
			}
		}
	}

	const reachable = new Set<string>([spec.initial])
	const queue: S[] = [spec.initial]
	for (let index = 0; index < queue.length; index++) {
		const current = queue[index]!
		for (const next of spec.transitions[current]) {
			if (declaredSet.has(next) && !reachable.has(next)) {
				reachable.add(next)
				queue.push(next)
			}
		}
	}

	for (const state of declared) {
		if (!reachable.has(state)) {
			problems.push({ kind: 'unreachable', state })
		}
	}

	return problems
}

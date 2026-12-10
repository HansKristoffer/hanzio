export type MaybePromise<T> = T | Promise<T>

/** Union of an object type's values. */
export type ValueOf<T> = T[keyof T]

/** Union of an array or tuple's element types. */
export type ElementOf<T extends readonly unknown[]> = T[number]

export type NonEmptyArray<T> = [T, ...T[]]

/** Flattens intersections into one object type so hovers stay readable. */
export type Simplify<T> = T extends
	| null
	| undefined
	| ((...args: never[]) => unknown)
	? T
	: { [K in keyof T]: T[K] } & {}

export type Nullable<T> = T | null | undefined

type Primitive = string | number | boolean | bigint | symbol | null | undefined

/**
 * Recursive readonly type. Primitives, `unknown`, `any`, functions, Dates, RegExps, Errors,
 * Promises, typed arrays, and Zod schemas (`_zod`) are leaves. `Map` and `Set` become
 * `ReadonlyMap` / `ReadonlySet` at the type level (note: `deepFreeze` skips non-plain
 * prototypes at runtime, and mapped readonly rewrites drop `private`/`protected`/`#` class
 * members so such instances lose class assignability).
 */
export type DeepReadonly<T> = unknown extends T
	? T
	: T extends Primitive
		? T
		: T extends (...args: never[]) => unknown
			? T
			: T extends { readonly _zod: unknown }
				? T
				: T extends Date | RegExp | Error | Promise<unknown> | ArrayBufferView
					? T
					: T extends ReadonlyMap<infer K, infer V>
						? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
						: T extends ReadonlySet<infer V>
							? ReadonlySet<DeepReadonly<V>>
							: { readonly [K in keyof T]: DeepReadonly<T[K]> }

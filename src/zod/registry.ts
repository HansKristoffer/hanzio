import { z } from 'zod'
import type { Simplify } from '../types'

type ExtraOutput<E extends z.ZodRawShape> = [keyof E] extends [never]
	? unknown
	: Readonly<z.core.$InferObjectOutput<E, z.core.$strict['out']>>

type ExtraInput<E extends z.ZodRawShape> = [keyof E] extends [never]
	? unknown
	: Readonly<z.core.$InferObjectInput<E, z.core.$strict['in']>>

type SchemaAt<
	Entry,
	PickKey extends PropertyKey | undefined
> = PickKey extends keyof Entry
	? Entry[PickKey] extends z.ZodType
		? Entry[PickKey]
		: never
	: Entry extends z.ZodType
		? Entry
		: never

type RegistryBranchSchema<
	K extends string,
	D extends string,
	V extends string,
	S extends z.ZodType,
	E extends z.ZodRawShape
> = z.ZodType<
	Simplify<
		{ readonly [Key in D]: K } & Readonly<
			z.core.$InferObjectOutput<
				{ readonly [Key in V]: S },
				z.core.$strict['out']
			>
		> &
			ExtraOutput<E>
	>,
	Simplify<
		{ readonly [Key in D]: K } & Readonly<
			z.core.$InferObjectInput<{ readonly [Key in V]: S }, z.core.$strict['in']>
		> &
			ExtraInput<E>
	>
>

export type RegistryBranches<
	R,
	D extends string,
	V extends string,
	P extends PropertyKey | undefined,
	E extends z.ZodRawShape
> = {
	[K in keyof R & string]: RegistryBranchSchema<K, D, V, SchemaAt<R[K], P>, E>
}[keyof R & string]

function isZodSchema(value: unknown): value is z.ZodType {
	return typeof value === 'object' && value !== null && '_zod' in value
}

/**
 * Builds a real `z.discriminatedUnion(discriminator, branches)` from a registry at runtime
 * while preserving the exact correlated mapped union output and input types (works with or
 * without `extra`, and composes directly inside `zVersioned`).
 *
 * Defaults to `z.strictObject` per branch (pass `strict: false` for stripping `z.object`, e.g.
 * when migrating existing strip wire schemas). Rejects `extra` keys colliding with
 * `discriminator` or `as` at compile time and runtime. Returns `z.never()` on an empty registry.
 */
export function zRegistryUnion<
	const R extends { readonly [K in keyof R]: z.ZodType },
	const D extends string,
	const V extends string,
	const E extends z.ZodRawShape = Record<never, never>
>(
	registry: R,
	options: {
		readonly discriminator: D
		readonly as: V
		readonly extra?: E & {
			readonly [K in keyof E]: K extends D | V ? never : z.ZodType
		}
		readonly strict?: boolean
	}
): z.ZodDiscriminatedUnion<
	readonly RegistryBranches<R, D, V, undefined, E>[],
	D
>
export function zRegistryUnion<
	const R extends { readonly [K in keyof R]: Record<P, z.ZodType> },
	const D extends string,
	const P extends keyof R[keyof R] & string,
	const V extends string,
	const E extends z.ZodRawShape = Record<never, never>
>(
	registry: R,
	options: {
		readonly discriminator: D
		readonly pick: P
		readonly as: V
		readonly extra?: E & {
			readonly [K in keyof E]: K extends D | V ? never : z.ZodType
		}
		readonly strict?: boolean
	}
): z.ZodDiscriminatedUnion<readonly RegistryBranches<R, D, V, P, E>[], D>
export function zRegistryUnion(
	registry: Record<string, unknown>,
	options: {
		readonly discriminator: string
		readonly pick?: string
		readonly as: string
		readonly extra?: z.ZodRawShape
		readonly strict?: boolean
	}
): z.ZodType {
	const { discriminator, pick, as, extra, strict = true } = options

	if (discriminator === as) {
		throw new Error(
			`zRegistryUnion: discriminator and "as" cannot both be "${discriminator}"`
		)
	}

	if (extra !== undefined) {
		for (const key of Object.keys(extra)) {
			if (key === discriminator || key === as) {
				const target = key === discriminator ? 'discriminator' : 'as'
				throw new Error(
					`zRegistryUnion: extra key "${key}" collides with ${target} key "${key}"`
				)
			}
		}
	}

	const keys = Object.keys(registry)
	if (keys.length === 0) {
		return z.never()
	}

	const branches: z.ZodObject<z.ZodRawShape>[] = []
	for (const key of keys) {
		const entry = registry[key]
		const valueSchema =
			pick !== undefined
				? typeof entry === 'object' && entry !== null
					? (entry as Record<string, unknown>)[pick]
					: undefined
				: entry

		if (!isZodSchema(valueSchema)) {
			const location = pick !== undefined ? `${key}.${pick}` : key
			throw new Error(
				`zRegistryUnion: registry entry "${location}" is not a Zod schema`
			)
		}

		const shape: z.ZodRawShape = {
			...(extra ?? {}),
			[discriminator]: z.literal(key),
			[as]: valueSchema
		}
		branches.push(strict ? z.strictObject(shape) : z.object(shape))
	}

	const [first, ...rest] = branches
	return z.discriminatedUnion(discriminator, [first!, ...rest])
}

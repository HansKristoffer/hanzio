import { expect, test } from 'bun:test'
import type {
	DeepReadonly,
	ElementOf,
	MaybePromise,
	NonEmptyArray,
	Nullable,
	Simplify,
	ValueOf
} from '.'

type Equal<A, B> =
	(<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2
		? true
		: false

test('type helpers resolve to the expected types', () => {
	const checks: [
		Equal<MaybePromise<number>, number | Promise<number>>,
		Equal<ValueOf<{ a: 1; b: 'x' }>, 1 | 'x'>,
		Equal<ElementOf<readonly ['a', 'b']>, 'a' | 'b'>,
		Equal<ElementOf<string[]>, string>,
		Equal<NonEmptyArray<number>, [number, ...number[]]>,
		Equal<Nullable<string>, string | null | undefined>,
		Equal<Simplify<{ a: 1 } & { b: 2 }>, { a: 1; b: 2 }>,
		Equal<Simplify<null>, null>,
		Equal<Simplify<undefined>, undefined>,
		Equal<Simplify<{ a: 1 } | null | undefined>, { a: 1 } | null | undefined>,
		Equal<Simplify<() => void>, () => void>,
		Equal<
			Simplify<(a: string, b?: number) => boolean>,
			(a: string, b?: number) => boolean
		>,
		Equal<
			Simplify<(() => void) & { cancel(): void }>,
			(() => void) & { cancel(): void }
		>,
		Equal<
			Simplify<({ a: 1 } & { b: 2 }) | ({ c: 3 } & { d: 4 })>,
			{ a: 1; b: 2 } | { c: 3; d: 4 }
		>
	] = [
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true
	]
	expect(checks.every(Boolean)).toBe(true)

	// @ts-expect-error a non-empty array needs a first element
	const _empty: NonEmptyArray<number> = []
})

test('DeepReadonly preserves leaves and freezes nested containers', () => {
	type FakeZod = { readonly _zod: { readonly def: string }; parse: () => void }
	const checks: [
		Equal<DeepReadonly<string>, string>,
		Equal<DeepReadonly<unknown>, unknown>,
		Equal<DeepReadonly<never>, never>,
		Equal<DeepReadonly<() => void>, () => void>,
		Equal<DeepReadonly<Date>, Date>,
		Equal<DeepReadonly<RegExp>, RegExp>,
		Equal<DeepReadonly<Error>, Error>,
		Equal<DeepReadonly<Promise<number>>, Promise<number>>,
		Equal<DeepReadonly<Uint8Array>, Uint8Array>,
		Equal<DeepReadonly<FakeZod>, FakeZod>,
		Equal<
			DeepReadonly<{ raw: unknown; meta: Record<string, unknown> }>,
			{
				readonly raw: unknown
				readonly meta: { readonly [x: string]: unknown }
			}
		>,
		Equal<
			DeepReadonly<{ a: { b: number[] } }>,
			{ readonly a: { readonly b: readonly number[] } }
		>,
		Equal<
			DeepReadonly<Map<string, { x: number }>>,
			ReadonlyMap<string, { readonly x: number }>
		>,
		Equal<DeepReadonly<Set<{ x: number }>>, ReadonlySet<{ readonly x: number }>>
	] = [
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true
	]
	expect(checks.every(Boolean)).toBe(true)
})

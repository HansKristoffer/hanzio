import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { zRegistryUnion } from './registry'

describe('zRegistryUnion', () => {
	test('builds a strict discriminated union from a direct schema registry without extra', () => {
		const schemas = {
			card: z.strictObject({ last4: z.string() }),
			cash: z.strictObject({ tendered: z.coerce.number() })
		} as const

		const union = zRegistryUnion(schemas, {
			discriminator: 'kind',
			as: 'payload'
		})

		expect(union).toBeInstanceOf(z.ZodDiscriminatedUnion)

		const parsed = union.parse({ kind: 'cash', payload: { tendered: '42' } })
		expect(parsed).toEqual({ kind: 'cash', payload: { tendered: 42 } })

		// Strict by default: unknown outer keys fail.
		expect(
			union.safeParse({ kind: 'card', payload: { last4: '4242' }, extra: 1 })
				.success
		).toBe(false)

		// Both JSON Schema directions succeed (for input-only schemas with no transform).
		const pure = zRegistryUnion(
			{
				card: z.strictObject({ last4: z.string() }),
				cash: z.strictObject({ tendered: z.number() })
			},
			{ discriminator: 'kind', as: 'payload' }
		)
		expect(pure.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(pure.toJSONSchema({ io: 'output' })).toBeDefined()

		type Out = z.output<typeof union>
		type In = z.input<typeof union>
		const okOut: Out = { kind: 'card', payload: { last4: '4242' } }
		const okIn: In = { kind: 'cash', payload: { tendered: '10' } }
		expect(okOut.kind).toBe('card')
		expect(okIn.kind).toBe('cash')

		const _typeCheck = () => {
			// @ts-expect-error mismatched payload for kind 'card'
			const _badOut: Out = { kind: 'card', payload: { tendered: 10 } }
			// @ts-expect-error unknown discriminator value
			const _badKind: Out = { kind: 'crypto', payload: { last4: '0000' } }
			void _badOut
			void _badKind
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('supports pick mode, extra fields, and strict: false strip mode', () => {
		const contracts = {
			text: {
				key: 'text',
				valueSchema: z.string()
			},
			count: {
				key: 'count',
				valueSchema: z.number().int()
			}
		} as const

		const withExtra = zRegistryUnion(contracts, {
			discriminator: 'kind',
			pick: 'valueSchema',
			as: 'value',
			extra: {
				version: z.literal(1),
				note: z.string().optional()
			}
		})

		expect(
			withExtra.parse({ version: 1, kind: 'text', value: 'hello' })
		).toEqual({ version: 1, kind: 'text', value: 'hello' })
		expect(
			withExtra.parse({
				version: 1,
				kind: 'count',
				value: 3,
				note: 'counted'
			})
		).toEqual({ version: 1, kind: 'count', value: 3, note: 'counted' })

		expect(withExtra.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(withExtra.toJSONSchema({ io: 'output' })).toBeDefined()

		const stripped = zRegistryUnion(contracts, {
			discriminator: 'kind',
			pick: 'valueSchema',
			as: 'value',
			strict: false
		})
		expect(
			stripped.parse({ kind: 'text', value: 'hi', ignored: true })
		).toEqual({ kind: 'text', value: 'hi' })

		type WithExtraOut = z.output<typeof withExtra>
		const ok: WithExtraOut = { version: 1, kind: 'count', value: 5 }
		expect(ok.version).toBe(1)

		const _typeCheck = () => {
			// @ts-expect-error 'text' branch expects string value, not number
			const _badPayload: WithExtraOut = {
				version: 1,
				kind: 'text',
				value: 5
			}
			const _badVersion: WithExtraOut = {
				// @ts-expect-error extra version literal must be 1
				version: 2,
				kind: 'text',
				value: 'ok'
			}
			void _badPayload
			void _badVersion
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('rejects extra keys colliding with discriminator or as at compile time and runtime', () => {
		const schemas = { a: z.string() } as const

		expect(() =>
			// @ts-expect-error extra key 'kind' collides with discriminator
			zRegistryUnion(schemas, {
				discriminator: 'kind',
				as: 'value',
				extra: {
					kind: z.number()
				}
			})
		).toThrow('extra key "kind" collides with discriminator')

		expect(() =>
			// @ts-expect-error extra key 'value' collides with as
			zRegistryUnion(schemas, {
				discriminator: 'kind',
				as: 'value',
				extra: {
					value: z.number()
				}
			})
		).toThrow('extra key "value" collides with as')

		expect(() =>
			zRegistryUnion(schemas, {
				discriminator: 'same',
				as: 'same'
			})
		).toThrow('cannot both be "same"')
	})

	test('returns z.never() for an empty registry and throws for non-schema entries', () => {
		const empty = zRegistryUnion({}, { discriminator: 'kind', as: 'value' })
		expect(empty.safeParse({ kind: 'a', value: 1 }).success).toBe(false)
		expect(empty.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(empty.toJSONSchema({ io: 'output' })).toBeDefined()

		expect(() =>
			zRegistryUnion(
				{ bad: 'not-a-schema' as unknown as z.ZodType },
				{ discriminator: 'kind', as: 'value' }
			)
		).toThrow('registry entry "bad" is not a Zod schema')
	})

	test('preserves optionality for .exactOptional(), .optional(), and .default() entry schemas', () => {
		const union = zRegistryUnion(
			{
				exact: z.string().exactOptional(),
				opt: z.string().optional(),
				def: z.string().default('fallback')
			},
			{ discriminator: 'kind', as: 'val' }
		)

		const parsedExact = union.parse({ kind: 'exact' })
		expect(parsedExact).toEqual({ kind: 'exact' })
		expect('val' in parsedExact).toBe(false)

		expect(union.parse({ kind: 'opt' })).toEqual({ kind: 'opt' })
		expect(union.parse({ kind: 'def' })).toEqual({
			kind: 'def',
			val: 'fallback'
		})

		type Out = z.output<typeof union>
		type In = z.input<typeof union>
		const validInExact: In = { kind: 'exact' }
		const validInOpt: In = { kind: 'opt' }
		const validInDef: In = { kind: 'def' }
		expect([validInExact.kind, validInOpt.kind, validInDef.kind]).toEqual([
			'exact',
			'opt',
			'def'
		])

		const _typeCheck = (out: Out) => {
			if (out.kind === 'exact') {
				// @ts-expect-error exactOptional branch property is optional and may be undefined
				const _mustBeString: string = out.val
				void _mustBeString
			}
			if (out.kind === 'def') {
				const _alwaysString: string = out.val
				void _alwaysString
			}
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

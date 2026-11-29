import { describe, expect, expectTypeOf, test } from 'bun:test'
import { z } from 'zod'
import * as zm from 'zod/mini'
import { jsonToZodSchemaMapper } from './jsonToZodSchemaMapper'
import {
	createMinMaxFilter,
	type MinMaxFilter,
	toGteLteFilter,
	toGtLtFilter,
	zodMinMaxFilter
} from './zodMinMaxFilter'
import { zodToExample, zodToTypeString } from './zodToTypeString'

describe('toGteLteFilter', () => {
	test('maps min/max to gte/lte', () => {
		expect(toGteLteFilter({ min: 1, max: 10 })).toEqual({ gte: 1, lte: 10 })
		expect(toGteLteFilter({ min: 5 })).toEqual({ gte: 5 })
		expect(toGteLteFilter({})).toBeUndefined()
		expect(toGteLteFilter(undefined)).toBeUndefined()
	})

	test('toGtLtFilter maps min/max to exclusive gt/lt', () => {
		expect(toGtLtFilter({ min: 1, max: 10 })).toEqual({ gt: 1, lt: 10 })
		expect(toGtLtFilter({ max: 10 })).toEqual({ lt: 10 })
		expect(toGtLtFilter({})).toBeUndefined()
	})

	test('createMinMaxFilter works with dates', () => {
		const filter = createMinMaxFilter(z.coerce.date()).parse({
			min: '2024-01-01'
		})
		const range: { gte?: Date; lte?: Date } | undefined = toGteLteFilter(filter)

		expect(range).toEqual({ gte: new Date('2024-01-01') })
		expect(() => createMinMaxFilter(z.date()).parse({ max: 'x' })).toThrow()
	})

	test('accepts readonly filters and explicit undefined bounds', () => {
		const readonlyFilter = { min: 2, max: undefined } as const
		const range = toGteLteFilter(readonlyFilter)
		expect(range).toEqual({ gte: 2 })
		expectTypeOf(range).toEqualTypeOf<{ gte?: 2; lte?: 2 } | undefined>()

		const parsed = zodMinMaxFilter.parse({ min: 1 })
		const numFilter: MinMaxFilter<number> = parsed
		expect(toGtLtFilter(numFilter)).toEqual({ gt: 1 })
	})
})

describe('jsonToZodSchemaMapper', () => {
	test('maps and parses nested objects', () => {
		const schema = z.object({
			name: z.string(),
			nested: z.object({ count: z.number() })
		})

		const raw = {
			name: 'a',
			nested: { count: 2 }
		}

		const out = jsonToZodSchemaMapper(raw, schema, {})
		expect(out).toEqual({ name: 'a', nested: { count: 2 } })
	})

	test('accepts nested configs for objects and arrays of objects', () => {
		const schema = z.object({
			id: z.string(),
			owner: z.object({ name: z.string() }).optional(),
			items: z.array(z.object({ sku: z.string(), qty: z.number() }))
		})

		const raw = {
			user_id: '1',
			owner: { full_name: 'Ada' },
			items: [
				{ code: 'a', qty: 1 },
				{ code: 'b', qty: 2 }
			]
		}

		const out = jsonToZodSchemaMapper(raw, schema, {
			id: (json) => json.user_id,
			owner: { name: (json) => json.full_name },
			items: { sku: (json) => json.code }
		})

		expect(out).toEqual({
			id: '1',
			owner: { name: 'Ada' },
			items: [
				{ sku: 'a', qty: 1 },
				{ sku: 'b', qty: 2 }
			]
		})
	})

	test('threads nested input types for interface inputs', () => {
		interface RawOrder {
			order_id: string
			owner: { full_name: string }
			items: { code: string; qty: number }[]
		}

		const schema = z.object({
			id: z.string(),
			owner: z.object({ name: z.string() }),
			items: z.array(z.object({ sku: z.string(), qty: z.number() }))
		})

		const raw: RawOrder = {
			order_id: 'o1',
			owner: { full_name: 'Grace' },
			items: [{ code: 'x', qty: 3 }]
		}

		const out = jsonToZodSchemaMapper(raw, schema, {
			id: (json) => {
				expectTypeOf(json).toEqualTypeOf<RawOrder>()
				return json.order_id
			},
			owner: {
				name: (json) => {
					expectTypeOf(json).toEqualTypeOf<{ full_name: string }>()
					return json.full_name
				}
			},
			items: {
				sku: (json) => {
					expectTypeOf(json).toEqualTypeOf<{ code: string; qty: number }>()
					return json.code
				}
			}
		})

		expect(out).toEqual({
			id: 'o1',
			owner: { name: 'Grace' },
			items: [{ sku: 'x', qty: 3 }]
		})

		const _typeCheck = () => {
			jsonToZodSchemaMapper(raw, schema, {
				// @ts-expect-error unknown property on nested owner input
				owner: { name: (json) => json.missing_field },
				// @ts-expect-error unknown property on nested item input
				items: { sku: (json) => json.missing_field }
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('supports wrapped root/nested schemas and zod/mini', () => {
		const wrapped = z
			.object({
				name: z.string(),
				nested: z.object({ label: z.string() }).default({ label: 'none' }),
				items: z.array(z.object({ sku: z.string() }).nullable()).readonly()
			})
			.readonly()

		const out = jsonToZodSchemaMapper(
			{
				full_name: 'Linus',
				nested: { raw_label: 'core' },
				items: [{ code: 'k1' }, null]
			},
			wrapped,
			{
				name: (json) => json.full_name,
				nested: { label: (json) => json.raw_label },
				items: { sku: (json) => json.code }
			}
		)
		expect(out).toEqual({
			name: 'Linus',
			nested: { label: 'core' },
			items: [{ sku: 'k1' }, null]
		})

		const miniSchema = zm.object({
			id: zm.string(),
			nested: zm.optional(zm.object({ name: zm.string() }))
		})
		const miniOut = jsonToZodSchemaMapper(
			{ user_id: '7', nested: { full_name: 'Ada' } },
			miniSchema,
			{
				id: (json) => json.user_id,
				nested: { name: (json) => json.full_name }
			}
		)
		expect(miniOut).toEqual({ id: '7', nested: { name: 'Ada' } })
	})

	test('config returns the schema input, before coercion, transforms and defaults', () => {
		const schema = z.object({
			count: z.coerce.number(),
			length: z.string().transform((s) => s.length),
			role: z.enum(['admin', 'member']).default('member'),
			createdAt: z.coerce.date()
		})
		const raw = { n: '3', label: 'abcd', created: '2026-01-01' }

		const out = jsonToZodSchemaMapper(raw, schema, {
			count: (json) => json.n,
			length: (json) => json.label,
			role: () => undefined,
			createdAt: (json) => json.created
		})

		expectTypeOf(out).toEqualTypeOf<z.output<typeof schema>>()
		expect(out).toEqual({
			count: 3,
			length: 4,
			role: 'member',
			createdAt: new Date('2026-01-01')
		})

		const _typeCheck = () => {
			jsonToZodSchemaMapper(raw, schema, {
				// @ts-expect-error the transform takes a string, not its number output
				length: () => 4,
				// @ts-expect-error not a role
				role: () => 'owner'
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('runs transforms once', () => {
		const schema = z.object({
			nested: z.object({ n: z.string().transform((s) => s.length) })
		})
		expect(jsonToZodSchemaMapper({ nested: { n: 'abc' } }, schema, {})).toEqual(
			{ nested: { n: 3 } }
		)
	})
})

describe('zodToTypeString', () => {
	test('serializes simple object schema', () => {
		const schema = z.object({
			id: z.number(),
			title: z.string().optional()
		})
		const text = zodToTypeString(schema)
		expect(text).toContain('id')
		expect(text).toContain('number')
		expect(text).toContain('title')
	})

	test('zodToExample produces a plain object for objects', () => {
		const schema = z.object({ ok: z.boolean() })
		expect(zodToExample(schema)).toEqual({ ok: false })
	})

	test('renders enums and literals as unions', () => {
		expect(zodToTypeString(z.enum(['a', 'b']))).toBe('"a" | "b"')
		expect(zodToExample(z.enum(['a', 'b']))).toBe('a')
		expect(zodToTypeString(z.literal(['x', 1]))).toBe('"x" | 1')
		expect(zodToExample(z.literal('x'))).toBe('x')

		enum Priority {
			Low = 0,
			High = 1
		}
		expect(zodToTypeString(z.enum(Priority))).toBe('0 | 1')
		expect(zodToExample(z.enum(Priority))).toBe(0)
	})

	test('parenthesizes only top-level compound types in arrays and intersections', () => {
		expect(
			zodToTypeString(z.array(z.object({ role: z.enum(['a', 'b']) })))
		).toBe('{\n  role: "a" | "b"\n}[]')
		expect(zodToTypeString(z.array(z.literal('R&D')))).toBe('"R&D"[]')
		expect(zodToTypeString(z.array(z.literal('a|b')))).toBe('"a|b"[]')
		expect(zodToTypeString(z.array(z.enum(['only'])))).toBe('"only"[]')
		expect(zodToTypeString(z.array(z.enum(['a', 'b'])))).toBe('("a" | "b")[]')
		expect(zodToTypeString(z.array(z.literal(['a', 'b'])))).toBe(
			'("a" | "b")[]'
		)
		expect(
			zodToTypeString(z.array(z.union([z.string(), z.number()]).default('x')))
		).toBe('(string | number)[]')
	})

	test('handles Zod v4 file, nan, success, template_literal and quoted keys', () => {
		expect(zodToTypeString(z.file())).toBe('File')
		expect(zodToExample(z.file())).toBeNull()
		expect(zodToTypeString(z.nan())).toBe('number')
		expect(zodToExample(z.nan())).toBeNull()
		expect(zodToTypeString(z.success(z.string()))).toBe('boolean')
		expect(zodToExample(z.success(z.string()))).toBe(false)

		const tpl = z.templateLiteral(['user_', z.number()])
		expect(zodToTypeString(tpl)).toBe(`\`user_\${number}\``)
		expect(zodToExample(tpl)).toBe('user_0')

		const tplEnum = z.templateLiteral([
			'v',
			z.enum(['1', '2']),
			'.',
			z.number()
		])
		expect(zodToTypeString(tplEnum)).toBe(`\`v\${"1" | "2"}.\${number}\``)
		expect(zodToExample(tplEnum)).toBe('v1.0')

		const obj = z.object({
			normal: z.string(),
			'content-type': z.string(),
			'with space': z.number().optional()
		})
		expect(zodToTypeString(obj)).toBe(
			'{\n  normal: string\n  "content-type": string\n  "with space"?: number\n}'
		)
	})

	test('zodToExample produces JSON-safe literals for bigint and undefined', () => {
		expect(zodToExample(z.literal(42n))).toBe(42)
		expect(zodToExample(z.literal(undefined))).toBeNull()
		expect(() => JSON.stringify(zodToExample(z.literal(42n)))).not.toThrow()
	})

	test('renders tuples, intersections and nullables', () => {
		const tuple = z.tuple([z.string(), z.number()], z.boolean())
		expect(zodToTypeString(tuple)).toBe('[string, number, ...boolean[]]')
		expect(zodToExample(tuple)).toEqual(['', 0])

		const both = z.intersection(
			z.object({ a: z.string() }),
			z.object({ b: z.number() })
		)
		expect(zodToTypeString(both)).toBe('{\n  a: string\n} & {\n  b: number\n}')
		expect(zodToExample(both)).toEqual({ a: '', b: 0 })

		expect(zodToTypeString(z.string().nullable())).toBe('string | null')
		expect(zodToExample(z.string().nullable())).toBe('')
		expect(zodToTypeString(z.array(z.string().nullable()))).toBe(
			'(string | null)[]'
		)
	})

	test('renders records, pipes and dates', () => {
		expect(zodToTypeString(z.record(z.enum(['a']), z.bigint()))).toBe(
			'Record<"a", bigint>'
		)
		expect(zodToTypeString(z.string().pipe(z.coerce.number()))).toBe('number')
		expect(zodToTypeString(z.string().transform((s) => s.length))).toBe(
			'string'
		)
		expect(zodToExample(z.date())).toBe('1970-01-01T00:00:00.000Z')
	})

	test('terminates on recursive lazy schemas', () => {
		type Node = { name: string; children: Node[] }
		const Node: z.ZodType<Node> = z.lazy(() =>
			z.object({ name: z.string(), children: z.array(Node) })
		)

		expect(zodToTypeString(Node)).toBe(
			'{\n  name: string\n  children: unknown[]\n}'
		)
		expect(zodToExample(Node)).toEqual({ name: '', children: [null] })

		const selfRef: z.ZodType = z.lazy(() => selfRef)
		expect(zodToTypeString(selfRef)).toBe('unknown')
		expect(zodToExample(selfRef)).toBeNull()
	})
})

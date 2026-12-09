import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	type CatalogError,
	type CatalogErrorOf,
	defineErrorCatalog,
	safeZodIssues
} from './errors'

describe('defineErrorCatalog', () => {
	test('derives schema, frozen detailSchemas/codes, and correlated make', () => {
		const catalog = defineErrorCatalog({
			not_found: z.strictObject({ id: z.string() }),
			limit_exceeded: z.strictObject({ max: z.number().int() })
		})

		expect(Object.isFrozen(catalog.detailSchemas)).toBe(true)
		expect(Object.isFrozen(catalog.codes)).toBe(true)
		expect(catalog.codes).toEqual(['not_found', 'limit_exceeded'])
		expect('isCode' in catalog).toBe(false)

		const created = catalog.make('not_found', { id: 'ord_1' })
		expect(created).toEqual({ code: 'not_found', details: { id: 'ord_1' } })

		const parsed = catalog.schema.parse(created)
		expect(parsed).toEqual({ code: 'not_found', details: { id: 'ord_1' } })

		expect(
			catalog.schema.safeParse({ code: 'not_found', details: { max: 5 } })
				.success
		).toBe(false)
		expect(catalog.schema.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(catalog.schema.toJSONSchema({ io: 'output' })).toBeDefined()

		expect(() =>
			catalog.make('unknown_code' as unknown as 'not_found', { id: '1' })
		).toThrow('Unknown error catalog code: "unknown_code"')

		type Err = CatalogError<typeof catalog.detailSchemas>
		type NotFound = CatalogErrorOf<typeof catalog.detailSchemas, 'not_found'>
		const narrowed: Err = created
		if (narrowed.code === 'not_found') {
			const exact: NotFound = narrowed
			const id: string = exact.details.id
			expect(id).toBe('ord_1')
		}

		const _typeCheck = () => {
			// @ts-expect-error mismatched details for 'not_found'
			catalog.make('not_found', { max: 5 })
			// @ts-expect-error unknown catalog code
			catalog.make('nope', { id: '1' })
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

describe('safeZodIssues', () => {
	test('extracts paths and codes without reading input or message and stringifies symbols', () => {
		const schema = z.object({
			user: z.object({ email: z.string().email() }),
			items: z.array(z.number())
		})

		const parsed = schema.safeParse({
			user: { email: 'not-an-email' },
			items: ['oops']
		})
		expect(parsed.success).toBe(false)
		if (!parsed.success) {
			const issues = safeZodIssues(parsed.error)
			expect(issues).toEqual([
				{
					path: ['user', 'email'],
					pathString: 'user.email',
					code: 'invalid_format'
				},
				{
					path: ['items', 0],
					pathString: 'items.0',
					code: 'invalid_type'
				}
			])
		}

		// Symbol path segments stringify without throwing, and input/message are never read.
		const secretKey = Symbol('secret')
		const guardedIssue = {
			path: [secretKey, 'nested', 2] as PropertyKey[],
			code: 'custom' as const,
			get input(): never {
				throw new Error('safeZodIssues must not read issue.input')
			},
			get message(): never {
				throw new Error('safeZodIssues must not read issue.message')
			}
		}
		const syntheticError = {
			issues: [guardedIssue]
		} as unknown as z.ZodError

		expect(safeZodIssues(syntheticError)).toEqual([
			{
				path: [secretKey, 'nested', 2],
				pathString: 'Symbol(secret).nested.2',
				code: 'custom'
			}
		])
	})
})

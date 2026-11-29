import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { createApiClient, defineEndpoint, ResponseValidationError } from '.'
import {
	createApiProbe,
	inferZodSchema,
	inferZodSchemaFromSamples,
	inspectMiddleware,
	type InspectRecord
} from './dev'
import { createMockFetch, jsonResponse } from './testing'

describe('inferZodSchema', () => {
	test('infers primitives, objects, arrays and special keys', () => {
		const code = inferZodSchema({
			id: 1,
			name: 'Ada',
			active: true,
			'first-name': 'Ada',
			emptyList: [],
			onlyNull: null
		})

		expect(code).toBe(
			[
				'z.object({',
				'\tid: z.number(),',
				'\tname: z.string(),',
				'\tactive: z.boolean(),',
				"\t'first-name': z.string(),",
				'\temptyList: z.array(z.unknown()),',
				'\tonlyNull: z.unknown().nullable()',
				'})'
			].join('\n')
		)
	})

	test('merges array items to detect optional, nullable, nullish and union fields', () => {
		const code = inferZodSchema([
			{ id: 1, phone: null, note: null, tags: ['vip'] },
			{ id: '2', phone: '+45123456', tags: [], extra: true },
			{ id: 3, phone: '+45999999', note: 'hello', tags: ['a'] }
		])

		expect(code).toBe(
			[
				'z.array(',
				'\tz.object({',
				'\t\tid: z.union([z.string(), z.number()]),',
				'\t\tphone: z.string().nullable(),',
				'\t\tnote: z.string().nullish(),',
				'\t\ttags: z.array(z.string()),',
				'\t\textra: z.boolean().optional()',
				'\t})',
				')'
			].join('\n')
		)
	})

	test('supports preferNullish: false and custom indent', () => {
		const code = inferZodSchemaFromSamples(
			[{ note: null }, {}, { note: 'hi' }],
			{ preferNullish: false, indent: '  ' }
		)
		expect(code).toBe(
			'z.object({\n  note: z.string().nullable().optional()\n})'
		)
	})

	test('merges multiple independent samples and handles empty/cyclic inputs', () => {
		expect(inferZodSchemaFromSamples([])).toBe('z.unknown()')

		const cyclic: Record<string, unknown> = { id: 1 }
		cyclic.self = cyclic
		expect(inferZodSchema(cyclic)).toContain('self: z.unknown()')

		const merged = inferZodSchemaFromSamples([
			{ id: 1, meta: { region: 'eu' } },
			{ id: 2, meta: { region: 'us', tier: 'pro' } }
		])
		expect(merged).toBe(
			[
				'z.object({',
				'\tid: z.number(),',
				'\tmeta: z.object({',
				'\t\tregion: z.string(),',
				'\t\ttier: z.string().optional()',
				'\t})',
				'})'
			].join('\n')
		)
	})

	test('handles binary response types and control characters in keys', () => {
		expect(inferZodSchema(new Blob(['hi']))).toBe('z.instanceof(Blob)')
		expect(inferZodSchema(new ArrayBuffer(4))).toBe('z.instanceof(ArrayBuffer)')
		expect(inferZodSchema({ 'a\nb': 1 })).toBe(
			'z.object({\n\t"a\\nb": z.number()\n})'
		)
	})

	test('comments: true hints at enums, formats and null-only fields without printing secrets', () => {
		const code = inferZodSchema(
			[
				{
					status: 'open',
					total: '149.50',
					created: '2026-11-28T14:22:00Z',
					email: 'ada@example.com',
					token: 'tok_a',
					note: null,
					tags: ['vip']
				},
				{
					status: 'closed',
					total: '12.00',
					created: '2026-11-27T10:00:00Z',
					email: 'bob@example.com',
					token: 'tok_b',
					note: null,
					tags: ['vip', 'b2b']
				},
				{
					status: 'open',
					total: '1.00',
					created: '2026-11-26T10:00:00Z',
					email: 'eve@example.com',
					token: 'tok_c',
					note: null,
					tags: []
				}
			],
			{ comments: true }
		)
		expect(code).toContain('status: z.string(), // values: "open", "closed"')
		expect(code).toContain(
			'total: z.string(), // numeric string, e.g. "149.50"'
		)
		expect(code).toContain(
			'created: z.string(), // ISO datetime, e.g. "2026-11-28T14:22:00Z"'
		)
		expect(code).toContain('email: z.string(), // email\n')
		expect(code).toContain('token: z.string(),\n')
		expect(code).toContain(
			'note: z.unknown().nullable(), // only null observed'
		)
		expect(code).toContain('tags: z.array(z.string()) // values: "vip", "b2b"')
		expect(code).not.toContain('tok_')
		expect(code).not.toContain('ada@')
		expect(inferZodSchema({ status: 'open' })).not.toContain('//')
	})

	test('objects keyed by ids or dates become z.record', () => {
		expect(
			inferZodSchema({
				'2026-01-01': { count: 5 },
				'2026-01-02': { count: 7, peak: 2 }
			})
		).toBe(
			[
				'z.record(z.string(), z.object({',
				'\tcount: z.number(),',
				'\tpeak: z.number().optional()',
				'}))'
			].join('\n')
		)
		expect(inferZodSchema({ byId: { '101': 'a', '102': 'b' } })).toBe(
			'z.object({\n\tbyId: z.record(z.string(), z.string())\n})'
		)
		// Ordinary snake_case field names stay a fixed shape.
		expect(
			inferZodSchema({ shipping_address: 'x', billing_address: 'y' })
		).toStartWith('z.object({')
	})
})

describe('inspectMiddleware', () => {
	test('records calls, flags unmodeled keys stripped by resSchema, and suggests schemas', async () => {
		const logs: { message: string; record: InspectRecord }[] = []
		const inspector = inspectMiddleware({
			curl: true,
			log: (message, record) => logs.push({ message, record })
		})

		const fetch = createMockFetch([
			jsonResponse({
				id: 1,
				name: 'Ada',
				extraTop: 'secret',
				items: [
					{ sku: 'A', warehouse: 'CPH' },
					{ sku: 'B', warehouse: 'AAR', note: null }
				]
			}),
			jsonResponse({
				id: 2,
				name: 'Bo',
				items: [{ sku: 'C', warehouse: 'CPH', note: 'rush' }]
			})
		])

		const api = createApiClient({
			name: 'erp',
			baseUrl: 'https://api.erp.test',
			defaultHeaders: { Authorization: 'Bearer super-secret' },
			use: [inspector],
			fetch,
			endpoints: {
				ordersGet: defineEndpoint({
					method: 'GET',
					path: '/orders/:id',
					resSchema: z.object({
						id: z.number(),
						name: z.string(),
						items: z.array(z.object({ sku: z.string() }))
					})
				})
			}
		})

		await api.ordersGet({
			reqParams: { id: '1' },
			reqQuery: { api_key: 'top-secret', page: 1 }
		})
		await api.ordersGet({ reqParams: { id: '2' } })

		expect(inspector.records).toHaveLength(2)
		expect(inspector.records[0]!.unmodeledKeys).toEqual([
			'extraTop',
			'items[].note',
			'items[].warehouse'
		])
		expect(logs[0]!.message).toContain('[inspect] erp.ordersGet 200 GET')
		expect(logs[0]!.message).toContain(
			'unmodeled keys: extraTop, items[].note, items[].warehouse'
		)
		// Curl command and URL must never leak secrets.
		expect(logs[0]!.message).not.toContain('super-secret')
		expect(logs[0]!.message).not.toContain('top-secret')
		expect(inspector.records[0]!.curl).toContain(
			"-H 'Authorization: [REDACTED]'"
		)
		expect(inspector.records[0]!.curl).toContain('api_key=[REDACTED]')

		// suggestSchema merges both raw responses (including keys stripped by resSchema).
		const suggested = inspector.suggestSchema('ordersGet')
		expect(suggested).toContain('extraTop: z.string().optional()')
		expect(suggested).toContain('warehouse: z.string()')
		expect(suggested).toContain('note: z.string().nullish()')
		expect(inspector.suggestAllSchemas()).toEqual({ ordersGet: suggested })
	})

	test('captures rawResponse on ResponseValidationError so suggestSchema works on failing endpoints', async () => {
		const logs: string[] = []
		const inspector = inspectMiddleware({
			log: (message) => logs.push(message)
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			use: [inspector],
			fetch: createMockFetch(() =>
				jsonResponse({ userId: 42, roles: ['admin'] })
			),
			endpoints: {
				me: defineEndpoint({
					method: 'GET',
					path: '/me',
					resSchema: z.object({ id: z.string() })
				})
			}
		})

		await expect(api.me()).rejects.toBeInstanceOf(ResponseValidationError)
		expect(logs[0]).toContain('FAILED (output_validation / HTTP 200)')
		expect(inspector.samples('me')).toEqual([{ userId: 42, roles: ['admin'] }])
		expect(inspector.suggestSchema('me')).toBe(
			[
				'z.object({',
				'\tuserId: z.number(),',
				'\troles: z.array(z.string())',
				'})'
			].join('\n')
		)

		inspector.clear()
		expect(inspector.records).toHaveLength(0)
		expect(inspector.samples('me')).toEqual([])
	})

	test('does not report unmodeled keys for z.unknown() exploration endpoints', async () => {
		const inspector = inspectMiddleware({ log: false })
		const api = createApiClient({
			baseUrl: 'https://api.test',
			use: [inspector],
			fetch: createMockFetch(() => jsonResponse({ a: 1, b: 'two' })),
			endpoints: {
				probe: defineEndpoint({
					method: 'GET',
					path: '/probe',
					resSchema: z.unknown()
				})
			}
		})

		await api.probe()
		expect(inspector.records[0]!.unmodeledKeys).toEqual([])
		expect(inspector.suggestSchema('probe')).toBe(
			'z.object({\n\ta: z.number(),\n\tb: z.string()\n})'
		)
	})

	test('redacts request body in curl output for JSON and urlencoded bodies', async () => {
		const inspector = inspectMiddleware({ log: false, curl: true })
		const api = createApiClient({
			baseUrl: 'https://api.test',
			use: [inspector],
			fetch: createMockFetch(() => jsonResponse({ ok: true })),
			endpoints: {
				login: defineEndpoint({
					method: 'POST',
					path: '/login',
					reqBodyFormat: 'urlencoded',
					reqBodySchema: z.object({
						grant_type: z.string(),
						client_secret: z.string()
					}),
					resSchema: z.object({ ok: z.boolean() })
				})
			}
		})

		await api.login({
			reqBody: { grant_type: 'client_credentials', client_secret: 'shhh' }
		})

		expect(inspector.records[0]!.curl).toContain('-X POST')
		expect(inspector.records[0]!.curl).toContain(
			'grant_type=client_credentials'
		)
		expect(inspector.records[0]!.curl).not.toContain('shhh')
		expect(inspector.records[0]!.curl).toContain('client_secret=%5BREDACTED%5D')
	})

	test('curl reflects headers and body added by onRequest, and logs include failure previews', async () => {
		const logs: string[] = []
		const inspector = inspectMiddleware({
			curl: true,
			log: (message) => logs.push(message)
		})
		const api = createApiClient({
			name: 'vendor',
			baseUrl: 'https://api.test',
			retries: 0,
			use: [inspector],
			onRequest: ({ headers }) => ({
				headers: {
					...headers,
					'X-Tenant': 't-42',
					Authorization: 'Bearer sec'
				},
				body: { replaced: true }
			}),
			fetch: createMockFetch(() =>
				jsonResponse({ error: 'customer_id is required' }, { status: 422 })
			),
			endpoints: {
				create: defineEndpoint({
					method: 'POST',
					path: '/orders',
					reqBodySchema: z.object({ ok: z.boolean() }),
					resSchema: z.object({ id: z.number() })
				})
			}
		})

		await api.create({ reqBody: { ok: true } }).catch(() => {})
		expect(inspector.records[0]!.curl).toContain("-H 'X-Tenant: t-42'")
		expect(inspector.records[0]!.curl).toContain(
			"-H 'Authorization: [REDACTED]'"
		)
		expect(inspector.records[0]!.curl).toContain('{"replaced":true}')
		expect(logs[0]).toContain('customer_id is required')
	})

	test('suggestEndpoint generates a paste-ready defineEndpoint stub from observed calls', async () => {
		const inspector = inspectMiddleware({ log: false })
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			use: [inspector],
			fetch: createMockFetch([
				jsonResponse({ items: [{ id: 1, note: null }] }),
				jsonResponse({ items: [{ id: 2, note: 'rush', tag: 'vip' }] }),
				new Response('{"ok":true}', {
					status: 200,
					headers: { 'content-type': 'text/plain' }
				}),
				new Response(null, { status: 204 })
			]),
			endpoints: {
				ordersSearch: defineEndpoint({
					method: 'POST',
					path: '/orgs/:orgId/orders',
					resSchema: z.unknown()
				}),
				sloppyJson: defineEndpoint({
					method: 'GET',
					path: '/sloppy',
					resSchema: z.object({ ok: z.boolean() })
				}),
				removeOrder: defineEndpoint({
					method: 'DELETE',
					path: '/orders/:id',
					resSchema: z.undefined()
				})
			}
		})

		await api.ordersSearch({
			reqParams: { orgId: 'o1' },
			reqQuery: { page: 1 },
			reqBody: { status: 'open' }
		})
		await api.ordersSearch({
			reqParams: { orgId: 'o1' },
			reqQuery: { page: 2, limit: 50 },
			reqBody: { status: 'open', dryRun: true }
		})
		await api.sloppyJson().catch(() => {})
		await api.removeOrder({ reqParams: { id: '9' } })

		const searchStub = inspector.suggestEndpoint('ordersSearch')
		expect(searchStub).toContain('export const ordersSearch = defineEndpoint({')
		expect(searchStub).toContain("method: 'POST',")
		expect(searchStub).toContain("path: '/orgs/:orgId/orders',")
		expect(searchStub).toContain('reqQuerySchema: z.object({')
		expect(searchStub).toContain('page: z.number(),')
		expect(searchStub).toContain('limit: z.number().optional()')
		expect(searchStub).toContain('reqBodySchema: z.object({')
		expect(searchStub).toContain('dryRun: z.boolean().optional()')
		expect(searchStub).toContain('note: z.string().nullable()')
		expect(searchStub).toContain('tag: z.string().optional()')

		const sloppyStub = inspector.suggestEndpoint('sloppyJson')
		expect(sloppyStub).toContain("responseFormat: 'json',")
		expect(sloppyStub).toContain('ok: z.boolean()')

		const deleteStub = inspector.suggestEndpoint('removeOrder')
		expect(deleteStub).toContain('resSchema: z.undefined()')
	})
})

describe('createApiProbe', () => {
	const ordersPage = {
		data: [
			{ id: 'ord_1', status: 'open', token: 'tok_secret', note: null },
			{ id: 'ord_2', status: 'open', token: 'tok_secret' },
			{ id: 'ord_3', status: 'closed', token: 'tok_secret', note: 'rush' }
		],
		meta: { next_cursor: 'abc', has_more: true }
	}

	const vendorFetch = () =>
		createMockFetch((request) => {
			const url = new URL(request.url)
			if (url.pathname === '/v1/orders') {
				return jsonResponse(ordersPage, {
					headers: {
						link: '<https://api.vendor.example/v1/orders?cursor=abc>; rel="next"',
						'x-ratelimit-remaining': '98',
						'set-cookie': 'session=abc'
					}
				})
			}
			if (url.pathname === '/v1/orders/ord_1') {
				return jsonResponse({ id: 'ord_1', status: 'open' })
			}
			return jsonResponse({ error: 'not found' }, { status: 404 })
		})

	test('calls routes by path template, returns results instead of throwing, and names endpoints', async () => {
		const fetch = vendorFetch()
		const probe = createApiProbe({
			baseUrl: 'https://api.vendor.example',
			headers: { Authorization: 'Bearer live-token' },
			fetch,
			log: false
		})

		const list = await probe.get('/v1/orders?limit=2', {
			query: { status: 'open' }
		})
		expect(list).toMatchObject({
			ok: true,
			endpoint: 'ordersList',
			status: 200
		})
		expect(fetch.calls[0]?.url).toBe(
			'https://api.vendor.example/v1/orders?limit=2&status=open'
		)
		expect(fetch.calls[0]?.headers.get('authorization')).toBe(
			'Bearer live-token'
		)

		const one = await probe.get('/v1/orders/:id', { params: { id: 'ord_1' } })
		expect(one).toMatchObject({
			ok: true,
			endpoint: 'ordersGet',
			data: { id: 'ord_1', status: 'open' }
		})

		const missing = await probe.get('/v1/customers/:id', {
			params: { id: 'nope' }
		})
		expect(missing).toMatchObject({
			ok: false,
			endpoint: 'customersGet',
			status: 404
		})
		expect(fetch.calls).toHaveLength(3)
	})

	test('is read-only unless allowMutations is set', async () => {
		const fetch = createMockFetch(() => jsonResponse({ id: 1 }))
		const probe = createApiProbe({
			baseUrl: 'https://api.vendor.example',
			fetch,
			log: false
		})
		expect(
			probe.request('POST', '/orders', { body: { a: 1 } })
		).rejects.toThrow(/refused POST \/orders.*allowMutations: true/)
		expect(probe.request('DELETE', '/orders/1')).rejects.toThrow(
			'refused DELETE'
		)
		expect(probe.get('/orders', { body: { a: 1 } })).rejects.toThrow(
			'GET /orders cannot send a body'
		)
		expect(fetch.calls).toHaveLength(0)

		const writer = createApiProbe({
			baseUrl: 'https://api.vendor.example',
			fetch,
			log: false,
			allowMutations: true
		})
		const created = await writer.request('POST', '/orders', {
			body: { a: 1 }
		})
		expect(created).toMatchObject({ ok: true, endpoint: 'ordersCreate' })
		expect(await fetch.calls[0]?.json()).toEqual({ a: 1 })
	})

	test('report summarizes headers, envelope, pagination and failures with a hinted stub', async () => {
		const probe = createApiProbe({
			baseUrl: 'https://api.vendor.example',
			headers: { Authorization: 'Bearer live-token' },
			fetch: vendorFetch(),
			log: false
		})
		await probe.get('/v1/orders')
		await probe.get('/v1/customers/:id', { params: { id: 'nope' } })

		const report = probe.report()
		expect(report).toContain('### ordersList · GET /v1/orders')
		expect(report).toContain(
			'1 call · 200 · application/json · 1 sample merged'
		)
		expect(report).toContain('x-ratelimit-remaining: 98')
		expect(report).toContain('link: <https://api.vendor.example/v1/orders')
		expect(report).toContain(
			'envelope: data (array) + meta → client unwrapResponse'
		)
		expect(report).toContain(
			'pagination: meta.next_cursor, meta.has_more, Link rel="next" header → paginate(...)'
		)
		expect(report).toContain('status: z.string(), // values: "open", "closed"')
		expect(report).toContain('note: z.string().nullish()')
		expect(report).toContain('### customersGet · GET /v1/customers/:id')
		expect(report).toContain(
			'failed: 404 GET https://api.vendor.example/v1/customers/nope · {"error":"not found"}'
		)
		expect(report).not.toContain('live-token')
		expect(report).not.toContain('tok_secret')
		expect(report).not.toContain('session=abc')
		expect(probe.report('customersGet')).not.toContain('ordersList')
	})

	test('suggestFixture redacts secrets and keeps the first and most different array item', async () => {
		const probe = createApiProbe({
			baseUrl: 'https://api.vendor.example',
			fetch: vendorFetch(),
			log: false
		})
		await probe.get('/v1/orders')
		expect(probe.inspector.suggestFixture('ordersList')).toEqual({
			data: [
				{ id: 'ord_1', status: 'open', token: '[REDACTED]', note: null },
				{ id: 'ord_2', status: 'open', token: '[REDACTED]' }
			],
			meta: { next_cursor: 'abc', has_more: true }
		})
		expect(probe.inspector.suggestFixture('missing')).toBeUndefined()
	})
})

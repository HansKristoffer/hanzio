import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	type AnyApiClient,
	type ApiClientError,
	type ApiEndpoint,
	type ApiError,
	classifyApiWrite,
	createApiClient,
	defineEndpoint,
	type EndpointRequest,
	type EndpointResponse,
	type InferRequest,
	type InferResponse,
	isHttpResponseError,
	type PathParamNames,
	RequestValidationError
} from '.'
import { createMockFetch, jsonResponse } from './testing'

// Typed meta via module augmentation. Optional so other tests stay unaffected.
declare module '.' {
	interface ApiRequestMeta {
		traceId?: string
	}
}

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false
const assertType = <T extends true>(_value?: T) => {}

const list = defineEndpoint({
	method: 'GET',
	path: '/items',
	reqQuerySchema: z.object({
		page: z.number().default(1),
		q: z.string().optional()
	}),
	resSchema: z.object({ total: z.string().transform(Number) }),
	resFormatter: (data) => ({ total: String((data as { count: number }).count) })
})

const byId = defineEndpoint({
	method: 'GET',
	path: '/items/:itemId/parts/:partId.json',
	resSchema: z.object({ id: z.string() })
})

const create = defineEndpoint({
	method: 'POST',
	path: '/items',
	reqBodySchema: z.object({ price: z.string().transform(Number) }),
	resSchema: z.object({ id: z.string() })
})

const legacy = {
	method: 'GET',
	path: '/legacy/:id',
	resSchema: z.object({ id: z.string() })
} satisfies ApiEndpoint

function client() {
	const fetch = createMockFetch((request) => {
		if (/\/(items|legacy)\//.test(request.url)) {
			return jsonResponse({ id: 'i1' })
		}
		if (request.method === 'POST') return jsonResponse({ id: 'new' })
		return jsonResponse({ count: 7 })
	})
	const api = createApiClient({
		baseApiUrls: { default: 'https://api.test' },
		endpoints: { list, byId, create, legacy },
		fetch,
		actions: ({ defineAction }) => ({
			rename: defineAction({
				input: z.object({ name: z.string().trim().min(1) }),
				handler: ({ input }) => input.name.toUpperCase()
			})
		})
	})
	return { api, fetch }
}

describe('request typing', () => {
	test('callers pass schema inputs: defaults optional, pre-transform types', async () => {
		const { api, fetch } = client()
		await api.list({ reqQuery: {} })
		await api.create({ reqBody: { price: '9.99' } })
		// @ts-expect-error the body schema takes the pre-transform string
		api.create({ reqBody: { price: 9.99 } }).catch(() => {})

		expect(fetch.calls[0]!.url).toBe('https://api.test/items?page=1')
		expect(await fetch.calls[1]!.json()).toEqual({ price: 9.99 })
	})

	test('path params are required and typed from a literal path', async () => {
		const { api, fetch } = client()
		await api.byId({ reqParams: { itemId: 'a', partId: 2 } })
		// @ts-expect-error missing path params
		api.byId().catch(() => {})
		// @ts-expect-error wrong param name
		api.byId({ reqParams: { id: 'a', partId: 2 } }).catch(() => {})
		// `satisfies` widens the path, so params fall back to optional records
		await api.legacy({ reqParams: { id: '1' } })

		expect(fetch.calls[0]!.url).toBe('https://api.test/items/a/parts/2.json')
		assertType<
			Equal<
				PathParamNames<'/a/:b/:c_1.json?x=:y&port=:8080'>,
				'b' | 'c_1' | 'y'
			>
		>()
		assertType<Equal<PathParamNames<string>, never>>()
	})

	test('resFormatter must return the response schema input', () => {
		defineEndpoint({
			method: 'GET',
			path: '/x',
			resSchema: z.object({ id: z.string() }),
			// @ts-expect-error resFormatter must return { id: string }
			resFormatter: () => 42
		})
	})

	test('checkResponse receives the parsed response schema output', () => {
		defineEndpoint({
			method: 'GET',
			path: '/x',
			resSchema: z.object({ total: z.string().transform(Number) }),
			checkResponse: (_data) => {
				assertType<Equal<typeof _data, { total: number }>>()
			}
		})
	})
})

describe('type helpers', () => {
	test('infer responses and requests from endpoints and clients', async () => {
		const { api } = client()
		type Api = typeof api
		assertType<Equal<EndpointResponse<typeof list>, { total: number }>>()
		assertType<Equal<InferResponse<Api, 'list'>, { total: number }>>()
		assertType<Equal<InferResponse<Api, 'rename'>, string>>()
		assertType<
			Equal<EndpointRequest<typeof create>['reqBody'], { price: string }>
		>()
		assertType<
			Equal<
				InferRequest<Api, 'byId'>['reqParams'],
				Record<'itemId' | 'partId', string | number>
			>
		>()
		const { data } = await api.list({ reqQuery: {} })
		expect(data.total).toBe(7)
	})

	test('any client is assignable to AnyApiClient', () => {
		const { api } = client()
		const general: AnyApiClient = api
		expect(typeof general.request).toBe('function')
	})
})

describe('api.safe', () => {
	test('resolves to Result for endpoints and actions', async () => {
		const fetch = createMockFetch(() =>
			jsonResponse({ nope: true }, { status: 404 })
		)
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.test' },
			endpoints: { byId },
			retries: 0,
			fetch
		})

		const result = await api.safe.byId({
			reqParams: { itemId: 'x', partId: 1 }
		})
		expect(result.ok).toBe(false)
		if (!result.ok) {
			const error: ApiError = result.error
			expect(error.category).toBe('client_error')
		}

		const { api: withActions } = client()
		const renamed = await withActions.safe.rename({ name: ' ada ' })
		expect(renamed).toEqual({ ok: true, data: 'ADA', error: null })
	})

	test('non-ApiErrors still throw', async () => {
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.test' },
			endpoints: { byId },
			defaultHeaders: () => {
				throw new TypeError('bug in header factory')
			}
		})
		await expect(
			api.safe.byId({ reqParams: { itemId: 'x', partId: 1 } })
		).rejects.toThrow('bug in header factory')
	})
})

describe('action input schemas', () => {
	test('validate at runtime; handlers get parsed output', async () => {
		const { api, fetch } = client()
		expect(await api.rename({ name: '  ada ' })).toBe('ADA')

		const error = await api.rename({ name: '   ' }).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(RequestValidationError)
		expect((error as RequestValidationError).target).toBe('input')
		expect((error as RequestValidationError).category).toBe('input_validation')
		// @ts-expect-error input is typed from the schema
		api.rename({ nope: 1 }).catch(() => {})
		expect(fetch.calls).toHaveLength(0)
	})
})

describe('client names', () => {
	test('endpoints named request, cache, safe or with are rejected', () => {
		expect(() =>
			createApiClient({
				baseApiUrls: { default: 'https://api.test' },
				endpoints: { safe: byId }
			})
		).toThrow('reserved by the client: safe')
		expect(() =>
			createApiClient({
				baseApiUrls: { default: 'https://api.test' },
				endpoints: { with: byId }
			})
		).toThrow('reserved by the client: with')
	})
})

describe('typed meta', () => {
	test('augmented ApiRequestMeta types meta on calls', async () => {
		const { api } = client()
		await api.list({ reqQuery: {}, meta: { traceId: 't1' } })
		// @ts-expect-error traceId is typed as string
		api.list({ reqQuery: {}, meta: { traceId: 1 } }).catch(() => {})
	})
})

describe('strict client typing & ergonomics', () => {
	test('actionless clients reject unknown endpoints on api, api.safe, api.request and keyof', async () => {
		const fetch = createMockFetch(() => jsonResponse({ id: '1' }))
		const api = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: { byId, list },
			fetch
		})

		assertType<
			Equal<
				keyof typeof api,
				'request' | 'cache' | 'safe' | 'with' | 'byId' | 'list'
			>
		>()

		const _typeCheck = () => {
			// @ts-expect-error unknown endpoint
			void api.doesNotExist()
			// @ts-expect-error unknown endpoint on safe
			void api.safe.doesNotExist()
			// @ts-expect-error unknown endpoint via request()
			void api.request('doesNotExist')
			// @ts-expect-error reqParams is required via request()
			void api.request('byId')
			// @ts-expect-error reqParams is required via request()
			void api.request('byId', {})
			// @ts-expect-error reserved client keys are rejected by InferResponse
			type _Bad1 = InferResponse<typeof api, 'safe'>
			// @ts-expect-error reserved client keys are rejected by InferResponse
			type _Bad1b = InferResponse<typeof api, 'with'>
			// @ts-expect-error unknown keys are rejected by InferRequest
			type _Bad2 = InferRequest<typeof api, 'doesNotExist'>
			void (null as unknown as [_Bad1, _Bad1b, _Bad2])
		}
		expect(_typeCheck).toBeInstanceOf(Function)

		// Own properties work without Proxy quirks
		expect('byId' in api).toBe(true)
		expect('byId' in api.safe).toBe(true)
		expect(Object.keys(api)).toContain('byId')
		expect(Object.keys(api.safe)).toContain('list')
	})

	test('api.safe and onError narrow on error.category', async () => {
		const fetch = createMockFetch(() =>
			jsonResponse({ nope: true }, { status: 404 })
		)
		let capturedStatus: number | undefined
		const api = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: { byId },
			retries: 0,
			fetch,
			onError: (err) => {
				if (err.category === 'client_error') {
					capturedStatus = err.status
				}
			}
		})

		const result = await api.safe.byId({
			reqParams: { itemId: 'x', partId: 1 }
		})
		expect(result.ok).toBe(false)
		expect(capturedStatus).toBe(404)

		if (!result.ok) {
			const err: ApiClientError = result.error
			if (err.category === 'client_error' || err.category === 'server_error') {
				assertType<Equal<typeof err.status, number>>()
				expect(err.status).toBe(404)
			} else if (err.category === 'output_validation') {
				assertType<Equal<typeof err.invalidJson, boolean>>()
			} else if (err.category === 'input_validation') {
				assertType<
					Equal<
						typeof err.target,
						'body' | 'query' | 'params' | 'headers' | 'input'
					>
				>()
			} else if (err.category === 'timeout') {
				assertType<Equal<typeof err.timeoutMs, number>>()
			} else if (err.category === 'network') {
				assertType<Equal<typeof err.code, string | undefined>>()
			}
		}
	})

	test('all-optional reqQuerySchema and reqHeadersSchema do not force empty objects', async () => {
		const fetch = createMockFetch(() => jsonResponse({ count: 9 }))
		const optionalHeaders = defineEndpoint({
			method: 'GET',
			path: '/items',
			reqHeadersSchema: z.object({ 'X-Locale': z.string().default('da') }),
			reqQuerySchema: z.object({
				page: z.number().default(1),
				q: z.string().optional()
			}),
			resSchema: z.object({ count: z.number() })
		})
		const optionalBody = defineEndpoint({
			method: 'POST',
			path: '/ping',
			reqBodySchema: z.object({ force: z.boolean().optional() }).optional(),
			resSchema: z.object({ count: z.number() })
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: { list, optionalHeaders, optionalBody },
			fetch
		})

		// All three can be called with zero arguments; Zod defaults still run.
		await api.list()
		await api.optionalHeaders()
		await api.optionalBody()

		expect(fetch.calls[0]!.url).toBe('https://api.test/items?page=1')
		expect(fetch.calls[1]!.url).toBe('https://api.test/items?page=1')
		expect(fetch.calls[1]!.headers.get('x-locale')).toBe('da')
	})

	test('inline endpoints preserve literal path params without defineEndpoint', async () => {
		const fetch = createMockFetch(() => jsonResponse({ id: '42' }))
		const api = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: {
				inlineUser: {
					method: 'GET',
					path: '/users/:userId',
					resSchema: z.object({ id: z.string() })
				}
			},
			fetch
		})

		await api.inlineUser({ reqParams: { userId: '42' } })
		expect(fetch.calls[0]!.url).toBe('https://api.test/users/42')

		const _typeCheck = () => {
			// @ts-expect-error literal :userId param is required even without defineEndpoint
			void api.inlineUser()
			// @ts-expect-error wrong param key
			void api.inlineUser({ reqParams: { id: '42' } })
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('defineEndpoint catches reqParamsSchema mismatches and GET/HEAD bodies', () => {
		const _typeCheck = () => {
			defineEndpoint({
				method: 'GET',
				path: '/orgs/:orgId/users/:userId',
				// @ts-expect-error reqParamsSchema is missing orgId and userId
				reqParamsSchema: z.object({ id: z.string() }),
				resSchema: z.object({ ok: z.boolean() })
			})

			// @ts-expect-error GET endpoints cannot define reqBodySchema
			defineEndpoint({
				method: 'GET',
				path: '/items',
				reqBodySchema: z.object({ a: z.string() }),
				resSchema: z.object({ ok: z.boolean() })
			})

			defineEndpoint({
				method: 'HEAD',
				path: '/items',
				// @ts-expect-error HEAD endpoints cannot define reqBodyFormat
				reqBodyFormat: 'json',
				resSchema: z.undefined()
			})

			defineEndpoint({
				method: 'GET',
				path: '/search',
				// @ts-expect-error nested objects are not valid QueryParams
				reqQuerySchema: z.object({ filter: z.object({ status: z.string() }) }),
				resSchema: z.object({ ok: z.boolean() })
			})

			defineEndpoint({
				method: 'GET',
				path: '/headers',
				// @ts-expect-error header values must be strings
				reqHeadersSchema: z.object({ 'X-Count': z.number() }),
				resSchema: z.object({ ok: z.boolean() })
			})

			// @ts-expect-error nested objects are not valid urlencoded fields
			defineEndpoint({
				method: 'POST',
				path: '/token',
				reqBodyFormat: 'urlencoded',
				reqBodySchema: z.object({ nested: z.object({ a: z.string() }) }),
				resSchema: z.object({ ok: z.boolean() })
			})

			// Transforms that serialize to query/header primitives are allowed:
			defineEndpoint({
				method: 'GET',
				path: '/search-ok',
				reqQuerySchema: z.object({
					since: z.date().transform((d) => d.toISOString()),
					tags: z.array(z.string()).optional()
				}),
				reqHeadersSchema: z.object({
					'X-Count': z.number().transform(String)
				}),
				resSchema: z.object({ ok: z.boolean() })
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('baseApiUrls keys are checked on defaultBaseApiUrl and endpoint baseApiUrl', () => {
		const valid = defineEndpoint({
			method: 'GET',
			path: '/x',
			baseApiUrl: 'auth',
			resSchema: z.object({ ok: z.boolean() })
		})
		const typo = defineEndpoint({
			method: 'GET',
			path: '/y',
			baseApiUrl: 'missing',
			resSchema: z.object({ ok: z.boolean() })
		})

		const okClient = createApiClient({
			baseApiUrls: { main: 'https://a.test', auth: 'https://b.test' },
			defaultBaseApiUrl: 'main',
			endpoints: { valid }
		})
		expect(typeof okClient.valid).toBe('function')

		const _typeCheck = () => {
			createApiClient({
				baseApiUrls: { main: 'https://a.test' },
				// @ts-expect-error 'mian' is not a key in baseApiUrls
				defaultBaseApiUrl: 'mian',
				endpoints: {}
			})

			createApiClient({
				baseApiUrls: { main: 'https://a.test' },
				endpoints: {
					// @ts-expect-error 'missing' is not a key in baseApiUrls
					typo
				}
			})

			createApiClient({
				baseUrl: 'https://a.test',
				endpoints: {
					// @ts-expect-error single baseUrl only allows 'default'
					valid
				}
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('actions factory rejects unknown endpoints on ctx.api without manual annotations', () => {
		const _typeCheck = () =>
			createApiClient({
				baseUrl: 'https://api.test',
				endpoints: { byId },
				actions: ({ defineAction }) => ({
					run: defineAction({
						handler: async ({ api }) => {
							// @ts-expect-error unknown endpoint inside action
							await api.doesNotExist()
							// @ts-expect-error missing required reqParams
							await api.byId()
						}
					})
				})
			})
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('GET/HEAD calls reject reqBody, static paths reject reqParams, and optional-input actions allow omitting input', async () => {
		const fetch = createMockFetch(() => jsonResponse({ count: 3 }))
		const api = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: { byId, list },
			fetch,
			actions: ({ defineAction }) => ({
				search: defineAction({
					input: z.object({ limit: z.number().default(20) }),
					handler: ({ input }) => input.limit
				}),
				maybe: defineAction({
					input: z.object({ q: z.string() }).optional(),
					handler: ({ input }) => input?.q ?? 'none'
				})
			})
		})

		expect(await api.search()).toBe(20)
		expect(await api.search({ limit: 5 })).toBe(5)
		expect(await api.maybe()).toBe('none')
		expect(await api.maybe({ q: 'hi' })).toBe('hi')

		const _typeCheck = () => {
			void api.byId({
				reqParams: { itemId: '1', partId: 2 },
				// @ts-expect-error GET endpoints do not accept reqBody
				reqBody: { a: 1 }
			})
			// @ts-expect-error static paths without :params do not accept reqParams
			void api.list({ reqParams: { id: '1' } })
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('typed errorSchema and errorSchemas narrow parsedBody via api.safe and isHttpResponseError', async () => {
		const DefaultError = z.object({ message: z.string() })
		const ConflictError = z.object({ existingId: z.string() })
		const ValidationError = z.object({ fields: z.array(z.string()) })

		const createUser = defineEndpoint({
			method: 'POST',
			path: '/users',
			resSchema: z.object({ id: z.string() }),
			errorSchemas: {
				409: ConflictError,
				422: ValidationError
			}
		})
		const plain = defineEndpoint({
			method: 'GET',
			path: '/plain',
			resSchema: z.object({ ok: z.boolean() }),
			errorSchema: false
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			errorSchema: DefaultError,
			endpoints: { createUser, plain },
			fetch: createMockFetch([
				jsonResponse({ existingId: 'u_9' }, { status: 409 }),
				jsonResponse({ message: 'bad gateway' }, { status: 502 })
			])
		})

		// Derived clients preserve exact error schema typing.
		const scoped = api.with({ meta: { traceId: 't1' } })
		const general: AnyApiClient = scoped
		expect(typeof general.with).toBe('function')

		const res1 = await scoped.safe.createUser()
		expect(res1.ok).toBe(false)
		if (!res1.ok) {
			if (isHttpResponseError(res1.error, 409)) {
				assertType<Equal<typeof res1.error.status, 409>>()
				assertType<
					Equal<
						typeof res1.error.parsedBody,
						{ existingId: string } | undefined
					>
				>()
				expect(res1.error.parsedBody?.existingId).toBe('u_9')
			} else {
				throw new Error('expected 409')
			}
		}

		const res2 = await scoped.safe.createUser()
		expect(res2.ok).toBe(false)
		if (!res2.ok) {
			if (isHttpResponseError(res2.error, 502)) {
				assertType<
					Equal<typeof res2.error.parsedBody, { message: string } | undefined>
				>()
				expect(res2.error.parsedBody?.message).toBe('bad gateway')
			} else {
				throw new Error('expected 502')
			}
		}

		const _typeCheck = async () => {
			const r = await api.safe.createUser()
			if (!r.ok) {
				if (isHttpResponseError(r.error, [409, 422])) {
					assertType<
						Equal<
							typeof r.error.parsedBody,
							{ existingId: string } | { fields: string[] } | undefined
						>
					>()
				}
				if (isHttpResponseError(r.error)) {
					assertType<
						Equal<
							typeof r.error.parsedBody,
							| { existingId: string }
							| { fields: string[] }
							| { message: string }
							| undefined
						>
					>()
				}
			}

			// Endpoint without client errorSchema narrows unlisted statuses to undefined
			const endpointOnly = createApiClient({
				baseUrl: 'https://api.test',
				endpoints: { createUser }
			})
			const rOnly = await endpointOnly.safe.createUser()
			if (!rOnly.ok && isHttpResponseError(rOnly.error, 404)) {
				assertType<Equal<typeof rOnly.error.parsedBody, undefined>>()
			}

			// Opt-out endpoint falls back to unknown parsedBody
			const rPlain = await api.safe.plain()
			if (!rPlain.ok && isHttpResponseError(rPlain.error, 400)) {
				assertType<Equal<typeof rPlain.error.parsedBody, unknown>>()
			}

			// Assignable to classifyApiWrite
			void classifyApiWrite({
				send: (options) => api.safe.createUser(options),
				classifyResponse: (res) => ({
					classification: 'applied',
					value: res.data
				})
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

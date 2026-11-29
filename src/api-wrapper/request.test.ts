import { afterEach, describe, expect, type mock, test } from 'bun:test'
import { z } from 'zod'
import {
	createApiClient,
	defineEndpoint,
	HttpResponseError,
	type ApiError,
	ConfigError,
	isApiError,
	RequestTimeoutError
} from '.'
import { createMockFetch, jsonResponse } from './testing'
import { createMockResponse, mockFetch, originalFetch } from './test-helpers'

describe('createApiClient: request & hooks', () => {
	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	test('makes a typed GET request and validates the response', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ id: 1, name: 'Ada' })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getUser: {
					method: 'GET',
					path: '/users/:id',
					reqParamsSchema: z.object({ id: z.number() }),
					resSchema: z.object({ id: z.number(), name: z.string() })
				}
			}
		})

		const result = await api.request('getUser', { reqParams: { id: 1 } })
		const typedData: { id: number; name: string } = result.data

		expect(typedData).toEqual({ id: 1, name: 'Ada' })
		expect(result.httpStatus).toBe(200)
		expect(globalThis.fetch).toHaveBeenCalledWith(
			'https://api.example.com/users/1',
			expect.objectContaining({ method: 'GET' })
		)
	})

	test('array query params repeat the key', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				search: {
					method: 'GET',
					path: '/search',
					reqQuerySchema: z.object({
						tag: z.array(z.string()),
						q: z.string().optional()
					}),
					reqDefaultQueryParams: { limit: 10 },
					resSchema: z.object({ ok: z.boolean() })
				},
				raw: {
					method: 'GET',
					path: '/raw',
					doNotEncodeQueryParams: true,
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await api.search({ reqQuery: { tag: ['a b', 'c'] } })
		expect(globalThis.fetch).toHaveBeenLastCalledWith(
			'https://api.example.com/search?limit=10&tag=a+b&tag=c',
			expect.anything()
		)

		await api.raw({ reqQuery: { ids: [1, 2], skip: null } })
		expect(globalThis.fetch).toHaveBeenLastCalledWith(
			'https://api.example.com/raw?ids=1&ids=2',
			expect.anything()
		)
	})

	test.each([
		'http://127.0.0.1:8080',
		'http://[::1]:8080'
	])('preserves ports and hosts when replacing endpoint parameters: %s', async (baseUrl) => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: () => baseUrl },
			endpoints: {
				getProject: {
					method: 'GET',
					path: '/projects/:id',
					reqParamsSchema: z.object({ id: z.string() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await api.request('getProject', { reqParams: { id: 'project/name' } })

		expect(globalThis.fetch).toHaveBeenCalledWith(
			`${baseUrl}/projects/project%2Fname`,
			expect.objectContaining({ method: 'GET' })
		)
	})

	test('sends JSON bodies and query params', async () => {
		let capturedUrl = ''
		let capturedBody: RequestInit['body']
		mockFetch((url, options) => {
			capturedUrl = url
			capturedBody = options?.body
			return Promise.resolve(createMockResponse({ ok: true }))
		})

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				createUser: {
					method: 'POST',
					path: '/users',
					reqBodyFormat: 'json',
					reqBodySchema: z.object({ name: z.string() }),
					reqQuerySchema: z.object({ dryRun: z.boolean() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await api.request('createUser', {
			reqBody: { name: 'Ada' },
			reqQuery: { dryRun: true }
		})

		expect(capturedUrl).toBe('https://api.example.com/users?dryRun=true')
		expect(capturedBody).toBe(JSON.stringify({ name: 'Ada' }))
	})

	test('does not manually set multipart content type for FormData', async () => {
		let capturedHeaders: RequestInit['headers']
		let capturedBody: RequestInit['body']
		mockFetch((_url, options) => {
			capturedHeaders = options?.headers
			capturedBody = options?.body
			return Promise.resolve(createMockResponse({ ok: true }))
		})

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				upload: {
					method: 'POST',
					path: '/upload',
					reqBodyFormat: 'form-data',
					reqBodySchema: z.object({ name: z.string() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await api.request('upload', { reqBody: { name: 'file.txt' } })

		expect(capturedBody).toBeInstanceOf(FormData)
		expect(capturedHeaders).not.toEqual(
			expect.objectContaining({ 'Content-Type': 'multipart/form-data' })
		)
	})

	test('onRequest can mutate headers and body; onError fires on failure', async () => {
		let capturedHeaders: RequestInit['headers']
		let capturedBody: RequestInit['body']
		mockFetch((_url, options) => {
			capturedHeaders = options?.headers
			capturedBody = options?.body
			return Promise.resolve(
				new Response('boom', {
					status: 500,
					headers: { 'content-type': 'text/plain' }
				})
			)
		})

		const errors: ApiError[] = []
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			onRequest: ({ headers }) => ({
				headers: { ...headers, Authorization: 'Bearer token' },
				body: { name: 'override' }
			}),
			onError: (err) => {
				errors.push(err)
			},
			endpoints: {
				createUser: {
					method: 'POST',
					path: '/users',
					reqBodyFormat: 'json',
					reqBodySchema: z.object({ name: z.string() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await expect(
			api.request('createUser', { reqBody: { name: 'orig' } })
		).rejects.toBeInstanceOf(HttpResponseError)
		expect(capturedBody).toBe(JSON.stringify({ name: 'override' }))
		expect((capturedHeaders as Record<string, string>).Authorization).toBe(
			'Bearer token'
		)
		expect(errors).toHaveLength(1)
		expect(isApiError(errors[0])).toBe(true)
	})

	test('proxy-based endpoint helpers call request', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ id: 7, name: 'Z' })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getUser: {
					method: 'GET',
					path: '/users/:id',
					reqParamsSchema: z.object({ id: z.number() }),
					resSchema: z.object({ id: z.number(), name: z.string() })
				}
			}
		})

		const result = await api.getUser({ reqParams: { id: 7 } })
		expect(result.data).toEqual({ id: 7, name: 'Z' })
	})

	test('throws for unknown endpoints', async () => {
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {}
		})

		await expect(
			(api.request as (key: string) => Promise<unknown>)('missing')
		).rejects.toThrow('Unknown API endpoint')
	})

	test('passes supported non-JSON bodies through to fetch unchanged', async () => {
		let capturedBody: RequestInit['body']
		mockFetch((_url, options) => {
			capturedBody = options?.body
			return Promise.resolve(createMockResponse({ ok: true }))
		})
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				upload: {
					method: 'POST',
					path: '/upload',
					reqBodySchema: z.unknown(),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})
		for (const body of [
			new URLSearchParams({ name: 'Ada' }),
			new Uint8Array([1, 2, 3]),
			new ArrayBuffer(3),
			new DataView(new ArrayBuffer(3)),
			new ReadableStream(),
			new Blob(['hello']),
			new FormData(),
			'hello'
		]) {
			await api.request('upload', { reqBody: body })
			expect(capturedBody).toBe(body)
		}
	})

	test('sends plain-object and array bodies as JSON when no Content-Type is set', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				upload: {
					method: 'POST',
					path: '/upload',
					reqBodySchema: z.object({ name: z.string() }),
					resSchema: z.object({ ok: z.boolean() })
				},
				batch: {
					method: 'POST',
					path: '/batch',
					reqBodySchema: z.array(z.number()),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await api.request('upload', { reqBody: { name: 'file.txt' } })
		await api.request('batch', { reqBody: [1, 2] })

		const calls = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock
			.calls as [string, RequestInit][]
		expect(calls[0]![1].body).toBe('{"name":"file.txt"}')
		expect(calls[0]![1].headers).toMatchObject({
			'Content-Type': 'application/json'
		})
		expect(calls[1]![1].body).toBe('[1,2]')
	})

	test('throws ConfigError for a plain-object body with a non-JSON Content-Type', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				upload: {
					method: 'POST',
					path: '/upload',
					reqBodySchema: z.object({ name: z.string() }),
					defaultHeaders: { 'Content-Type': 'text/plain' },
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		await expect(
			api.request('upload', { reqBody: { name: 'file.txt' } })
		).rejects.toBeInstanceOf(ConfigError)
		expect(globalThis.fetch).not.toHaveBeenCalled()
	})

	test('parses +json media types, uppercase Content-Type, and 204 No Content', async () => {
		const fetch = createMockFetch([
			new Response(JSON.stringify({ id: 1 }), {
				status: 200,
				headers: { 'content-type': 'application/vnd.api+json' }
			}),
			new Response(JSON.stringify({ id: 2 }), {
				status: 200,
				headers: { 'content-type': 'APPLICATION/JSON; charset=utf-8' }
			}),
			new Response(null, { status: 204 })
		])

		const api = createApiClient({
			baseUrl: 'https://api.test',
			fetch,
			endpoints: {
				get: defineEndpoint({
					method: 'GET',
					path: '/x',
					resSchema: z.object({ id: z.number() })
				}),
				del: defineEndpoint({
					method: 'DELETE',
					path: '/x/1',
					resSchema: z.undefined()
				})
			}
		})

		expect((await api.get()).data).toEqual({ id: 1 })
		expect((await api.get()).data).toEqual({ id: 2 })
		expect((await api.del()).data).toBeUndefined()
	})

	test('supports responseFormat json, text, blob and arrayBuffer', async () => {
		const fetch = createMockFetch([
			new Response('{"ok":true}', {
				status: 200,
				headers: { 'content-type': 'text/plain' }
			}),
			new Response('{"raw":1}', {
				status: 200,
				headers: { 'content-type': 'application/json' }
			}),
			new Response(new Uint8Array([1, 2, 3, 4]), {
				status: 200,
				headers: { 'content-type': 'application/pdf' }
			}),
			new Response(new Uint8Array([5, 6, 7]), {
				status: 200,
				headers: { 'content-type': 'application/octet-stream' }
			})
		])

		const api = createApiClient({
			baseUrl: 'https://api.test',
			fetch,
			endpoints: {
				forceJson: defineEndpoint({
					method: 'GET',
					path: '/j',
					responseFormat: 'json',
					resSchema: z.object({ ok: z.boolean() })
				}),
				forceText: defineEndpoint({
					method: 'GET',
					path: '/t',
					responseFormat: 'text',
					resSchema: z.string()
				}),
				pdf: defineEndpoint({
					method: 'GET',
					path: '/p',
					responseFormat: 'blob',
					resSchema: z.instanceof(Blob)
				}),
				bytes: defineEndpoint({
					method: 'GET',
					path: '/b',
					responseFormat: 'arrayBuffer',
					resSchema: z.instanceof(ArrayBuffer)
				})
			}
		})

		expect((await api.forceJson()).data).toEqual({ ok: true })
		expect((await api.forceText()).data).toBe('{"raw":1}')
		const pdf = await api.pdf()
		expect(pdf.data).toBeInstanceOf(Blob)
		expect(pdf.data.size).toBe(4)
		expect(pdf.responseSizeMb).toBeGreaterThan(0)
		const bytes = await api.bytes()
		expect(bytes.data).toBeInstanceOf(ArrayBuffer)
		expect(bytes.data.byteLength).toBe(3)
	})

	test('joins query params with & when path or url already has a query string', async () => {
		const fetch = createMockFetch(() => jsonResponse({ ok: true }))
		const api = createApiClient({
			baseUrl: 'https://api.test',
			fetch,
			endpoints: {
				list: defineEndpoint({
					method: 'GET',
					path: '/items?active=true',
					reqQuerySchema: z.object({ page: z.number() }),
					resSchema: z.object({ ok: z.boolean() })
				})
			}
		})

		await api.list({ reqQuery: { page: 2 } })
		expect(fetch.calls[0]!.url).toBe(
			'https://api.test/items?active=true&page=2'
		)

		await api.list({
			url: 'https://api.test/items?cursor=abc',
			reqQuery: { page: 3 }
		})
		expect(fetch.calls[1]!.url).toBe('https://api.test/items?cursor=abc&page=3')
	})

	test('supports urlencoded bodies and form-data with arrays or without reqBodySchema', async () => {
		const fetch = createMockFetch(() => jsonResponse({ ok: true }))
		const api = createApiClient({
			baseUrl: 'https://api.test',
			fetch,
			endpoints: {
				oauth: defineEndpoint({
					method: 'POST',
					path: '/token',
					reqBodyFormat: 'urlencoded',
					reqBodySchema: z.object({
						grant_type: z.string(),
						scope: z.array(z.string())
					}),
					resSchema: z.object({ ok: z.boolean() })
				}),
				upload: defineEndpoint({
					method: 'POST',
					path: '/upload',
					reqBodyFormat: 'form-data',
					resSchema: z.object({ ok: z.boolean() })
				})
			}
		})

		const res = await api.oauth({
			reqBody: { grant_type: 'client_credentials', scope: ['read', 'write'] }
		})
		expect(res.requestBodySizeMb).toBeGreaterThan(0)
		expect(fetch.calls[0]!.headers.get('content-type')).toContain(
			'application/x-www-form-urlencoded'
		)
		expect(await fetch.calls[0]!.text()).toBe(
			'grant_type=client_credentials&scope=read&scope=write'
		)

		await api.upload({ reqBody: { tags: ['a', 'b'], title: 'doc' } })
		const form = await fetch.calls[1]!.formData()
		expect(form.getAll('tags')).toEqual(['a', 'b'])
		expect(form.get('title')).toBe('doc')
	})

	test('supports async Zod refinements on request schemas and per-endpoint timeoutMs/retries', async () => {
		let calls = 0
		const fetch = createMockFetch(() => {
			calls++
			return jsonResponse({}, { status: 503 })
		})
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 3,
			retryDelayMs: 0,
			fetch,
			endpoints: {
				create: defineEndpoint({
					method: 'POST',
					path: '/x',
					reqBodySchema: z.object({
						name: z.string().refine(async (v) => v.length > 0)
					}),
					resSchema: z.object({ ok: z.boolean() })
				}),
				noRetry: defineEndpoint({
					method: 'GET',
					path: '/no-retry',
					retries: 0,
					resSchema: z.object({ ok: z.boolean() })
				}),
				fastTimeout: defineEndpoint({
					method: 'GET',
					path: '/slow',
					retries: 0,
					timeoutMs: 15,
					resSchema: z.object({ ok: z.boolean() })
				})
			}
		})

		await expect(api.noRetry()).rejects.toBeInstanceOf(HttpResponseError)
		expect(calls).toBe(1)

		await expect(
			api.fastTimeout({
				fetch: (_u, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => {
							const e = new Error('aborted')
							e.name = 'AbortError'
							reject(e)
						})
					})
			})
		).rejects.toBeInstanceOf(RequestTimeoutError)

		const okFetch = createMockFetch(() => jsonResponse({ ok: true }))
		expect(
			(await api.create({ reqBody: { name: 'Ada' }, fetch: okFetch })).data
		).toEqual({ ok: true })
	})

	test('validates baseApiUrls, defaultBaseApiUrl and GET reqBodySchema eagerly at creation time', () => {
		expect(() =>
			createApiClient({
				baseApiUrls: {},
				endpoints: {}
			})
		).toThrow(ConfigError)

		expect(() =>
			createApiClient({
				baseApiUrls: { main: 'https://a.test' },
				// @ts-expect-error bad defaultBaseApiUrl
				defaultBaseApiUrl: 'typo',
				endpoints: {}
			})
		).toThrow('Unknown defaultBaseApiUrl "typo"')

		expect(() =>
			createApiClient({
				baseApiUrls: { main: 'https://a.test' },
				endpoints: {
					bad: {
						method: 'GET',
						path: '/x',
						baseApiUrl: 'missing' as string,
						resSchema: z.object({})
					}
				}
			})
		).toThrow('references unknown baseApiUrl "missing"')

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				endpoints: {
					badGet: {
						method: 'GET',
						path: '/x',
						reqBodySchema: z.object({ a: z.string() }),
						resSchema: z.object({})
					}
				}
			})
		).toThrow('uses GET and cannot define reqBodySchema')
	})

	test('rejects invalid numeric retries, timeoutMs and delay options with ConfigError', async () => {
		const ok = defineEndpoint({
			method: 'GET',
			path: '/x',
			resSchema: z.object({})
		})

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				retries: -1,
				endpoints: { ok }
			})
		).toThrow('Invalid retries: -1')

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				retries: 1.5,
				endpoints: { ok }
			})
		).toThrow('Invalid retries: 1.5')

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				timeoutMs: 0,
				endpoints: { ok }
			})
		).toThrow('Invalid timeoutMs: 0')

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				maxRetryDelayMs: -10,
				endpoints: { ok }
			})
		).toThrow('Invalid maxRetryDelayMs: -10')

		expect(() =>
			createApiClient({
				baseUrl: 'https://a.test',
				endpoints: {
					bad: defineEndpoint({
						method: 'GET',
						path: '/x',
						timeoutMs: -5,
						resSchema: z.object({})
					})
				}
			})
		).toThrow('Invalid endpoints.bad.timeoutMs: -5')

		// Infinity retries remain allowed (used for deadline-bound retry loops).
		const api = createApiClient({
			baseUrl: 'https://a.test',
			retries: Number.POSITIVE_INFINITY,
			fetch: createMockFetch(() => jsonResponse({})),
			endpoints: { ok }
		})
		await expect(api.ok({ timeoutMs: 0 })).rejects.toThrow(
			'Invalid timeoutMs: 0'
		)
		await expect(api.ok({ retries: -2 })).rejects.toThrow('Invalid retries: -2')
	})
})

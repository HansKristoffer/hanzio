import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	createApiClient,
	defineEndpoint,
	describeApiError,
	type HttpResponseError,
	isHttpResponseError,
	NetworkError,
	RequestValidationError,
	ResponseValidationError
} from '.'
import { createMockFetch, jsonResponse } from './testing'
import { createMockResponse, mockFetch, originalFetch } from './test-helpers'

describe('createApiClient: validation & HTTP errors', () => {
	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	test('throws ResponseValidationError for invalid responses', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ id: 'bad' })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getUser: {
					method: 'GET',
					path: '/users/1',
					resSchema: z.object({ id: z.number() })
				}
			}
		})

		await expect(api.request('getUser')).rejects.toThrow(
			ResponseValidationError
		)
	})

	test('ResponseValidationError gives rich, structured issue context', async () => {
		mockFetch(() =>
			Promise.resolve(
				createMockResponse({
					id: 'oops',
					tags: ['a', 42, 'c'],
					nested: { count: 'not-a-number' }
				})
			)
		)

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getThing: {
					method: 'GET',
					path: '/thing',
					resSchema: z.object({
						id: z.number(),
						tags: z.array(z.string()),
						nested: z.object({ count: z.number() })
					})
				}
			}
		})

		const err = await api.request('getThing').catch((e: unknown) => e)
		expect(err).toBeInstanceOf(ResponseValidationError)
		const e = err as ResponseValidationError
		const byPath = Object.fromEntries(e.issues.map((i) => [i.path, i]))

		expect(byPath.id).toBeDefined()
		expect(byPath.id!.received).toBe('string')
		expect(byPath.id!.expected).toBeDefined()
		expect(byPath.id!.value).toBe('oops')
		expect(byPath.id!.valuePreview).toBe('"oops"')

		expect(byPath['tags[1]']).toBeDefined()
		expect(byPath['tags[1]']!.value).toBe(42)

		expect(byPath['nested.count']).toBeDefined()
		expect(byPath['nested.count']!.value).toBe('not-a-number')

		expect(e.message).toContain('Response validation failed')
		expect(e.message).toContain('id')
		expect(e.message).toContain('value:')
		expect(e.context.url).toBe('https://api.example.com/thing')

		const json = e.toJSON()
		expect(Array.isArray(json.issues)).toBe(true)
	})

	test('ResponseValidationError fires when response body is not valid JSON', async () => {
		mockFetch(() =>
			Promise.resolve(
				new Response('<html>oops</html>', {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			)
		)

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				getThing: {
					method: 'GET',
					path: '/thing',
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		const err = await api.request('getThing').catch((e: unknown) => e)
		expect(err).toBeInstanceOf(ResponseValidationError)
		expect((err as ResponseValidationError).message).toContain('not valid JSON')
	})

	test('RequestValidationError includes the offending input value', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				createUser: {
					method: 'POST',
					path: '/users',
					reqBodyFormat: 'json',
					reqBodySchema: z.object({
						name: z.string(),
						age: z.number()
					}),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		const err = await api
			.request('createUser', {
				reqBody: {
					name: 123 as unknown as string,
					age: 'old' as unknown as number
				}
			})
			.catch((e: unknown) => e)
		expect(err).toBeInstanceOf(RequestValidationError)
		const e = err as RequestValidationError
		expect(e.target).toBe('body')
		const paths = e.issues.map((i) => i.path)
		expect(paths).toContain('name')
		expect(paths).toContain('age')
		const nameIssue = e.issues.find((i) => i.path === 'name')!
		expect(nameIssue.value).toBe(123)
		expect(nameIssue.received).toBe('number')
		expect(e.message).toContain('Request body validation failed')
	})

	test('HttpResponseError carries request context, headers, and parsed body', async () => {
		mockFetch(() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: { code: 'nope' } }), {
					status: 404,
					headers: {
						'content-type': 'application/json',
						'x-request-id': 'req-123'
					}
				})
			)
		)

		const api = createApiClient({
			name: 'svc',
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getItem: {
					method: 'GET',
					path: '/items/:id',
					reqParamsSchema: z.object({ id: z.number() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		const err = await api
			.request('getItem', { reqParams: { id: 9 } })
			.catch((e: unknown) => e)
		expect(isHttpResponseError(err)).toBe(true)
		const e = err as HttpResponseError
		expect(e.status).toBe(404)
		expect(e.requestId).toBe('req-123')
		expect(e.bodyJson).toEqual({ error: { code: 'nope' } })
		expect(e.context.endpoint).toBe('svc.getItem')
		expect(e.context.method).toBe('GET')
		expect(e.context.url).toBe('https://api.example.com/items/9')
		expect(e.context.attempt).toBeGreaterThanOrEqual(0)
		expect(e.toJSON()).toMatchObject({
			name: 'HttpResponseError',
			status: 404,
			requestId: 'req-123'
		})
	})

	test('throws RequestValidationError for bad request body/query', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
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

		const err = await api
			.request('createUser', {
				reqBody: { name: 123 as unknown as string }
			})
			.catch((e: unknown) => e)
		expect(err).toBeInstanceOf(RequestValidationError)
		expect((err as RequestValidationError).target).toBe('body')
	})

	test('throws RequestValidationError for invalid path params', async () => {
		mockFetch(() => Promise.resolve(createMockResponse({ ok: true })))

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				getItem: {
					method: 'GET',
					path: '/items/:id',
					reqParamsSchema: z.object({ id: z.number() }),
					resSchema: z.object({ ok: z.boolean() })
				}
			}
		})

		const err = await api
			.request('getItem', {
				reqParams: { id: 'bad' as unknown as number }
			})
			.catch((e: unknown) => e)
		expect(err).toBeInstanceOf(RequestValidationError)
		const e = err as RequestValidationError
		expect(e.target).toBe('params')
		expect(e.message).toContain('Request params validation failed')
		expect(globalThis.fetch).not.toHaveBeenCalled()
	})

	test('resFormatter throws are wrapped in ResponseValidationError, reported once and not retried', async () => {
		let fetchCalls = 0
		let reported = 0
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 2,
			retryDelayMs: 0,
			fetch: createMockFetch(() => {
				fetchCalls++
				return new Response(JSON.stringify({ unexpected: true }), {
					status: 200,
					headers: {
						'content-type': 'application/json',
						'x-request-id': 'req-fmt'
					}
				})
			}),
			onError: () => {
				reported++
			},
			endpoints: {
				items: defineEndpoint({
					method: 'GET',
					path: '/items',
					resSchema: z.object({ items: z.array(z.string()) }),
					resFormatter: (raw) => ({
						items: (raw as { results: string[] }).results.map((x) => x)
					})
				})
			}
		})

		const res = await api.safe.items()
		expect(res.ok).toBe(false)
		expect(fetchCalls).toBe(1)
		expect(reported).toBe(1)
		if (!res.ok && res.error.category === 'output_validation') {
			expect(res.error.formatterFailed).toBe(true)
			expect(res.error.status).toBe(200)
			expect(res.error.requestId).toBe('req-fmt')
			expect(describeApiError(res.error)).toContain(
				'resFormatter threw while reshaping the response'
			)
		} else {
			throw new Error('expected output_validation error')
		}
	})

	test('secrets are redacted from RequestValidationError, ResponseValidationError, HttpResponseError and nested bodies', async () => {
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: createMockFetch(
				() =>
					new Response(
						JSON.stringify({
							access_token: 'live-secret-token',
							id: 'not-a-number'
						}),
						{
							status: 200,
							headers: {
								'content-type': 'application/json',
								'set-cookie': 'sid=cookie-secret'
							}
						}
					)
			),
			endpoints: {
				login: defineEndpoint({
					method: 'POST',
					path: '/login',
					reqHeadersSchema: z.object({
						Authorization: z.string().startsWith('Bearer ')
					}),
					reqBodySchema: z.object({
						credentials: z.object({ password: z.string().min(12) })
					}),
					resSchema: z.object({ access_token: z.string(), id: z.number() })
				})
			}
		})

		const reqErr = await api
			.login({
				reqHeaders: { Authorization: 'Basic raw-header-secret' },
				reqBody: { credentials: { password: 'short-pw' } }
			})
			.catch((e: unknown) => e)
		expect(reqErr).toBeInstanceOf(RequestValidationError)
		const reqDump = JSON.stringify([
			(reqErr as RequestValidationError).message,
			describeApiError(reqErr as RequestValidationError),
			(reqErr as RequestValidationError).toJSON()
		])
		expect(reqDump).not.toContain('short-pw')
		expect(reqDump).toContain('[REDACTED]')

		const hdrErr = await api
			.login({
				reqHeaders: { Authorization: 'Basic raw-header-secret' },
				reqBody: { credentials: { password: 'valid-long-password' } }
			})
			.catch((e: unknown) => e)
		expect(hdrErr).toBeInstanceOf(RequestValidationError)
		const hdrDump = JSON.stringify([
			(hdrErr as RequestValidationError).message,
			describeApiError(hdrErr as RequestValidationError),
			(hdrErr as RequestValidationError).toJSON()
		])
		expect(hdrDump).not.toContain('raw-header-secret')

		const resErr = await api
			.login({
				reqHeaders: { Authorization: 'Bearer valid-token' },
				reqBody: { credentials: { password: 'valid-long-password' } }
			})
			.catch((e: unknown) => e)
		expect(resErr).toBeInstanceOf(ResponseValidationError)
		const resDump = JSON.stringify([
			describeApiError(resErr as ResponseValidationError),
			(resErr as ResponseValidationError).toJSON()
		])
		expect(resDump).not.toContain('live-secret-token')
		expect(resDump).not.toContain('valid-long-password')

		const httpApi = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: createMockFetch(
				() =>
					new Response('denied', {
						status: 403,
						headers: { 'set-cookie': 'sid=cookie-secret' }
					})
			),
			endpoints: {
				check: defineEndpoint({
					method: 'GET',
					path: '/check',
					resSchema: z.object({})
				})
			}
		})
		const httpErr = await httpApi.check().catch((e: unknown) => e)
		expect(
			JSON.stringify((httpErr as HttpResponseError).toJSON())
		).not.toContain('cookie-secret')
	})

	test('NetworkError extracts nested cause code into code, message and attributes', async () => {
		const lowLevel = Object.assign(
			new Error('connect ECONNREFUSED 127.0.0.1:9999'),
			{ code: 'ECONNREFUSED' }
		)
		const fetchErr = new TypeError('fetch failed', { cause: lowLevel })
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: createMockFetch(() => {
				throw fetchErr
			}),
			endpoints: {
				ping: defineEndpoint({
					method: 'GET',
					path: '/ping',
					resSchema: z.object({})
				})
			}
		})

		const err = await api.ping().catch((e: unknown) => e)
		expect(err).toBeInstanceOf(NetworkError)
		const net = err as NetworkError
		expect(net.code).toBe('ECONNREFUSED')
		expect(net.message).toContain('ECONNREFUSED')
		expect(net.toJSON().code).toBe('ECONNREFUSED')
	})

	test('errors thrown inside actions are reported once, and invalid action calls are reported', async () => {
		let onErrorCount = 0
		let logCount = 0
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: createMockFetch(() =>
				jsonResponse({ nope: true }, { status: 404 })
			),
			onError: () => {
				onErrorCount++
			},
			logger: {
				debug: () => {},
				error: () => {
					logCount++
				}
			},
			endpoints: {
				get: defineEndpoint({
					method: 'GET',
					path: '/x',
					resSchema: z.object({ ok: z.boolean() })
				})
			},
			actions: ({ defineAction }) => ({
				run: defineAction({
					handler: ({ api }) => api.get()
				})
			})
		})

		await api.run().catch(() => {})
		expect(onErrorCount).toBe(1)
		expect(logCount).toBe(1)

		// @ts-expect-error invalid input to no-input action should also report
		await api.run({ bogus: true }).catch(() => {})
		expect(onErrorCount).toBe(2)
		expect(logCount).toBe(2)
	})

	test('isHttpResponseError narrows by status literal(s) and parseBody parses typed error payloads', async () => {
		const ProblemSchema = z.object({
			error: z.object({ code: z.string(), field: z.string() })
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: createMockFetch([
				jsonResponse(
					{ error: { code: 'INVALID', field: 'email' } },
					{ status: 422 }
				),
				new Response('plain text failure', { status: 404 })
			]),
			endpoints: {
				create: defineEndpoint({
					method: 'POST',
					path: '/users',
					resSchema: z.object({ id: z.string() })
				})
			}
		})

		const err1: unknown = await api.create().catch((e: unknown) => e)
		expect(isHttpResponseError(err1, 404)).toBe(false)
		expect(isHttpResponseError(err1, [400, 422])).toBe(true)
		if (isHttpResponseError(err1, 422)) {
			const status: 422 = err1.status
			expect(status).toBe(422)
			const problem = err1.parseBody(ProblemSchema)
			expect(problem).toEqual({ error: { code: 'INVALID', field: 'email' } })
			expect(
				err1.parseBody(z.object({ unrelated: z.number() }))
			).toBeUndefined()
		}

		const err2: unknown = await api.create().catch((e: unknown) => e)
		if (isHttpResponseError(err2, [404, 410])) {
			const status: 404 | 410 = err2.status
			expect(status).toBe(404)
			expect(err2.parseBody(ProblemSchema)).toBeUndefined()
		} else {
			throw new Error('expected 404 HttpResponseError')
		}
	})

	test('errorSchema and errorSchemas populate parsedBody, respect precedence, and degrade gracefully on mismatches', async () => {
		const DefaultError = z.object({
			error: z.object({ code: z.string(), secret: z.string().optional() })
		})
		const Client401 = z.object({ reason: z.string() })
		const ConflictError = z.object({
			existingId: z.string().transform((v) => v.toUpperCase())
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			errorSchema: DefaultError,
			errorSchemas: { 401: Client401 },
			fetch: createMockFetch([
				jsonResponse({ existingId: 'ord_1' }, { status: 409 }),
				jsonResponse({ reason: 'expired' }, { status: 401 }),
				jsonResponse(
					{ error: { code: 'BAD_INPUT', secret: 'do-not-leak' } },
					{ status: 400 }
				),
				new Response('<html>502 Bad Gateway</html>', {
					status: 502,
					headers: { 'content-type': 'text/html' }
				}),
				jsonResponse({ error: { code: 'IGNORED' } }, { status: 400 })
			]),
			endpoints: {
				create: defineEndpoint({
					method: 'POST',
					path: '/orders',
					resSchema: z.object({ id: z.string() }),
					errorSchemas: { 409: ConflictError }
				}),
				raw: defineEndpoint({
					method: 'GET',
					path: '/raw',
					resSchema: z.object({ ok: z.boolean() }),
					errorSchema: false
				})
			}
		})

		// 1. Endpoint status schema (with transform)
		const r1 = await api.safe.create()
		expect(r1.ok).toBe(false)
		if (!r1.ok && isHttpResponseError(r1.error, 409)) {
			expect(r1.error.parsedBody).toEqual({ existingId: 'ORD_1' })
		} else {
			throw new Error('expected 409')
		}

		// 2. Client status schema
		const r2 = await api.safe.create()
		expect(r2.ok).toBe(false)
		if (!r2.ok && isHttpResponseError(r2.error, 401)) {
			expect(r2.error.parsedBody).toEqual({ reason: 'expired' })
		} else {
			throw new Error('expected 401')
		}

		// 3. Client default errorSchema + secret redaction in toJSON()
		const r3 = await api.safe.create()
		expect(r3.ok).toBe(false)
		if (!r3.ok && isHttpResponseError(r3.error, 400)) {
			expect(r3.error.parsedBody).toEqual({
				error: { code: 'BAD_INPUT', secret: 'do-not-leak' }
			})
			expect(JSON.stringify(r3.error.toJSON().parsedBody)).not.toContain(
				'do-not-leak'
			)
			expect(JSON.stringify(r3.error.toJSON().parsedBody)).toContain(
				'[REDACTED]'
			)
		} else {
			throw new Error('expected 400')
		}

		// 4. Non-matching HTML 502 degrades gracefully to HttpResponseError with parsedBody: undefined
		const r4 = await api.safe.create()
		expect(r4.ok).toBe(false)
		if (!r4.ok && isHttpResponseError(r4.error, 502)) {
			expect(r4.error.parsedBody).toBeUndefined()
			expect(r4.error.body).toContain('502 Bad Gateway')
		} else {
			throw new Error('expected 502 HttpResponseError')
		}

		// 5. Endpoint errorSchema: false opts out of client errorSchema
		const r5 = await api.safe.raw()
		expect(r5.ok).toBe(false)
		if (!r5.ok && isHttpResponseError(r5.error, 400)) {
			expect(r5.error.parsedBody).toBeUndefined()
		} else {
			throw new Error('expected 400')
		}
	})
})

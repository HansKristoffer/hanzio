import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import type { ActionsFactoryHelpers, ApiAction, ApiEndpoint } from '.'
import {
	ActionError,
	ConfigError,
	createApiClient,
	defineAction,
	defineEndpoint,
	HttpResponseError,
	RequestAbortedError
} from '.'
import { createMockFetch, jsonResponse } from './testing'
import { createMockResponse, mockFetch, originalFetch } from './test-helpers'

describe('createApiClient: actions', () => {
	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	test('actions compose multiple endpoint calls and return handler output', async () => {
		let callCount = 0
		mockFetch((url) => {
			callCount++
			if (url.includes('/login')) {
				return Promise.resolve(
					createMockResponse({ userId: 42, token: 'tok-abc' })
				)
			}
			if (url.includes('/users/42')) {
				return Promise.resolve(createMockResponse({ id: 42, name: 'Ada' }))
			}
			return Promise.reject(new Error(`unexpected ${url}`))
		})

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {
				login: {
					method: 'POST',
					path: '/login',
					reqBodyFormat: 'json',
					reqBodySchema: z.object({
						email: z.string(),
						password: z.string()
					}),
					resSchema: z.object({ userId: z.number(), token: z.string() })
				},
				usersGet: {
					method: 'GET',
					path: '/users/:userId',
					reqParamsSchema: z.object({ userId: z.number() }),
					resSchema: z.object({ id: z.number(), name: z.string() })
				}
			},
			actions: ({ defineAction }) => {
				return {
					loginAndGetMe: defineAction<{
						email: string
						password: string
					}>()({
						handler: async ({ input, api }) => {
							const auth = await api.login({ reqBody: input })
							const me = await api.usersGet({
								reqParams: { userId: auth.data.userId },
								reqHeaders: { Authorization: `Bearer ${auth.data.token}` }
							})
							return { id: me.data.id, displayName: me.data.name.toUpperCase() }
						}
					})
				}
			}
		})

		const result = await api.loginAndGetMe({
			email: 'a@b.c',
			password: 'pw'
		})
		const typed: { id: number; displayName: string } = result
		expect(typed).toEqual({ id: 42, displayName: 'ADA' })
		expect(callCount).toBe(2)
	})

	test('actions can be invoked via api.request as well', async () => {
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {},
			actions: (
				helpers: ActionsFactoryHelpers<
					Record<string, ApiEndpoint>,
					Record<string, ApiAction>
				>
			) => {
				const { defineAction } = helpers
				return {
					greet: defineAction<{ name: string }>()({
						handler: ({ input }) => `hello ${input.name}`
					})
				}
			}
		})

		const greeting = await api.request('greet', { name: 'Ada' })
		expect(greeting).toBe('hello Ada')
	})

	test('action input is TS-only: no runtime validation', async () => {
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {},
			actions: (
				helpers: ActionsFactoryHelpers<
					Record<string, ApiEndpoint>,
					Record<string, ApiAction>
				>
			) => {
				const { defineAction } = helpers
				return {
					greet: defineAction<{ name: string }>()({
						handler: ({ input }) => `hello ${input.name}`
					})
				}
			}
		})

		const _typeCheck = () => {
			// @ts-expect-error name must be a string
			void api.greet({ name: 123 })
		}
		expect(_typeCheck).toBeInstanceOf(Function)

		// Runtime: no validation, so bad input still reaches the handler.
		const out = await api.greet({ name: 123 as unknown as string })
		expect(out).toBe('hello 123')
	})

	test("action's signal propagates and cancels inner endpoint calls", async () => {
		mockFetch(
			(_url, options) =>
				new Promise((_resolve, reject) => {
					options?.signal?.addEventListener('abort', () => {
						const e = new Error('aborted')
						e.name = 'AbortError'
						reject(e)
					})
				})
		)

		const controller = new AbortController()
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				get: {
					method: 'GET',
					path: '/x',
					resSchema: z.object({}).passthrough()
				}
			},
			actions: {
				run: defineAction({
					handler: ({ api, signal }) => api.get({ signal })
				})
			}
		})

		const promise = api.run({ signal: controller.signal })
		setTimeout(() => controller.abort(), 5)
		await expect(promise).rejects.toBeInstanceOf(RequestAbortedError)
	})

	test('action name colliding with endpoint name throws ConfigError', () => {
		expect(() =>
			createApiClient({
				baseApiUrls: { default: 'https://api.example.com' },
				endpoints: {
					same: {
						method: 'GET',
						path: '/x',
						resSchema: z.object({}).passthrough()
					}
				},
				actions: {
					same: defineAction({ handler: () => 'oops' })
				}
			})
		).toThrow(ConfigError)
	})

	test('non-ApiError thrown by handler is wrapped in ActionError; ApiError passes through', async () => {
		mockFetch(() =>
			Promise.resolve(createMockResponse({ error: 'no' }, { status: 404 }))
		)

		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			retries: 0,
			endpoints: {
				thing: {
					method: 'GET',
					path: '/thing',
					resSchema: z.object({}).passthrough()
				}
			},
			actions: {
				boom: defineAction({
					handler: () => {
						throw new Error('plain error')
					}
				}),
				fwd: defineAction({
					handler: ({ api }) => api.thing()
				})
			}
		})

		await expect(api.boom()).rejects.toBeInstanceOf(ActionError)
		await expect(api.fwd()).rejects.toBeInstanceOf(HttpResponseError)
	})

	test('throws ConfigError when no-input action receives unexpected input', async () => {
		const api = createApiClient({
			baseApiUrls: { default: 'https://api.example.com' },
			endpoints: {},
			actions: {
				refresh: defineAction({
					handler: () => 'ok'
				})
			}
		})

		// @ts-expect-error exercise runtime rejection of invalid action options
		const rejection = await api.refresh({ foo: 'bar' }).catch((e: unknown) => e)
		expect(rejection).toBeInstanceOf(ConfigError)
		expect((rejection as ConfigError).message).toContain(
			'does not accept input'
		)
	})

	test('actions automatically propagate signal and meta into inner endpoint calls without manual threading', async () => {
		const seenMeta: unknown[] = []
		const fetch = createMockFetch((req, idx) => {
			if (idx === 0) return jsonResponse({ id: 1 })
			return new Promise((_resolve, reject) => {
				req.signal.addEventListener('abort', () => {
					const err = new Error('aborted')
					err.name = 'AbortError'
					reject(err)
				})
			})
		})

		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch,
			onRequest: ({ meta }) => {
				seenMeta.push(meta)
			},
			endpoints: {
				first: defineEndpoint({
					method: 'GET',
					path: '/first',
					resSchema: z.object({ id: z.number() })
				}),
				slow: defineEndpoint({
					method: 'GET',
					path: '/slow',
					resSchema: z.object({ ok: z.boolean() })
				})
			},
			actions: ({ defineAction }) => ({
				flow: defineAction({
					// Note: handler deliberately does NOT forward signal or meta manually.
					handler: async ({ api }) => {
						await api.first()
						return api.slow({ meta: { traceId: 'override-step' } })
					}
				})
			})
		})

		const controller = new AbortController()
		const promise = api.flow({
			signal: controller.signal,
			meta: { traceId: 'req-1' }
		})
		setTimeout(() => controller.abort(), 10)
		await expect(promise).rejects.toBeInstanceOf(RequestAbortedError)
		expect(seenMeta).toEqual([
			{ traceId: 'req-1' },
			{ traceId: 'override-step' }
		])
	})
})

describe('client.with', () => {
	const usersGet = defineEndpoint({
		method: 'GET',
		path: '/users/:id',
		resSchema: z.object({ id: z.string() })
	})
	const authPing = defineEndpoint({
		method: 'GET',
		path: '/ping',
		baseApiUrl: 'auth',
		resSchema: z.object({ ok: z.boolean() })
	})

	test('derives scoped clients with layered headers, merged meta/signal, appended middleware, and overridden fetch/baseUrl', async () => {
		const trace: string[] = []
		const seenMeta: unknown[] = []
		const baseFetch = createMockFetch(() => jsonResponse({ id: 'base' }))
		const overrideFetch = createMockFetch((req) =>
			req.url.includes('/ping')
				? jsonResponse({ ok: true })
				: jsonResponse({ id: req.headers.get('authorization') ?? '' })
		)

		const base = createApiClient({
			name: 'shop',
			baseApiUrls: {
				main: 'https://main.test',
				auth: 'https://auth.test'
			},
			defaultBaseApiUrl: 'main',
			defaultHeaders: {
				'X-App': 'hanzio',
				Authorization: 'Bearer base-token'
			},
			meta: { traceId: 'base' },
			fetch: baseFetch,
			use: [
				(ctx, next) => {
					trace.push(`parent:${ctx.endpoint}`)
					seenMeta.push(ctx.meta)
					return next()
				}
			],
			endpoints: { usersGet, authPing },
			actions: ({ defineAction }) => ({
				fetchUser: defineAction<{ id: string }>()({
					handler: async ({ input, api, cache }) => {
						const res = await cache(`u:${input.id}`, () =>
							api.usersGet({ reqParams: { id: input.id } })
						)
						return res.data.id
					}
				})
			})
		})

		const tenant = base.with({
			baseApiUrls: { main: 'https://tenant.test' },
			defaultHeaders: async () => ({
				authorization: 'Bearer tenant-token',
				'X-Tenant': 't-1'
			}),
			meta: { traceId: 'tenant' },
			fetch: overrideFetch,
			use: [
				(ctx, next) => {
					trace.push(`child:${ctx.endpoint}`)
					return next()
				}
			]
		})

		const user = await tenant.fetchUser({ id: '1' })
		expect(user).toBe('Bearer tenant-token')
		expect(overrideFetch.calls[0]!.url).toBe('https://tenant.test/users/1')
		expect(overrideFetch.calls[0]!.headers.get('x-app')).toBe('hanzio')
		expect(overrideFetch.calls[0]!.headers.get('x-tenant')).toBe('t-1')
		expect(trace).toEqual(['parent:usersGet', 'child:usersGet'])
		expect(seenMeta).toEqual([{ traceId: 'tenant' }])

		// Untouched baseApiUrls key ('auth') stays intact on derived client.
		await tenant.authPing()
		expect(overrideFetch.calls[1]!.url).toBe('https://auth.test/ping')

		// Base client is completely unmutated.
		expect(baseFetch.calls).toHaveLength(0)
		await base.usersGet({ reqParams: { id: '2' } })
		expect(baseFetch.calls[0]!.url).toBe('https://main.test/users/2')
		expect(baseFetch.calls[0]!.headers.get('authorization')).toBe(
			'Bearer base-token'
		)
	})

	test('shareCache defaults to true and shareCache: false isolates cache', async () => {
		const fetch = createMockFetch(() => jsonResponse({ id: '1' }))
		const base = createApiClient({
			baseUrl: 'https://api.test',
			fetch,
			endpoints: { usersGet },
			actions: ({ defineAction }) => ({
				cached: defineAction({
					handler: ({ api, cache }) =>
						cache(
							'k',
							async () =>
								(await api.usersGet({ reqParams: { id: '1' } })).data.id
						)
				})
			})
		})

		const shared = base.with({ meta: { traceId: 'a' } })
		const isolated = base.with({ shareCache: false })

		await base.cached()
		await shared.cached()
		expect(fetch.calls).toHaveLength(1)

		await isolated.cached()
		expect(fetch.calls).toHaveLength(2)
	})

	test('with() validates baseUrl/baseApiUrls conflicts, unknown defaultBaseApiUrl, and numeric options', () => {
		const base = createApiClient({
			baseUrl: 'https://api.test',
			endpoints: { usersGet }
		})

		expect(() =>
			base.with({
				baseUrl: 'https://a.test',
				baseApiUrls: { default: 'https://b.test' }
			})
		).toThrow(ConfigError)
		expect(() => base.with({ defaultBaseApiUrl: 'missing' })).toThrow(
			ConfigError
		)
		expect(() => base.with({ totalTimeoutMs: 0 })).toThrow(ConfigError)
		expect(() => base.with({ retries: -1 })).toThrow(ConfigError)
	})

	test('with({ signal }) combines with per-call signal', async () => {
		const fetch = createMockFetch(
			(req) =>
				new Promise((_resolve, reject) => {
					req.signal.addEventListener('abort', () => {
						const err = new Error('aborted')
						err.name = 'AbortError'
						reject(err)
					})
				})
		)
		const base = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch,
			endpoints: { usersGet }
		})

		const scopedController = new AbortController()
		const scoped = base.with({ signal: scopedController.signal })
		const callController = new AbortController()

		const promise = scoped.usersGet({
			reqParams: { id: '1' },
			signal: callController.signal
		})
		setTimeout(() => scopedController.abort(), 5)
		await expect(promise).rejects.toBeInstanceOf(RequestAbortedError)
	})
})

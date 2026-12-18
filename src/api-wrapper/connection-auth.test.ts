import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { connectionAuthContract } from '../testing'
import { createApiClient, defineEndpoint, HttpResponseError } from '.'
import {
	ConnectionAuthCache,
	connectionAuthMiddleware
} from './connection-auth'
import { createMockFetch, jsonResponse } from './testing'

function bind(
	cache: ConnectionAuthCache,
	connectionId: string,
	secret = 'secret'
) {
	return cache.bind({
		connectionId,
		authInputs: [secret],
		refreshMarginMs: 10,
		exchange: async () => ({ token: secret, expiresAt: Date.now() + 10_000 })
	})
}

test('rotation retains one identity per connection, and connection growth is bounded', async () => {
	const cache = new ConnectionAuthCache(3)
	for (let generation = 0; generation < 50; generation += 1) {
		await bind(cache, 'same', String(generation)).get()
	}
	expect(cache.size).toBe(1)

	for (let connection = 0; connection < 50; connection += 1) {
		await bind(cache, String(connection)).get()
	}
	expect(cache.size).toBe(3)
})

test('clearing during a pending exchange cannot repopulate the cache', async () => {
	const cache = new ConnectionAuthCache()
	const exchange = Promise.withResolvers<{ token: string; expiresAt: number }>()
	const old = cache
		.bind({
			connectionId: 'same',
			authInputs: ['old'],
			refreshMarginMs: 10,
			exchange: () => exchange.promise
		})
		.get()
	cache.clear()
	const current = bind(cache, 'same', 'new')
	await current.get()

	exchange.resolve({ token: 'old', expiresAt: Date.now() + 10_000 })
	await old
	expect((await current.get()).token).toBe('new')
	expect(cache.size).toBe(1)
})

test('cache pressure retains pending ownership and prunes after settlement', async () => {
	const cache = new ConnectionAuthCache(1)
	const first = Promise.withResolvers<{ token: string; expiresAt: number }>()
	let exchanges = 0
	const connect = () =>
		cache.bind({
			connectionId: 'first',
			authInputs: ['first'],
			refreshMarginMs: 10,
			exchange: () => {
				exchanges += 1
				return first.promise
			}
		})
	const one = connect().get()
	await bind(cache, 'second').get()
	const two = connect().get()
	expect(exchanges).toBe(1)

	first.resolve({ token: 'first', expiresAt: Date.now() + 10_000 })
	await Promise.all([one, two])
	expect(cache.size).toBe(1)
})

const contractCache = new ConnectionAuthCache()

const readEndpoint = defineEndpoint({
	method: 'GET',
	path: '/items',
	resSchema: z.object({ ok: z.boolean() })
})

await connectionAuthContract({
	reset: () => contractCache.clear(),
	create: (fetchImpl, variant) => {
		const connectionId = variant === 'connection' ? 'conn-2' : 'conn-1'
		const apiKey = variant === 'apiKey' ? 'key-2' : 'key-1'
		const secret = variant === 'secret' ? 'sec-2' : 'sec-1'
		const auth = contractCache.bind({
			connectionId,
			authInputs: [apiKey, secret],
			refreshMarginMs: 60_000,
			exchange: async () => {
				const res = await fetchImpl('https://api.test/oauth/token', {
					method: 'POST'
				})
				const body = (await res.json()) as { token: string }
				return { token: body.token, expiresAt: Date.now() + 3_600_000 }
			}
		})
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch: fetchImpl,
			use: [connectionAuthMiddleware(auth)],
			endpoints: { read: readEndpoint }
		})
		return {
			read: () => api.read(),
			login: async (options) =>
				(await auth.get({ fresh: true, ...options })).token
		}
	},
	identityChanges: ['apiKey'],
	isLogin: (url) => url.endsWith('/oauth/token'),
	loginResponse: (token) => jsonResponse({ token }),
	readResponse: () => jsonResponse({ ok: true }),
	tokenHeader: 'authorization'
})

describe('connectionAuthMiddleware', () => {
	test('supports custom header/format, suppresses onError on recovered 401, and reports once on second 401', async () => {
		const cache = new ConnectionAuthCache()
		let logins = 0
		const auth = cache.bind({
			connectionId: 'c1',
			authInputs: ['k'],
			refreshMarginMs: 1_000,
			exchange: async () => ({
				token: `t-${++logins}`,
				expiresAt: Date.now() + 60_000
			})
		})

		let reported = 0
		let calls = 0
		const fetch = createMockFetch(() => {
			calls++
			if (calls === 1) return jsonResponse({}, { status: 401 })
			if (calls === 2) return jsonResponse({ ok: true })
			return jsonResponse({}, { status: 401 })
		})
		const api = createApiClient({
			baseUrl: 'https://api.test',
			retries: 0,
			fetch,
			onError: () => {
				reported++
			},
			use: [
				connectionAuthMiddleware(auth, {
					header: 'X-Api-Token',
					format: (token) => `Tok ${token}`
				})
			],
			endpoints: { read: readEndpoint }
		})

		const res = await api.read()
		expect(res.data).toEqual({ ok: true })
		expect(reported).toBe(0)
		expect(fetch.calls.map((c) => c.headers.get('x-api-token'))).toEqual([
			'Tok t-1',
			'Tok t-2'
		])

		// Second call gets 401 twice: fails and reports once.
		await expect(api.read()).rejects.toBeInstanceOf(HttpResponseError)
		expect(reported).toBe(1)
	})
})

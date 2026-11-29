import { describe, expect, expectTypeOf, test } from 'bun:test'
import { ConnectionAuthCache } from '../api-wrapper/connection-auth'
import { connectionAuthContract } from './connection-auth-contract'

// The smallest client the contract accepts: login on demand, one retry on 401.
const cache = new ConnectionAuthCache()

function createClient(fetchImpl: typeof fetch, variant?: string) {
	const connectionId = variant === 'connection' ? 'other' : 'shop'
	const secret = variant === 'secret' || variant === 'password' ? variant : 'pw'
	const auth = cache.bind({
		connectionId,
		authInputs: [secret],
		refreshMarginMs: 1_000,
		exchange: async () => {
			const response = await fetchImpl('https://shop.test/login', {
				method: 'POST'
			})
			const body = (await response.json()) as { token: string }
			return { token: body.token, expiresAt: Date.now() + 60_000 }
		}
	})

	const send = (token: string) =>
		fetchImpl('https://shop.test/items', {
			headers: { authorization: `Bearer ${token}` }
		})

	return {
		async login(options?: { signal?: AbortSignal }) {
			return (
				await auth.get(
					options?.signal
						? { fresh: true, signal: options.signal }
						: { fresh: true }
				)
			).token
		},
		async read() {
			const current = await auth.get()
			let response = await send(current.token)
			if (response.status === 401) {
				auth.reject(current)
				response = await send((await auth.get()).token)
			}
			if (!response.ok)
				throw Object.assign(new Error('request failed'), {
					status: response.status
				})
			return response.json()
		}
	}
}

await connectionAuthContract({
	reset: () => cache.clear(),
	create: createClient,
	identityChanges: ['password'],
	isLogin: (url) => url.endsWith('/login'),
	loginResponse: (token) => Response.json({ token }),
	readResponse: () => Response.json({ items: [] }),
	tokenHeader: 'authorization'
})

// Exercises capitalized 'Authorization', fetch(new Request(...)), an internal
// login timeout signal, async delays before fetch, async reset, and literal
// union inference on `variant`.
const requestCache = new ConnectionAuthCache()

await connectionAuthContract({
	reset: async () => {
		await Promise.resolve()
		requestCache.clear()
	},
	create: (fetchImpl, variant) => {
		expectTypeOf(variant).toEqualTypeOf<
			'apiKey' | 'region' | 'settings' | 'connection' | 'secret' | undefined
		>()
		const connectionId = variant === 'connection' ? 'other' : 'shop'
		const apiKey = variant === 'apiKey' || variant === 'secret' ? variant : 'k1'
		const region = variant === 'region' ? 'eu' : 'us'
		const auth = requestCache.bind({
			connectionId,
			authInputs: [apiKey, region],
			refreshMarginMs: 1_000,
			exchange: async () => {
				// Yield before invoking fetchImpl to verify the contract awaits loginStarted.
				await Promise.resolve()
				const req = new Request('https://shop.test/login', {
					method: 'POST',
					signal: AbortSignal.timeout(5_000)
				})
				const response = await fetchImpl(req)
				const body = (await response.json()) as { token: string }
				return { token: body.token, expiresAt: Date.now() + 60_000 }
			}
		})

		const send = (token: string) =>
			fetchImpl(
				new Request('https://shop.test/items', {
					headers: { Authorization: `Bearer ${token}` }
				})
			)

		return {
			async login(options?: { signal?: AbortSignal }) {
				options?.signal?.throwIfAborted()
				await Promise.resolve()
				return (
					await auth.get(
						options?.signal
							? { fresh: true, signal: options.signal }
							: { fresh: true }
					)
				).token
			},
			async read() {
				await Promise.resolve()
				const current = await auth.get()
				let response = await send(current.token)
				if (response.status === 401) {
					auth.reject(current)
					response = await send((await auth.get()).token)
				}
				if (!response.ok)
					throw Object.assign(new Error('request failed'), {
						status: response.status
					})
				return response.json()
			}
		}
	},
	identityChanges: ['apiKey', 'region'],
	isLogin: (url) => url.endsWith('/login'),
	loginResponse: (token) => Response.json({ token }),
	readResponse: () => Response.json({ items: [] }),
	tokenHeader: 'Authorization'
})

describe('connectionAuthContract validation', () => {
	test('rejects an empty identityChanges list', async () => {
		await expect(
			connectionAuthContract({
				reset: () => {},
				create: createClient,
				identityChanges: [],
				isLogin: (url) => url.endsWith('/login'),
				loginResponse: (token) => Response.json({ token }),
				readResponse: () => Response.json({ items: [] }),
				tokenHeader: 'authorization'
			})
		).rejects.toThrow('identityChanges must contain at least one variant')
	})
})

function _contractTypes() {
	void connectionAuthContract({
		reset: () => {},
		create: (_fetchImpl, variant) => {
			if (variant === 'apiKey') {
				// ok
			}
			// @ts-expect-error 'unknownVariant' is not in identityChanges or built-in variants
			if (variant === 'unknownVariant') {
				// invalid
			}
			return {
				read: async () => null,
				login: async () => 'tok'
			}
		},
		identityChanges: ['apiKey'],
		isLogin: () => false,
		loginResponse: () => new Response(),
		readResponse: () => new Response(),
		tokenHeader: 'authorization'
	})
}
void _contractTypes

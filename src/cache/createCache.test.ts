import { describe, expect, test } from 'bun:test'
import { createCache } from './createCache'

describe('createCache', () => {
	test('getOrSet dedupes concurrent calls and caches the value', async () => {
		const cache = createCache()
		let calls = 0
		const fn = async () => {
			calls++
			return 'v'
		}
		const [a, b] = await Promise.all([
			cache.getOrSet('k', fn),
			cache.getOrSet('k', fn)
		])
		expect([a, b]).toEqual(['v', 'v'])
		expect(await cache.getOrSet('k', fn)).toBe('v')
		expect(calls).toBe(1)
	})

	test('rejections are not cached', async () => {
		const cache = createCache()
		await expect(
			cache.getOrSet('k', () => Promise.reject(new Error('x')))
		).rejects.toThrow('x')
		expect(cache.has('k')).toBe(false)
	})

	test('entries expire after ttl', async () => {
		const cache = createCache({ defaultTtlMs: 5 })
		cache.set('k', 1)
		expect(cache.get<number>('k')).toBe(1)
		await Bun.sleep(10)
		expect(cache.get('k')).toBeUndefined()
	})

	test('maxEntries evicts the least recently used key', () => {
		const cache = createCache({ maxEntries: 2 })
		cache.set('a', 1)
		cache.set('b', 2)
		cache.get('a')
		cache.set('c', 3)
		expect(cache.has('a')).toBe(true)
		expect(cache.has('b')).toBe(false)
		expect(cache.size).toBe(2)
	})

	test('staleMarginMs refreshes getOrSet early while get keeps the value', async () => {
		let time = 0
		const cache = createCache({ now: () => time })
		let calls = 0
		const fn = async () => `token-${++calls}`
		const options = { ttlMs: 100, staleMarginMs: 20 }

		expect(await cache.getOrSet('k', fn, options)).toBe('token-1')
		time = 79
		expect(await cache.getOrSet('k', fn, options)).toBe('token-1')
		time = 80
		expect(cache.get<string>('k')).toBe('token-1')
		expect(await cache.getOrSet('k', fn, options)).toBe('token-2')
		time = 179
		expect(cache.get<string>('k')).toBe('token-2')
		time = 180
		expect(cache.get('k')).toBeUndefined()
	})

	test('a failed early refresh keeps the value until it expires', async () => {
		let time = 0
		const cache = createCache({ now: () => time, staleMarginMs: 20 })
		cache.set('k', 'old', { ttlMs: 100 })
		time = 90
		await expect(
			cache.getOrSet('k', () => Promise.reject(new Error('down')))
		).rejects.toThrow('down')
		expect(cache.get<string>('k')).toBe('old')
		time = 100
		expect(cache.has('k')).toBe(false)
	})

	test('ttlMs can be derived from the value', async () => {
		let time = 0
		const cache = createCache({ now: () => time })
		const token = await cache.getOrSet(
			'k',
			async () => ({ access_token: 't', expires_in: 60 }),
			{ ttlMs: (value) => value.expires_in * 1000 }
		)
		expect(token.access_token).toBe('t')
		time = 59_999
		expect(cache.has('k')).toBe(true)
		time = 60_000
		expect(cache.has('k')).toBe(false)

		cache.set('n', 5, { ttlMs: (n) => n })
		time += 5
		expect(cache.has('n')).toBe(false)
	})

	test('validates options and per-call ttlMs/staleMarginMs naming bad values', async () => {
		expect(() => createCache({ maxEntries: 0 })).toThrow('0')
		expect(() => createCache({ maxEntries: -1 })).toThrow('-1')
		expect(() => createCache({ maxEntries: 1.5 })).toThrow('1.5')
		expect(() => createCache({ maxEntries: Number.NaN })).toThrow('NaN')
		expect(() => createCache({ defaultTtlMs: -5 })).toThrow('-5')
		expect(() => createCache({ defaultTtlMs: Number.NaN })).toThrow('NaN')
		expect(() => createCache({ staleMarginMs: -1 })).toThrow('-1')
		expect(() => createCache({ staleMarginMs: Number.NaN })).toThrow('NaN')
		expect(() =>
			createCache({ staleMarginMs: Number.POSITIVE_INFINITY })
		).toThrow('Infinity')

		const cache = createCache()
		expect(() => cache.set('a', 1, { staleMarginMs: -2 })).toThrow('-2')
		await expect(
			cache.getOrSet('a', async () => 1, { staleMarginMs: Number.NaN })
		).rejects.toThrow('NaN')
		expect(cache.has('a')).toBe(false)
	})

	test('a negative or NaN per-call ttlMs means already expired', async () => {
		const cache = createCache()
		cache.set('a', 1)
		cache.set('a', 2, { ttlMs: -10 })
		expect(cache.get('a')).toBeUndefined()
		cache.set('b', 1, { ttlMs: Number.NaN })
		cache.set('c', 1, { ttlMs: () => -1 })
		expect(cache.has('b')).toBe(false)
		expect(cache.has('c')).toBe(false)
		expect(cache.size).toBe(0)

		// getOrSet still hands back the computed value, it just isn't cached.
		let calls = 0
		const fn = async () => ++calls
		expect(await cache.getOrSet('d', fn, { ttlMs: -3 })).toBe(1)
		expect(await cache.getOrSet('d', fn, { ttlMs: () => Number.NaN })).toBe(2)
		expect(cache.has('d')).toBe(false)
		expect(cache.size).toBe(0)
	})

	test('an already expired getOrSet refresh drops the stale value', async () => {
		let time = 0
		const cache = createCache({ now: () => time, staleMarginMs: 20 })
		cache.set('k', 'old', { ttlMs: 100 })
		time = 90
		expect(await cache.getOrSet('k', async () => 'new', { ttlMs: -1 })).toBe(
			'new'
		)
		expect(cache.get('k')).toBeUndefined()
	})

	test('expiresAt sets an absolute expiry from a Date, epoch ms or the value', async () => {
		let time = 1_000
		const cache = createCache({ now: () => time, defaultTtlMs: 10 })
		cache.set('date', 1, { expiresAt: new Date(1_500) })
		cache.set('ms', 2, { expiresAt: 2_000 })
		const token = await cache.getOrSet(
			'token',
			async () => ({ accessToken: 't', expiresAt: 3_000 }),
			{ expiresAt: (value) => value.expiresAt, staleMarginMs: 100 }
		)
		expect(token.accessToken).toBe('t')

		// expiresAt replaces defaultTtlMs.
		time = 1_499
		expect(cache.keys().sort()).toEqual(['date', 'ms', 'token'])
		time = 1_500
		expect(cache.has('date')).toBe(false)
		time = 1_999
		expect(cache.get<number>('ms')).toBe(2)
		time = 2_000
		expect(cache.has('ms')).toBe(false)

		// staleMarginMs counts back from expiresAt.
		time = 2_900
		let calls = 0
		await cache.getOrSet(
			'token',
			async () => {
				calls++
				return { accessToken: 'u', expiresAt: 9_000 }
			},
			{ expiresAt: (value) => value.expiresAt, staleMarginMs: 100 }
		)
		expect(calls).toBe(1)
	})

	test('an expiresAt in the past or an invalid Date stores nothing', async () => {
		const cache = createCache({ now: () => 1_000 })
		cache.set('a', 1)
		cache.set('a', 2, { expiresAt: 999 })
		cache.set('b', 1, { expiresAt: new Date(Number.NaN) })
		expect(cache.size).toBe(0)
		expect(
			await cache.getOrSet('c', async () => 'v', { expiresAt: new Date(0) })
		).toBe('v')
		expect(cache.has('c')).toBe(false)
	})

	test('ttlMs and expiresAt together throw', async () => {
		const cache = createCache()
		expect(() => cache.set('a', 1, { ttlMs: 10, expiresAt: 10 })).toThrow(
			'ttlMs or expiresAt'
		)
		await expect(
			cache.getOrSet('a', async () => 1, { ttlMs: 10, expiresAt: 10 })
		).rejects.toThrow('ttlMs or expiresAt')
		expect(cache.has('a')).toBe(false)
	})

	test('keys lists live entries only', async () => {
		let time = 0
		const cache = createCache({ now: () => time })
		cache.set('a', 1, { ttlMs: 10 })
		cache.set('b', 2)
		const gate = Promise.withResolvers<number>()
		const pending = cache.getOrSet('pending', () => gate.promise)
		expect(cache.keys()).toEqual(['a', 'b'])
		time = 10
		expect(cache.keys()).toEqual(['b'])
		gate.resolve(3)
		await pending
		expect(cache.keys()).toEqual(['b', 'pending'])
	})

	test('concurrent getOrSet waiters observe ttlMs(value) errors and filled entries identically', async () => {
		const cache = createCache()
		const gate = Promise.withResolvers<string>()
		const p1 = cache.getOrSet('k', () => gate.promise, {
			ttlMs: () => {
				throw new Error('bad derived ttl')
			}
		})
		const p2 = cache.getOrSet('k', () => gate.promise)
		gate.resolve('val')

		const [r1, r2] = await Promise.allSettled([p1, p2])
		expect(r1.status).toBe('rejected')
		expect(r2.status).toBe('rejected')
		expect((r1 as PromiseRejectedResult).reason).toBe(
			(r2 as PromiseRejectedResult).reason
		)
		expect(cache.has('k')).toBe(false)

		// Also verify concurrent waiters see the cached entry immediately upon resolution.
		const gate2 = Promise.withResolvers<string>()
		const w1 = cache.getOrSet('k2', () => gate2.promise, { ttlMs: 1000 })
		const w2 = cache.getOrSet('k2', () => gate2.promise)
		gate2.resolve('ready')
		expect(await w2).toBe('ready')
		expect(cache.get<string>('k2')).toBe('ready')
		expect(await w1).toBe('ready')
	})

	test('has() does not promote LRU order and eviction drops expired entries before live ones', () => {
		let time = 0
		const cache = createCache({ maxEntries: 2, now: () => time })
		cache.set('a', 1, { ttlMs: 1000 })
		cache.set('b', 2, { ttlMs: 1000 })
		// has('a') must NOT promote 'a' ahead of 'b'.
		expect(cache.has('a')).toBe(true)
		cache.set('c', 3, { ttlMs: 1000 })
		expect(cache.has('a')).toBe(false)
		expect(cache.has('b')).toBe(true)
		expect(cache.has('c')).toBe(true)

		// Expired entry is dropped before evicting a live entry.
		const cache2 = createCache({ maxEntries: 2, now: () => time })
		cache2.set('live', 'keep', { ttlMs: 1000 })
		cache2.set('short', 'drop', { ttlMs: 10 })
		time = 20
		cache2.set('fresh', 'new', { ttlMs: 1000 })
		expect(cache2.get<string>('live')).toBe('keep')
		expect(cache2.get<string>('fresh')).toBe('new')
		expect(cache2.has('short')).toBe(false)
		expect(cache2.size).toBe(2)
	})

	test('supports typed createCache<V>() and preserves untyped ergonomics', async () => {
		type User = { id: number; name: string }
		const users = createCache<User>()
		users.set('1', { id: 1, name: 'Ada' })
		const found: User | undefined = users.get('1')
		expect(found).toEqual({ id: 1, name: 'Ada' })
		const computed: User = await users.getOrSet('2', async () => ({
			id: 2,
			name: 'Grace'
		}))
		expect(computed.name).toBe('Grace')

		const _typeCheck = async () => {
			const u: User | undefined = users.get('1')
			// @ts-expect-error value must conform to User
			users.set('bad', 'not-a-user')
			// @ts-expect-error get type argument must extend User
			users.get<string>('1')
			// @ts-expect-error getOrSet return must conform to User
			await users.getOrSet('bad', async () => 123)
			// @ts-expect-error inferred get return is User | undefined, not string
			const _s: string | undefined = u
			void _s

			const anyCache = createCache({
				defaultTtlMs: undefined,
				staleMarginMs: undefined,
				maxEntries: undefined,
				now: undefined
			})
			const n: number | undefined = anyCache.get<number>('n')
			void n
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

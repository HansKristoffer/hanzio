import { describe, expect, mock, test } from 'bun:test'
import type { RedisClient, RedisOptions } from 'bun'
import { createManagedRedis, type RedisMessageHandler } from './client'
import { createLuaScript, RedisUnavailableError } from './lua-script'

/** A connection whose `unsubscribe` stays pending until settled or `close()` rejects it. */
function fakeConnection(
	options: { connected?: boolean; offlineQueue?: boolean } = {}
) {
	let finishConnect: () => void = () => {}
	const listeners = new Map<string, RedisMessageHandler>()
	let rejectUnsubscribe: (error: Error) => void = () => {}
	const pendingSubscribes = new Map<
		string,
		{ resolve: (value: number) => void; reject: (error: Error) => void }
	>()
	const connection = {
		connected: options.connected ?? true,
		onconnect: null as (() => void) | null,
		onclose: null as ((error: Error) => void) | null,
		subscribeCalls: 0,
		unsubscribeCalls: 0,
		failSubscribe: null as Error | null,
		holdSubscribe: false,
		subscribe(channel: string, listener: RedisMessageHandler) {
			connection.subscribeCalls++
			if (connection.failSubscribe)
				return Promise.reject(connection.failSubscribe)
			if (connection.holdSubscribe) {
				return new Promise<number>((resolve, reject) => {
					pendingSubscribes.set(channel, {
						resolve: (value) => {
							listeners.set(channel, listener)
							resolve(value)
						},
						reject
					})
				})
			}
			listeners.set(channel, listener)
			return Promise.resolve(1)
		},
		resolveSubscribe(channel: string) {
			const pending = pendingSubscribes.get(channel)
			pendingSubscribes.delete(channel)
			pending?.resolve(1)
		},
		rejectSubscribe(channel: string, error: Error) {
			const pending = pendingSubscribes.get(channel)
			pendingSubscribes.delete(channel)
			pending?.reject(error)
		},
		unsubscribe(channel: string) {
			connection.unsubscribeCalls++
			return new Promise<void>((resolve, reject) => {
				rejectUnsubscribe = reject
				listeners.delete(channel)
				if (!connection.holdUnsubscribe) resolve()
			})
		},
		holdUnsubscribe: false,
		sent: [] as [string, string[]][],
		reply: (async () => 'OK') as () => Promise<unknown>,
		send(command: string, args: string[]) {
			// Like Bun with the offline queue off: a closed connection rejects at once.
			if (options.offlineQueue === false && !connection.connected)
				return Promise.reject(
					new Error('Connection is closed and offline queue is disabled')
				)
			connection.sent.push([command, args])
			return connection.reply()
		},
		connectCalls: 0,
		connect() {
			connection.connectCalls++
			return new Promise<void>((resolve) => {
				finishConnect = () => {
					connection.connected = true
					resolve()
				}
			})
		},
		/** Settles the pending `connect()`, as when Redis comes back. */
		finishConnect: () => finishConnect(),
		close() {
			const error = new Error('Connection closed')
			for (const pending of pendingSubscribes.values()) pending.reject(error)
			pendingSubscribes.clear()
			rejectUnsubscribe(error)
			connection.onclose?.(error)
		},
		failUnsubscribe: (error: Error) => rejectUnsubscribe(error),
		publish: (channel: string, message: string) =>
			listeners.get(channel)?.(message, channel),
		listeners
	}
	return connection
}

function setup() {
	const connections: ReturnType<typeof fakeConnection>[] = []
	const onError = mock((_error: unknown, _context: unknown) => {})
	const redis = createManagedRedis({
		url: 'redis://test',
		onError,
		createClient: () => {
			const connection = fakeConnection()
			connections.push(connection)
			return connection as unknown as RedisClient
		}
	})
	return { redis, connections, onError }
}

describe('createManagedRedis', () => {
	test('shares one SUBSCRIBE per channel and fans messages out', async () => {
		const { redis, connections } = setup()
		const first = mock(() => {})
		const second = mock(() => {})
		const leaveFirst = await redis.subscribe('events', first)
		const leaveSecond = await redis.subscribe('events', second)
		const subscriber = connections[0]!

		subscriber.publish('events', 'hello')
		expect(subscriber.subscribeCalls).toBe(1)
		expect(first).toHaveBeenCalledWith('hello', 'events')
		expect(second).toHaveBeenCalledWith('hello', 'events')

		await leaveFirst()
		expect(subscriber.listeners.has('events')).toBe(true)
		await leaveSecond()
		expect(subscriber.listeners.has('events')).toBe(false)
		expect(redis.getStats().channelCount).toBe(0)
	})

	test('resubscribes every channel when the subscriber reconnects', async () => {
		const { redis, connections } = setup()
		await redis.subscribe('a', () => {})
		await redis.subscribe('b', () => {})
		const subscriber = connections[0]!
		subscriber.listeners.clear()

		subscriber.onconnect?.()
		await Bun.sleep(0)
		expect([...subscriber.listeners.keys()]).toEqual(['a', 'b'])
	})

	test('rejects and cleans up when SUBSCRIBE fails', async () => {
		const failure = new Error('ERR denied')
		const onError = mock((_error: unknown, _context: unknown) => {})
		const redis = createManagedRedis({
			url: 'redis://test',
			onError,
			createClient: () => {
				const connection = fakeConnection()
				connection.failSubscribe = failure
				return connection as unknown as RedisClient
			}
		})

		await expect(redis.subscribe('events', () => {})).rejects.toBe(failure)
		expect(redis.getStats().channelCount).toBe(0)
		expect(onError).toHaveBeenCalledWith(failure, {
			role: 'subscriber',
			stage: 'subscribe',
			channel: 'events'
		})
	})

	test('does not report an in-flight unsubscribe rejected by close()', async () => {
		const { redis, connections, onError } = setup()
		const leave = await redis.subscribe('events', () => {})
		connections[0]!.holdUnsubscribe = true

		const leaving = leave()
		redis.close()
		await leaving

		expect(onError).not.toHaveBeenCalled()
	})

	test('reports an unsubscribe failure while the connection is still current', async () => {
		const { redis, connections, onError } = setup()
		const leave = await redis.subscribe('events', () => {})
		connections[0]!.holdUnsubscribe = true

		const leaving = leave()
		connections[0]!.failUnsubscribe(new Error('ERR unknown'))
		await leaving

		expect(onError).toHaveBeenCalledTimes(1)
	})

	test('reports an unexpected subscriber close and reconnects its channels', async () => {
		const { redis, connections, onError } = setup()
		await redis.subscribe('events', () => {})

		connections[0]!.onclose?.(new Error('retries exhausted'))
		expect(onError).toHaveBeenCalledTimes(1)
		expect(connections).toHaveLength(2)

		connections[1]!.onconnect?.()
		await Bun.sleep(0)
		expect(connections[1]!.listeners.has('events')).toBe(true)
	})

	test('a dropped command client is rebuilt on next use', () => {
		const { redis, connections, onError } = setup()
		const first = redis.getClient()
		connections[0]!.onclose?.(new Error('retries exhausted'))

		expect(redis.getClient()).not.toBe(first)
		expect(onError).toHaveBeenCalledWith(expect.any(Error), {
			role: 'client',
			stage: 'close'
		})
	})

	test('reports a subscriber close without an error as an Error', async () => {
		const { redis, connections, onError } = setup()
		await redis.subscribe('events', () => {})

		;(connections[0]!.onclose as (error?: Error) => void)(undefined)
		expect(onError).toHaveBeenCalledWith(expect.any(Error), {
			role: 'subscriber',
			stage: 'close'
		})
	})

	test('reports a command client close without an error as an Error', () => {
		const { redis, connections, onError } = setup()
		const first = redis.getClient()

		;(connections[0]!.onclose as (error?: Error) => void)(undefined)
		expect(onError).toHaveBeenCalledWith(expect.any(Error), {
			role: 'client',
			stage: 'close'
		})
		expect(redis.getClient()).not.toBe(first)
	})

	test('rolls back channel state and reports when url() throws synchronously in subscribe', async () => {
		let secretReady = false
		const missing = new Error('missing REDIS_URL')
		const onError = mock((_error: unknown, _context: unknown) => {})
		const connections: ReturnType<typeof fakeConnection>[] = []
		const redis = createManagedRedis({
			url: () => {
				if (!secretReady) throw missing
				return 'redis://test'
			},
			onError,
			createClient: () => {
				const connection = fakeConnection()
				connections.push(connection)
				return connection as unknown as RedisClient
			}
		})

		await expect(redis.subscribe('events', () => {})).rejects.toBe(missing)
		expect(redis.getStats().channelCount).toBe(0)
		expect(onError).toHaveBeenCalledWith(missing, {
			role: 'subscriber',
			stage: 'subscribe',
			channel: 'events'
		})

		secretReady = true
		const received: string[] = []
		await redis.subscribe('events', (msg) => {
			received.push(msg)
		})
		connections[0]!.publish('events', 'after-recovery')
		expect(received).toEqual(['after-recovery'])
	})

	test('does not double-SUBSCRIBE on initial connect of a fresh subscriber, but resubscribes on reconnect', async () => {
		const connections: ReturnType<typeof fakeConnection>[] = []
		const redis = createManagedRedis({
			url: 'redis://test',
			onError: () => {},
			createClient: () => {
				const connection = fakeConnection({ connected: false })
				connection.holdSubscribe = true
				connections.push(connection)
				return connection as unknown as RedisClient
			}
		})

		const sub = redis.subscribe('events', () => {})
		const subscriber = connections[0]!
		expect(subscriber.subscribeCalls).toBe(1)

		// Initial onconnect while the first SUBSCRIBE is queued/in-flight.
		subscriber.connected = true
		subscriber.onconnect?.()
		await Bun.sleep(0)
		expect(subscriber.subscribeCalls).toBe(1)

		subscriber.resolveSubscribe('events')
		await sub
		expect(subscriber.subscribeCalls).toBe(1)

		// Subsequent reconnect must resubscribe.
		subscriber.holdSubscribe = false
		subscriber.onconnect?.()
		await Bun.sleep(0)
		expect(subscriber.subscribeCalls).toBe(2)
	})

	test('does not leak error reports when close() aborts in-flight subscribe or resubscribe', async () => {
		const { redis, connections, onError } = setup()
		const first = fakeConnection()
		first.holdSubscribe = true
		const localOnError = mock((_error: unknown, _context: unknown) => {})
		const managed = createManagedRedis({
			url: 'redis://test',
			onError: localOnError,
			createClient: () => first as unknown as RedisClient
		})

		const pendingSub = managed.subscribe('events', () => {})
		managed.close()
		await expect(pendingSub).rejects.toThrow('Connection closed')
		expect(localOnError).not.toHaveBeenCalled()

		// Now test in-flight resubscribe aborted by close().
		await redis.subscribe('a', () => {})
		connections[0]!.holdSubscribe = true
		connections[0]!.onconnect?.()
		redis.close()
		await Bun.sleep(0)
		expect(onError).not.toHaveBeenCalled()
	})

	test('unsubscribes if last handler leaves mid-resubscribe', async () => {
		const { redis, connections, onError } = setup()
		const leave = await redis.subscribe('events', () => {})
		const subscriber = connections[0]!
		subscriber.listeners.clear()
		subscriber.holdSubscribe = true

		subscriber.onconnect?.()
		await leave()
		const unsubBefore = subscriber.unsubscribeCalls

		subscriber.resolveSubscribe('events')
		await Bun.sleep(0)
		expect(subscriber.unsubscribeCalls).toBe(unsubBefore + 1)
		expect(subscriber.listeners.has('events')).toBe(false)
		expect(onError).not.toHaveBeenCalled()
	})

	test('resubscribes channels concurrently instead of serially', async () => {
		const { redis, connections } = setup()
		await redis.subscribe('a', () => {})
		await redis.subscribe('b', () => {})
		const subscriber = connections[0]!
		subscriber.listeners.clear()
		subscriber.holdSubscribe = true

		subscriber.onconnect?.()
		// Resolve 'b' while 'a' is still pending — proves 'b' was started concurrently.
		subscriber.resolveSubscribe('b')
		await Bun.sleep(0)
		expect(subscriber.listeners.has('b')).toBe(true)
		expect(subscriber.listeners.has('a')).toBe(false)

		subscriber.resolveSubscribe('a')
		await Bun.sleep(0)
		expect(subscriber.listeners.has('a')).toBe(true)
	})

	test('onclose clears subscribing and does not recreate subscriber when only initial subscribe was pending', async () => {
		const connections: ReturnType<typeof fakeConnection>[] = []
		const onError = mock((_error: unknown, _context: unknown) => {})
		const redis = createManagedRedis({
			url: 'redis://test',
			onError,
			createClient: () => {
				const connection = fakeConnection({ connected: false })
				connection.holdSubscribe = true
				connections.push(connection)
				return connection as unknown as RedisClient
			}
		})

		const pending = redis.subscribe('events', () => {})
		expect(connections).toHaveLength(1)

		connections[0]!.close()
		await expect(pending).rejects.toThrow('Connection closed')
		expect(connections).toHaveLength(1)
		expect(onError).toHaveBeenCalledTimes(1)
		expect(onError).toHaveBeenCalledWith(expect.any(Error), {
			role: 'subscriber',
			stage: 'close'
		})

		// A fresh subscribe creates a brand new connection cleanly.
		const next = redis.subscribe('events', () => {})
		expect(connections).toHaveLength(2)
		connections[1]!.resolveSubscribe('events')
		await next
	})

	test('catches async handler rejections and keeps fan-out safe when a handler unsubscribes', async () => {
		const { redis, connections, onError } = setup()
		const asyncFailure = new Error('async boom')
		const seen: string[] = []
		let leaveSecond: (() => Promise<void>) | undefined

		await redis.subscribe('events', async (msg) => {
			seen.push(`async:${msg}`)
			throw asyncFailure
		})
		await redis.subscribe('events', (msg) => {
			seen.push(`unsub:${msg}`)
			void leaveSecond?.()
		})
		leaveSecond = await redis.subscribe('events', (msg) => {
			seen.push(`second:${msg}`)
		})

		connections[0]!.publish('events', 'm1')
		await Bun.sleep(0)
		expect(seen).toEqual(['async:m1', 'unsub:m1', 'second:m1'])
		expect(onError).toHaveBeenCalledWith(asyncFailure, {
			role: 'subscriber',
			stage: 'handler',
			channel: 'events'
		})

		seen.length = 0
		connections[0]!.publish('events', 'm2')
		await Bun.sleep(0)
		expect(seen).toEqual(['async:m2', 'unsub:m2'])
	})
})

describe('createManagedRedis send', () => {
	function withOptions(
		options: {
			commandTimeoutMs?: number
			failFastMs?: number
			offlineQueue?: boolean
			connected?: boolean
		} = {}
	) {
		const { connected, ...managedOptions } = options
		const connections: ReturnType<typeof fakeConnection>[] = []
		const created: RedisOptions[] = []
		const redis = createManagedRedis({
			url: 'redis://test',
			onError: () => {},
			...managedOptions,
			createClient: (_url, connectionOptions) => {
				const connection = fakeConnection({
					connected: connected ?? true,
					offlineQueue: connectionOptions.enableOfflineQueue
				})
				connections.push(connection)
				created.push(connectionOptions)
				return connection as unknown as RedisClient
			}
		})
		return { redis, connections, created }
	}

	test('sends one raw command on the command connection', async () => {
		const { redis, connections } = withOptions()
		expect(await redis.send('INCR', ['visits'])).toBe('OK')
		expect(connections[0]!.sent).toEqual([['INCR', ['visits']]])
	})

	test('fits createLuaScript as its send', async () => {
		const { redis, connections } = withOptions()
		await createLuaScript(redis.send, 'return 1')([], [])
		expect(connections[0]!.sent.map(([command]) => command)).toEqual([
			'SCRIPT',
			'EVALSHA'
		])
	})

	test('rejects with RedisUnavailableError after commandTimeoutMs', async () => {
		const { redis, connections } = withOptions({ commandTimeoutMs: 20 })
		redis.getClient()
		connections[0]!.reply = () => new Promise(() => {})

		const sent = redis.send('GET', ['key'])
		await expect(sent).rejects.toBeInstanceOf(RedisUnavailableError)
		await expect(sent).rejects.toThrow('Redis GET timed out after 20ms')
	})

	test('rejects an invalid commandTimeoutMs', () => {
		for (const commandTimeoutMs of [0, -1, Number.NaN, Infinity]) {
			expect(() => withOptions({ commandTimeoutMs })).toThrow(
				`commandTimeoutMs must be a positive finite number, got ${commandTimeoutMs}`
			)
		}
	})

	test('offlineQueue: false applies to the command connection only', async () => {
		const { redis, created } = withOptions({ offlineQueue: false })
		redis.getClient()
		await redis.subscribe('events', () => {})
		expect(created.map((options) => options.enableOfflineQueue)).toEqual([
			false,
			true
		])
	})

	test('offlineQueue defaults to true', () => {
		const { redis, created } = withOptions()
		redis.getClient()
		expect(created[0]!.enableOfflineQueue).toBe(true)
	})

	test('offlineQueue: false waits for the connection inside commandTimeoutMs', async () => {
		const { redis, connections } = withOptions({
			offlineQueue: false,
			commandTimeoutMs: 1_000,
			connected: false
		})

		const first = redis.send('GET', ['a'])
		const second = redis.send('GET', ['b'])
		await Bun.sleep(0)
		const connection = connections[0]!
		expect(connection.connectCalls).toBe(1)
		expect(connection.sent).toEqual([])

		connection.finishConnect()
		expect(await Promise.all([first, second])).toEqual(['OK', 'OK'])
		expect(connection.sent).toEqual([
			['GET', ['a']],
			['GET', ['b']]
		])
	})

	test('drops a command whose caller gave up before the connection opened', async () => {
		const { redis, connections } = withOptions({
			offlineQueue: false,
			commandTimeoutMs: 20,
			connected: false
		})

		await expect(redis.send('INCR', ['visits'])).rejects.toBeInstanceOf(
			RedisUnavailableError
		)
		connections[0]!.finishConnect()
		await Bun.sleep(0)
		expect(connections[0]!.sent).toEqual([])
	})

	test('a real client with nothing listening rejects within commandTimeoutMs', async () => {
		const redis = createManagedRedis({
			url: `redis://127.0.0.1:${closedPort()}`,
			onError: () => {},
			offlineQueue: false,
			commandTimeoutMs: 50
		})
		try {
			await expect(redis.send('GET', ['key'])).rejects.toThrow(
				'Redis GET timed out after 50ms'
			)
		} finally {
			redis.close()
		}
	})
})

describe('createManagedRedis failFastMs', () => {
	function hangingRedis() {
		const connection = fakeConnection()
		const redis = createManagedRedis({
			url: 'redis://test',
			onError: () => {},
			commandTimeoutMs: 20,
			failFastMs: 1_000,
			createClient: () => connection as unknown as RedisClient
		})
		connection.reply = () => new Promise(() => {})
		return { redis, connection }
	}

	test('after one timeout, commands fail at once until a PING probe answers', async () => {
		const { redis, connection } = hangingRedis()
		await expect(redis.send('INCR', ['key'])).rejects.toThrow('timed out')

		const startedAt = performance.now()
		const failed = redis.send('PUBLISH', ['channel', 'message'])
		await expect(failed).rejects.toBeInstanceOf(RedisUnavailableError)
		await expect(failed).rejects.toThrow(
			'Redis is not answering; PUBLISH was not sent'
		)
		expect(performance.now() - startedAt).toBeLessThan(10)
		expect(connection.sent.map(([command]) => command)).toEqual([
			'INCR',
			'PING'
		])

		// Further calls while the probe is out do not start another one.
		await expect(redis.send('GET', ['key'])).rejects.toThrow('not sent')
		expect(connection.sent).toHaveLength(2)

		// Redis answers again: the next probe ends failing fast.
		await Bun.sleep(30)
		connection.reply = async () => 'PONG'
		await expect(redis.send('GET', ['key'])).rejects.toThrow('not sent')
		await Bun.sleep(0)
		expect(await redis.send('GET', ['key'])).toBe('PONG')
	})

	test('stays off without failFastMs', async () => {
		const { redis, connections } = withDefaults()
		redis.getClient()
		connections[0]!.reply = () => new Promise(() => {})
		await expect(redis.send('INCR', ['key'])).rejects.toThrow('timed out')
		await expect(redis.send('GET', ['key'])).rejects.toThrow('timed out')
		expect(connections[0]!.sent.map(([command]) => command)).toEqual([
			'INCR',
			'GET'
		])
	})

	test('rejects an invalid failFastMs, or one without commandTimeoutMs', () => {
		for (const failFastMs of [0, -1, Number.NaN, Infinity]) {
			expect(() =>
				createManagedRedis({
					url: 'redis://test',
					commandTimeoutMs: 500,
					failFastMs
				})
			).toThrow(
				`failFastMs must be a positive finite number, got ${failFastMs}`
			)
		}
		expect(() =>
			createManagedRedis({ url: 'redis://test', failFastMs: 3_000 })
		).toThrow('failFastMs (3000) needs commandTimeoutMs')
	})

	test('a real client with nothing listening fails fast after the first timeout', async () => {
		const redis = createManagedRedis({
			url: `redis://127.0.0.1:${closedPort()}`,
			onError: () => {},
			offlineQueue: false,
			commandTimeoutMs: 50,
			failFastMs: 3_000
		})
		try {
			await expect(redis.send('INCR', ['key'])).rejects.toThrow('timed out')
			const startedAt = performance.now()
			await expect(redis.send('GET', ['key'])).rejects.toThrow('not sent')
			expect(performance.now() - startedAt).toBeLessThan(25)
		} finally {
			redis.close()
		}
	})
})

function withDefaults() {
	const connections: ReturnType<typeof fakeConnection>[] = []
	const redis = createManagedRedis({
		url: 'redis://test',
		onError: () => {},
		commandTimeoutMs: 20,
		createClient: () => {
			const connection = fakeConnection()
			connections.push(connection)
			return connection as unknown as RedisClient
		}
	})
	return { redis, connections }
}

/** A port nothing listens on: bound once, then released. */
function closedPort() {
	const server = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: { data() {} }
	})
	const { port } = server
	server.stop(true)
	return port
}

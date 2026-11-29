import type { RedisClient, RedisOptions } from 'bun'
import { type RedisSend, RedisUnavailableError } from './lua-script'

export type RedisRole = 'client' | 'subscriber'

/** Where a failure happened. Narrow on `stage` to read the `channel`. */
export type RedisErrorContext =
	| {
			readonly role: 'client'
			readonly stage: 'close'
			readonly channel?: undefined
	  }
	| {
			readonly role: 'subscriber'
			readonly stage: 'close'
			readonly channel?: undefined
	  }
	| {
			readonly role: 'subscriber'
			readonly stage: 'subscribe' | 'resubscribe' | 'unsubscribe' | 'handler'
			readonly channel: string
	  }

export type ManagedRedisOptions = {
	/** Read when a connection is created, so a secret store can resolve it lazily. */
	url: string | (() => string)
	/** Every failure, for logging, metrics and error tracking. Defaults to `console.error`. */
	onError?: ((error: unknown, context: RedisErrorContext) => void) | undefined
	/** Builds each connection. Defaults to `new Bun.RedisClient(url, options)`. */
	createClient?:
		| ((url: string, options: RedisOptions) => RedisClient)
		| undefined
	/**
	 * Bounds `send()`: it rejects with `RedisUnavailableError` after this many
	 * ms, connecting included. Unbounded when omitted.
	 */
	commandTimeoutMs?: number | undefined
	/**
	 * After a `send()` times out, later sends reject at once with
	 * `RedisUnavailableError` for this many ms, so a request pays the timeout
	 * once per outage rather than once per command. One `PING` at a time checks
	 * whether Redis answers again and ends the wait early. Needs
	 * `commandTimeoutMs`. Off when omitted.
	 */
	failFastMs?: number | undefined
	/**
	 * Queue commands on the command connection while it is offline. Default
	 * `true`. The subscriber connection always queues. With `false` and
	 * `commandTimeoutMs`, `send()` waits for the connection inside its budget
	 * and never sends a command whose caller already timed out.
	 */
	offlineQueue?: boolean | undefined
}

export type RedisMessageHandler = (message: string, channel: string) => void

export type ManagedRedis = {
	/**
	 * The shared command connection, created on first use. Calls on it are not
	 * bounded by `commandTimeoutMs`; use `send` for that.
	 */
	getClient(): RedisClient
	/**
	 * One raw command on the command connection, bounded by `commandTimeoutMs`
	 * when set. Fits `createLuaScript` and `createRedisConcurrencyLimit` as is.
	 */
	send: RedisSend
	/**
	 * Subscribes `handler` to `channel` on the shared subscriber connection.
	 * Channels are ref-counted: Redis sees one `SUBSCRIBE` however many handlers
	 * share it, and the returned function unsubscribes when the last one leaves.
	 */
	subscribe(
		channel: string,
		handler: RedisMessageHandler
	): Promise<() => Promise<void>>
	isConnected(): boolean
	getStats(): {
		channelCount: number
		channels: string[]
		isConnected: boolean
		isSubscriberConnected: boolean
	}
	/** Closes both connections. Errors from the shutdown itself are not reported. */
	close(): void
}

/**
 * Reconnect effectively forever. Bun caps its backoff at about 2s, so a large
 * budget keeps a long-lived server reconnecting through extended outages
 * (Bun's default of 10 gives up after about 20s). Transient drops re-fire
 * `onconnect`, which resubscribes channels; `onclose` only fires on a
 * permanent close or an explicit `close()`.
 */
const CONNECTION_OPTIONS: RedisOptions = {
	autoReconnect: true,
	maxRetries: 1_000_000_000,
	enableOfflineQueue: true
}

function defaultCreateClient(url: string, options: RedisOptions) {
	return new Bun.RedisClient(url, options)
}

function defaultOnError(error: unknown, context: RedisErrorContext) {
	const channel = context.channel ? ` (${context.channel})` : ''
	console.error(
		`Redis ${context.role} ${context.stage} failed${channel}`,
		error
	)
}

/**
 * A command connection plus one shared subscriber connection for a Bun
 * server. Both reconnect on their own, and subscriptions come back after a
 * reconnect.
 *
 * @example
 * export const redis = createManagedRedis({
 *   url: () => getSecret('REDIS_URL'),
 *   onError: (error, context) => captureException(error, 'redis', context)
 * })
 * await redis.getClient().set('key', 'value')
 * await redis.send('INCR', ['visits'])
 * const unsubscribe = await redis.subscribe('events', (message) => handle(message))
 */
export function createManagedRedis(options: ManagedRedisOptions): ManagedRedis {
	const { commandTimeoutMs, failFastMs } = options
	for (const [name, value] of [
		['commandTimeoutMs', commandTimeoutMs],
		['failFastMs', failFastMs]
	] as const) {
		if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
			throw new Error(`${name} must be a positive finite number, got ${value}`)
		}
	}
	if (failFastMs !== undefined && commandTimeoutMs === undefined) {
		throw new Error(
			`failFastMs (${failFastMs}) needs commandTimeoutMs, since only a timed-out send starts failing fast`
		)
	}
	const offlineQueue = options.offlineQueue ?? true
	const clientOptions: RedisOptions = {
		...CONNECTION_OPTIONS,
		enableOfflineQueue: offlineQueue
	}
	const createClient = options.createClient ?? defaultCreateClient
	const report = options.onError ?? defaultOnError
	const url = () =>
		typeof options.url === 'function' ? options.url() : options.url

	type HandlerEntry = { handler: RedisMessageHandler }
	const EMPTY_HANDLERS: readonly HandlerEntry[] = []

	let client: RedisClient | null = null
	let connecting: { connection: RedisClient; promise: Promise<void> } | null =
		null
	let subscriber: RedisClient | null = null
	const handlers = new Map<string, Set<HandlerEntry>>()
	const handlerSnapshots = new Map<string, readonly HandlerEntry[]>()
	const listeners = new Map<string, RedisMessageHandler>()
	const subscribing = new Map<
		string,
		{ connection: RedisClient; promise: Promise<unknown> }
	>()

	function snapshotFor(channel: string) {
		let snapshot = handlerSnapshots.get(channel)
		if (!snapshot) {
			const entries = handlers.get(channel)
			if (!entries) return EMPTY_HANDLERS
			snapshot = [...entries]
			handlerSnapshots.set(channel, snapshot)
		}
		return snapshot
	}

	function listenerFor(channel: string) {
		let listener = listeners.get(channel)
		if (!listener) {
			listener = (message, messageChannel) => {
				if (messageChannel !== channel) return

				// Snapshot is invalidated on subscribe/unsubscribe, so fan-out is safe
				// if a handler unsubscribes mid-loop without allocating per message.
				for (const entry of snapshotFor(channel)) {
					try {
						const result: unknown = entry.handler(message, channel)
						if (
							result &&
							typeof (result as PromiseLike<unknown>).then === 'function'
						) {
							void (result as PromiseLike<unknown>).then(undefined, (error) => {
								report(error, {
									role: 'subscriber',
									stage: 'handler',
									channel
								})
							})
						}
					} catch (error) {
						report(error, { role: 'subscriber', stage: 'handler', channel })
					}
				}
			}
			listeners.set(channel, listener)
		}
		return listener
	}

	async function resubscribe(connection: RedisClient) {
		await Promise.allSettled(
			[...handlers.keys()].map(async (channel) => {
				if (subscriber !== connection) return
				if (!handlers.has(channel)) return
				if (subscribing.get(channel)?.connection === connection) return
				const listener = listenerFor(channel)
				try {
					await connection.subscribe(channel, listener)
				} catch (error) {
					if (subscriber !== connection) return
					report(error, { role: 'subscriber', stage: 'resubscribe', channel })
					return
				}
				if (subscriber !== connection) return
				if (!handlers.has(channel)) {
					try {
						await connection.unsubscribe(channel, listener)
					} catch (error) {
						if (subscriber !== connection) return
						report(error, {
							role: 'subscriber',
							stage: 'unsubscribe',
							channel
						})
					}
				}
			})
		)
	}

	function getSubscriber(resubscribeOnFirstConnect = false) {
		if (subscriber) return subscriber
		const connection = createClient(url(), CONNECTION_OPTIONS)
		// A brand-new connection created by `subscribe()` starts disconnected and
		// already queued its initial SUBSCRIBE commands, so skip the first onconnect.
		let hasConnected =
			resubscribeOnFirstConnect || connection.connected === true
		connection.onconnect = () => {
			if (subscriber !== connection) return
			if (!hasConnected) {
				hasConnected = true
				return
			}
			void resubscribe(connection)
		}
		// close() detaches the connection first, so a deliberate close (which Bun
		// still reports as an error) returns here without being reported.
		connection.onclose = (error) => {
			if (subscriber !== connection) return
			subscriber = null
			listeners.clear()
			const inFlightOnClosed = new Set<string>()
			for (const [channel, pending] of subscribing) {
				if (pending.connection === connection) inFlightOnClosed.add(channel)
			}
			subscribing.clear()
			report(error ?? new Error('Redis subscriber connection closed'), {
				role: 'subscriber',
				stage: 'close'
			})
			// A fresh connection resubscribes any already-established channels on connect.
			const hasEstablishedChannel = [...handlers.keys()].some(
				(channel) => !inFlightOnClosed.has(channel)
			)
			if (hasEstablishedChannel && !subscriber) getSubscriber(true)
		}
		subscriber = connection
		return connection
	}

	function getClient() {
		if (client) return client
		const connection = createClient(url(), clientOptions)
		connection.onclose = (error) => {
			if (client !== connection) return
			// Drop the dead reference so the next call builds a fresh client.
			client = null
			connecting = null
			report(error ?? new Error('Redis client connection closed'), {
				role: 'client',
				stage: 'close'
			})
		}
		client = connection
		return connection
	}

	/** One `connect()` per connection, shared by every command waiting on it. */
	function connected(connection: RedisClient) {
		if (connecting?.connection !== connection) {
			const promise = connection.connect().finally(() => {
				if (connecting?.promise === promise) connecting = null
			})
			connecting = { connection, promise }
		}
		return connecting.promise
	}

	/** Until when `send` fails at once; 0 while Redis answers. */
	let failingFastUntil = 0
	let probing = false

	/** Pings Redis, one probe at a time; an answer ends failing fast. */
	async function probe(timeoutMs: number) {
		if (probing) return
		probing = true
		try {
			await sendWithin('PING', [], timeoutMs)
			failingFastUntil = 0
		} catch {
			// Still down: the timeout already extended the wait.
		} finally {
			probing = false
		}
	}

	// Without the offline queue Bun rejects a command at once while the
	// connection is closed, a fresh one included, so wait for it here.
	const waitsForConnection = !offlineQueue && commandTimeoutMs !== undefined

	async function sendWithin(
		command: string,
		args: string[],
		timeoutMs: number
	) {
		let expired = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				expired = true
				if (failFastMs !== undefined) failingFastUntil = Date.now() + failFastMs
				reject(
					new RedisUnavailableError(
						`Redis ${command} timed out after ${timeoutMs}ms`
					)
				)
			}, timeoutMs)
		})
		const run = async () => {
			const connection = getClient()
			if (waitsForConnection && !connection.connected)
				await connected(connection)
			// The caller already gave up, so a late command would only do stale work.
			if (expired) return undefined
			return connection.send(command, args)
		}
		try {
			return await Promise.race([run(), timeout])
		} finally {
			clearTimeout(timer)
		}
	}

	const send: RedisSend = async (command, args) => {
		if (commandTimeoutMs === undefined) return getClient().send(command, args)
		if (Date.now() < failingFastUntil) {
			void probe(commandTimeoutMs)
			throw new RedisUnavailableError(
				`Redis is not answering; ${command} was not sent`
			)
		}
		return sendWithin(command, args, commandTimeoutMs)
	}

	async function subscribe(channel: string, handler: RedisMessageHandler) {
		// A fresh object per call, so subscribing the same function twice counts twice.
		const entry: HandlerEntry = { handler }
		let entries = handlers.get(channel)
		if (!entries) {
			entries = new Set()
			handlers.set(channel, entries)
		}
		entries.add(entry)
		handlerSnapshots.delete(channel)

		// Callers that arrive while a SUBSCRIBE is in flight share its promise; only the first sends one.
		let pending = subscribing.get(channel)
		const first = !pending && (entries.size === 1 || subscriber === null)
		let connection: RedisClient | null = pending?.connection ?? null

		try {
			if (first) {
				connection = getSubscriber()
				const promise = connection.subscribe(channel, listenerFor(channel))
				pending = { connection, promise }
				subscribing.set(channel, pending)
				// The awaiting caller below handles a rejection; this chain only clears the in-flight entry.
				void promise
					.catch(() => {})
					.finally(() => {
						if (subscribing.get(channel) === pending)
							subscribing.delete(channel)
					})
			}
			await pending?.promise
		} catch (error) {
			entries.delete(entry)
			handlerSnapshots.delete(channel)
			if (entries.size === 0 && handlers.get(channel) === entries) {
				handlers.delete(channel)
				listeners.delete(channel)
			}
			if (first && (connection === null || subscriber === connection))
				report(error, { role: 'subscriber', stage: 'subscribe', channel })
			throw error
		}

		let left = false
		return async () => {
			if (left) return
			left = true

			const current = handlers.get(channel)
			if (!current?.delete(entry)) return
			handlerSnapshots.delete(channel)

			// Other handlers still listen to the channel, so it stays subscribed.
			if (current.size > 0) return

			handlers.delete(channel)
			const listener = listeners.get(channel)
			listeners.delete(channel)
			const activeConnection = subscriber
			try {
				if (listener) await activeConnection?.unsubscribe(channel, listener)
			} catch (error) {
				// close() rejects in-flight commands; once this connection is no
				// longer current the channel is already gone.
				if (subscriber !== activeConnection) return
				report(error, { role: 'subscriber', stage: 'unsubscribe', channel })
			}
		}
	}

	function close() {
		const connections = [client, subscriber]
		client = null
		connecting = null
		failingFastUntil = 0
		subscriber = null
		handlers.clear()
		handlerSnapshots.clear()
		listeners.clear()
		subscribing.clear()
		for (const connection of connections) {
			try {
				connection?.close()
			} catch {
				// Already closed.
			}
		}
	}

	return {
		getClient,
		send,
		subscribe,
		isConnected: () => client?.connected === true,
		getStats: () => ({
			channelCount: handlers.size,
			channels: [...handlers.keys()],
			isConnected: client?.connected === true,
			isSubscriberConnected: subscriber?.connected === true
		}),
		close
	}
}

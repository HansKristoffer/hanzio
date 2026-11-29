---
description: Bun Redis client that reconnects and shares subscriptions, plus a fleet-wide concurrency limiter built on Lua scripts.
---

# hanzio/redis

For Bun servers. The client wraps `Bun.RedisClient`; the limiter takes any
`send(command, args)` function, so it also works with other clients.

```ts
import {
	createLuaScript,
	createManagedRedis,
	createRedisConcurrencyLimit,
	RedisUnavailableError
} from 'hanzio/redis'
```

## Managed client

```ts
export const redis = createManagedRedis({
	url: () => getSecret('REDIS_URL'),
	onError: (error, { role, stage, channel }) => {
		// A connection Bun closed for good; close() on shutdown is not reported.
		if (stage === 'close') redisClosedTotal.inc({ role })
		captureException(error, 'redis', { role, stage, channel })
	}
})

await redis.getClient().set('key', 'value')

const unsubscribe = await redis.subscribe('orders', (message, channel) => {
	handle(JSON.parse(message))
})
await unsubscribe()

redis.getStats() // { channelCount, channels, isConnected, isSubscriberConnected }
redis.close() // on shutdown
```

- `getClient()` returns one shared command connection. Both connections retry
  forever (Bun gives up after about 20 seconds by default). If Bun closes one
  permanently, the next call builds a new one.
- By default a command sent while Redis is down is queued until the connection
  comes back. On a request path that means the request waits for the whole
  outage. There, turn the queue off and bound each command with `send`:

  ```ts
  export const redis = createManagedRedis({
  	url: () => getSecret('REDIS_URL'),
  	offlineQueue: false,
  	commandTimeoutMs: 500,
  	failFastMs: 3_000
  })

  // Rejects with RedisUnavailableError after 500ms, connecting included.
  const cached = await redis.send('GET', [`session:${id}`])
  ```

  `send` waits for the connection inside that budget, so the first command
  after startup or a reconnect does not fail at once, and a command that timed
  out before the connection opened is never sent. With `failFastMs`, one
  timeout makes the following sends reject at once for that long, so a request
  pays the timeout once per outage, while a background `PING` ends the wait as
  soon as Redis answers. `offlineQueue` applies to the
  command connection only; the subscriber keeps its queue. `commandTimeoutMs`
  bounds `send` only: a call on `getClient()` fails at once while the
  connection is closed.
- `subscribe` shares one Redis `SUBSCRIBE` per channel, however many handlers
  listen. The channel is unsubscribed when its last handler leaves. After a
  reconnect, or a replaced subscriber connection, every channel is subscribed
  again. A failed `SUBSCRIBE` rejects and leaves nothing behind.
- `onError` receives every failure: a connection that closed unexpectedly
  (`stage: 'close'`), a failed subscribe, resubscribe or unsubscribe, and a
  handler that threw or rejected. Every stage but `close` comes from the
  subscriber and carries its `channel`, so checking `stage` narrows
  `channel` to a string. It defaults to `console.error`. It is not
  throttled, so throttle error tracking yourself if a Redis outage would flood
  it.
- `close()` closes both connections. Errors caused by the close itself, such as
  an in-flight unsubscribe rejected with "Connection closed", are not reported.
- `createClient(url, options)` replaces `new Bun.RedisClient(url, options)`,
  for example in tests.

## Concurrency limiter

`createRedisConcurrencyLimit` is a semaphore shared by every process: at most
`max` callbacks run at once for `key`.

```ts
const withOpenAiSlot = createRedisConcurrencyLimit({
	key: 'openai',
	max: 20,
	slotTtlMs: 30_000,
	maxStartsPerSecond: 10, // optional: also cap starts in a sliding 1s window
	send: redis.send
})

const reply = await withOpenAiSlot(() => openai.chat(request), signal)

// After a 429 with Retry-After, pause every process together:
await withOpenAiSlot.tripCooldown(retryAfterMs)
```

- Redis owns the clock (`TIME`), so drifting pod clocks cannot evict a slot
  that is still held.
- A held slot is renewed for as long as the callback runs. `slotTtlMs` is how
  quickly a crashed process's slots free themselves, not a time limit.
- Waiters in one process queue locally and are granted in one batched script
  call, so Redis traffic follows the cap, not the number of waiters.
- If Redis has been unreachable for `failOpenAfterMs` (15s) the limiter runs
  callbacks uncapped, and later calls skip Redis until a background probe sees
  it again. Commands time out after `commandTimeoutMs` (3s).
- Aborting `signal` stops waiting; a slot granted at the same moment is
  released.
- Keys use a hash tag (`{key}:inflight`), so the scripts work on Redis Cluster.

Metrics and logs are hooks:

```ts
const withLimit = createRedisConcurrencyLimit({
	...options,
	logger, // logger.warn(message, { key, error }), throttled; defaults to console
	metricLabel: 'openai', // defaults to key
	onWait: (stage, label) => {
		const timer = waitHistogram.startTimer({ pool: label, stage })
		return () => timer.stop()
	},
	onQueueDepth: (queueDepth, label) => queueDepthGauge.register(label, queueDepth)
})
```

A limiter created per tenant or per host should share one `metricLabel`, not
default to its key, and must be `dispose()`d when discarded. `dispose()` runs
the function `onQueueDepth` returned, so the gauge stops reading the limiter.

## Lua scripts

`createLuaScript(send, source, parse?)` sends a script by SHA (`EVALSHA`) and
falls back to `EVAL` when Redis has forgotten it after a restart or
`SCRIPT FLUSH`. `send` can be `redis.send`, and `parse` turns the raw Redis
reply into a typed value.

```ts
const increment = createLuaScript(
	redis.send,
	`return redis.call('INCRBY', KEYS[1], ARGV[1])`,
	Number
)
await increment(['counter'], ['2']) // number
```

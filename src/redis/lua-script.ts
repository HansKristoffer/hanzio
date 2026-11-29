/** One raw Redis command, e.g. `redis.send` from `createManagedRedis`. */
export type RedisSend = (command: string, args: string[]) => Promise<unknown>

/** A Redis command that did not answer within its timeout. */
export class RedisUnavailableError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'RedisUnavailableError'
	}
}

/** `send` that rejects with `RedisUnavailableError` after `timeoutMs`. */
export function withCommandTimeout(
	send: RedisSend,
	timeoutMs: number
): RedisSend {
	return async (command, args) => {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				send(command, args),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new RedisUnavailableError(
									`Redis ${command} timed out after ${timeoutMs}ms`
								)
							),
						timeoutMs
					)
				})
			])
		} finally {
			if (timer) clearTimeout(timer)
		}
	}
}

function isNoScriptError(error: unknown) {
	if (typeof error === 'string') return error.includes('NOSCRIPT')
	if (error instanceof Error) return error.message.includes('NOSCRIPT')
	if (
		typeof error === 'object' &&
		error !== null &&
		'message' in error &&
		typeof (error as { message: unknown }).message === 'string'
	) {
		return (error as { message: string }).message.includes('NOSCRIPT')
	}
	return false
}

/**
 * Ship a Lua script by SHA instead of resending its source on every call.
 *
 * Redis forgets its script cache on restart and on `SCRIPT FLUSH`, so a
 * `NOSCRIPT` reply falls back to an inline `EVAL`, which repopulates Redis'
 * cache under the same SHA without another `SCRIPT LOAD` round trip.
 *
 * The digest is cached per instance rather than per module so each limiter -
 * and each test fake - owns its own cache.
 */
export function createLuaScript<TResult = unknown>(
	send: RedisSend,
	source: string,
	parse?: ((reply: unknown) => TResult) | undefined
): (keys: readonly string[], args?: readonly string[]) => Promise<TResult> {
	let sha: string | null = null
	let loading: Promise<string> | null = null

	function load() {
		loading ??= send('SCRIPT', ['LOAD', source])
			.then(String)
			.finally(() => {
				loading = null
			})
		return loading
	}

	return async function evalScript(
		keys: readonly string[],
		args: readonly string[] = []
	): Promise<TResult> {
		// Both EVAL and EVALSHA take the key count, then the keys, then the arguments.
		sha ??= await load()
		const keyCount = String(keys.length)
		let reply: unknown
		try {
			reply = await send('EVALSHA', [sha, keyCount, ...keys, ...args])
		} catch (error) {
			if (!isNoScriptError(error)) throw error
			// EVAL repopulates Redis' cache under the same SHA, so keep `sha`.
			reply = await send('EVAL', [source, keyCount, ...keys, ...args])
		}
		return parse ? parse(reply) : (reply as TResult)
	}
}

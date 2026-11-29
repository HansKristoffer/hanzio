type Timer = ReturnType<typeof setTimeout>

function assertNonNegativeFinite(name: string, value: number): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(
			`${name} must be a non-negative finite number, got ${value}`
		)
	}
}

export type Debounced<A extends unknown[]> = ((...args: A) => void) & {
	/** Drops the pending call. */
	cancel(): void
	/** Runs the pending call now, if any. */
	flush(): void
	/** True while a trailing call is waiting. */
	pending(): boolean
}

/**
 * Calls `fn` with the latest args once calls stop for `waitMs` (trailing).
 * `leading` also calls on the first call of a burst; `maxWaitMs` forces a
 * call at least that often during a continuous burst.
 */
export function debounce<A extends unknown[]>(
	fn: (...args: A) => void,
	waitMs: number,
	options: {
		leading?: boolean | undefined
		maxWaitMs?: number | undefined
	} = {}
): Debounced<A> {
	assertNonNegativeFinite('waitMs', waitMs)
	const { leading = false, maxWaitMs } = options
	if (maxWaitMs !== undefined) {
		assertNonNegativeFinite('maxWaitMs', maxWaitMs)
	}

	let timer: Timer | undefined
	let maxTimer: Timer | undefined
	let lastArgs: A | undefined

	const cancel = () => {
		clearTimeout(timer)
		clearTimeout(maxTimer)
		timer = maxTimer = lastArgs = undefined
	}
	const onWaitEnd = () => {
		const args = lastArgs
		cancel()
		if (args) fn(...args)
	}
	const onMaxWait = () => {
		maxTimer = undefined
		const args = lastArgs
		if (!args) return
		lastArgs = undefined
		clearTimeout(timer)
		timer = setTimeout(onWaitEnd, waitMs)
		fn(...args)
	}
	const flush = () => {
		const args = lastArgs
		if (!args) return
		cancel()
		fn(...args)
	}

	const debounced = (...args: A) => {
		const idle = timer === undefined
		clearTimeout(timer)
		timer = setTimeout(onWaitEnd, waitMs)
		if (maxWaitMs !== undefined && maxTimer === undefined) {
			maxTimer = setTimeout(onMaxWait, maxWaitMs)
		}
		if (idle && leading) fn(...args)
		else lastArgs = args
	}

	return Object.assign(debounced, {
		cancel,
		flush,
		pending: () => lastArgs !== undefined
	})
}

/**
 * One independent trailing debounce per key. `cancel`/`flush` without a key
 * apply to every pending key.
 */
export function keyedDebounce<K, A extends unknown[]>(
	fn: (key: K, ...args: A) => void,
	waitMs: number
): {
	call(key: K, ...args: A): void
	cancel(key?: K): void
	flush(key?: K): void
} {
	assertNonNegativeFinite('waitMs', waitMs)
	const byKey = new Map<K, Debounced<A>>()
	const each = (key: K | undefined, action: (d: Debounced<A>) => void) => {
		const targets = key === undefined ? [...byKey.values()] : [byKey.get(key)]
		for (const debounced of targets) if (debounced) action(debounced)
	}

	return {
		call(key, ...args) {
			let debounced = byKey.get(key)
			if (!debounced) {
				debounced = debounce((...latest: A) => {
					byKey.delete(key)
					fn(key, ...latest)
				}, waitMs)
				byKey.set(key, debounced)
			}
			debounced(...args)
		},
		cancel(key) {
			each(key, (debounced) => debounced.cancel())
			if (key === undefined) byKey.clear()
			else byKey.delete(key)
		},
		flush(key) {
			each(key, (debounced) => debounced.flush())
		}
	}
}

/**
 * Calls `fn` immediately, then at most once per `intervalMs`. With `trailing`
 * (default), the last call made during an interval runs when it ends.
 */
export function throttle<A extends unknown[]>(
	fn: (...args: A) => void,
	intervalMs: number,
	options: { trailing?: boolean | undefined } = {}
): ((...args: A) => void) & { cancel(): void } {
	assertNonNegativeFinite('intervalMs', intervalMs)
	const { trailing = true } = options
	let timer: Timer | undefined
	let trailingArgs: A | undefined

	const invoke = (args: A) => {
		timer = setTimeout(() => {
			timer = undefined
			const next = trailingArgs
			trailingArgs = undefined
			if (next) invoke(next)
		}, intervalMs)
		fn(...args)
	}

	const throttled = (...args: A) => {
		if (timer === undefined) invoke(args)
		else if (trailing) trailingArgs = args
	}

	return Object.assign(throttled, {
		cancel: () => {
			clearTimeout(timer)
			timer = trailingArgs = undefined
		}
	})
}

/** Calls `fn` on the first successful call only; later calls return that result. */
export function once<A extends unknown[], R>(
	fn: (...args: A) => R
): (...args: A) => R {
	let called = false
	let result: R
	let target: ((...args: A) => R) | undefined = fn
	return (...args) => {
		if (!called) {
			result = target!(...args)
			called = true
			target = undefined
		}
		return result
	}
}

export type HeartbeatOptions<TTimer = unknown> = {
	/** Called on the first activity, then at most once per `intervalMs`. */
	send: () => void
	/** Called once when an active heartbeat stops (idle or `stop()`). */
	onStop?: (() => void) | undefined
	intervalMs: number
	/** Stop after this long without `activity()`. */
	idleMs: number
	now?: (() => number) | undefined
	setTimeout?: ((callback: () => void, ms: number) => TTimer) | undefined
	clearTimeout?: ((timer: TTimer) => void) | undefined
}

/**
 * Turns bursts of activity into heartbeats (e.g. "is typing" signals): sends
 * immediately on the first activity, then at most once per `intervalMs` while
 * activity continues, and stops after `idleMs` without activity.
 */
export function createHeartbeat<TTimer = unknown>(
	options: HeartbeatOptions<TTimer>
): {
	/** Report activity. */
	activity(): void
	/** Stop now; calls `onStop` if active. Safe to call repeatedly. */
	stop(): void
} {
	assertNonNegativeFinite('intervalMs', options.intervalMs)
	assertNonNegativeFinite('idleMs', options.idleMs)
	const { send, onStop, intervalMs, idleMs, now = Date.now } = options
	const schedule: (callback: () => void, ms: number) => TTimer =
		options.setTimeout ??
		((callback, ms) => setTimeout(callback, ms) as unknown as TTimer)
	const unschedule: (timer: TTimer) => void =
		options.clearTimeout ?? ((timer) => clearTimeout(timer as unknown as Timer))

	let active = false
	let lastSentAt = 0
	let idleTimer: TTimer | undefined

	const stop = () => {
		if (idleTimer !== undefined) unschedule(idleTimer)
		idleTimer = undefined
		if (!active) return
		active = false
		onStop?.()
	}

	return {
		activity() {
			const time = now()
			if (!active || time - lastSentAt >= intervalMs) {
				const wasActive = active
				const prevLastSentAt = lastSentAt
				active = true
				lastSentAt = time
				try {
					send()
				} catch (error) {
					if (!wasActive) {
						active = false
						lastSentAt = prevLastSentAt
						if (idleTimer !== undefined) {
							unschedule(idleTimer)
							idleTimer = undefined
						}
					}
					throw error
				}
				if (!active) return
			}
			if (idleTimer !== undefined) unschedule(idleTimer)
			idleTimer = schedule(stop, idleMs)
		},
		stop
	}
}

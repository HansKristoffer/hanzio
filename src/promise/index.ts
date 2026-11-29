const noop = () => {}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'then' in value &&
		typeof value.then === 'function'
	)
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	;(timer as { unref?: () => void }).unref?.()
}

export type BackgroundPromiseOptions = {
	onError?: ((error: unknown) => void) | undefined
	onSuccess?: (() => void) | undefined
	scheduler?: ((callback: () => void) => void) | undefined
}

export type Success<T> = {
	ok: true
	data: T
	error: null
}

export type Failure<E> = {
	ok: false
	data: null
	error: E
}

export type Result<T, E = Error> = Success<T> | Failure<E>

export function ok<T>(data: T): Success<T> {
	return { ok: true, data, error: null }
}

export function err<E>(error: E): Failure<E> {
	return { ok: false, data: null, error }
}

export function isSuccess<T, E>(result: Result<T, E>): result is Success<T> {
	return result.ok
}

export function isFailure<T, E>(result: Result<T, E>): result is Failure<E> {
	return !result.ok
}

export function unwrapResult<T, E>(result: Result<T, E>): T {
	if (result.ok) return result.data
	throw result.error
}

export function backgroundPromise<T>(
	promiseFactory: () => Promise<T>,
	options: BackgroundPromiseOptions = {}
): void {
	const run = () => {
		// The executor calls the factory now and turns a sync throw into a rejection.
		new Promise<T>((resolve) => resolve(promiseFactory()))
			.then(() => options.onSuccess?.())
			.catch((error: unknown) => options.onError?.(error))
	}

	if (options.scheduler) {
		options.scheduler(run)
		return
	}

	run()
}

export function backgroundPromiseSync<T>(
	promiseFactory: () => Promise<T>,
	options: BackgroundPromiseOptions = {}
): void {
	backgroundPromise(promiseFactory, {
		...options,
		scheduler: options.scheduler ?? queueMicrotask
	})
}

/**
 * Sleeps: resolves after `ms`, or rejects with `signal.reason` if the signal
 * aborts first. A negative `ms` resolves right away, so `deadline - now` needs
 * no clamp. NaN and infinite `ms` reject with a `RangeError`. To give up on
 * slow work instead of waiting, use `withTimeout`.
 *
 * @example
 * await promiseTimeout(deadline - Date.now(), { signal })
 */
export function promiseTimeout(
	ms: number,
	options: { signal?: AbortSignal | undefined } = {}
): Promise<void> {
	if (!Number.isFinite(ms)) {
		return Promise.reject(new RangeError(`ms must be finite, got ${ms}`))
	}
	const { signal } = options
	if (!signal) {
		return new Promise((resolve) => {
			setTimeout(resolve, ms)
		})
	}
	if (signal.aborted) {
		return Promise.reject(signal.reason)
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

/**
 * Accepts a promise or a function; sync throws inside the function are
 * captured too. The error is `unknown` because anything can be thrown; pass
 * `E` (`tryCatch<User, ApiError>(...)`) only when you know what rejects.
 */
export async function tryCatch<T, E = unknown>(
	input: PromiseLike<T> | (() => T | PromiseLike<T>)
): Promise<Result<T, E>> {
	try {
		return ok(await (typeof input === 'function' ? input() : input))
	} catch (error) {
		return err(error as E)
	}
}

export class PromiseTimeoutError extends Error {
	readonly timeoutMs: number

	constructor(timeoutMs: number, message?: string) {
		super(message ?? `Promise timed out after ${timeoutMs}ms`)
		this.name = 'PromiseTimeoutError'
		this.timeoutMs = timeoutMs
	}
}

/**
 * A deadline: settles like `input`, but rejects with `PromiseTimeoutError`
 * after `ms`, or with `signal.reason` when the signal aborts. To just wait,
 * use `promiseTimeout`. Pass a function to receive a signal that aborts on
 * timeout, so the underlying work can stop too.
 */
export async function withTimeout<T>(
	input: PromiseLike<T> | ((signal: AbortSignal) => T | PromiseLike<T>),
	ms: number,
	options: {
		signal?: AbortSignal | undefined
		message?: string | undefined
	} = {}
): Promise<T> {
	const { signal, message } = options
	const isFactory = typeof input === 'function'

	if (!Number.isFinite(ms) || ms < 0) {
		if (!isFactory) void Promise.resolve(input).catch(noop)
		throw new RangeError(
			`Timeout must be a non-negative finite number, got ${ms}`
		)
	}

	if (signal?.aborted) {
		if (!isFactory) void Promise.resolve(input).catch(noop)
		throw signal.reason
	}

	if (!isFactory) {
		let timer: ReturnType<typeof setTimeout> | undefined
		let onAbort: (() => void) | undefined
		const racer = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new PromiseTimeoutError(ms, message))
			}, ms)
			if (signal) {
				onAbort = () => reject(signal.reason)
				signal.addEventListener('abort', onAbort, { once: true })
			}
		})
		try {
			return await Promise.race([input, racer])
		} finally {
			clearTimeout(timer)
			if (signal && onAbort) signal.removeEventListener('abort', onAbort)
		}
	}

	const controller = new AbortController()
	const onAbort = () => controller.abort(signal!.reason)
	signal?.addEventListener('abort', onAbort, { once: true })

	const timer = setTimeout(
		() => controller.abort(new PromiseTimeoutError(ms, message)),
		ms
	)
	let rejectOnAbort: () => void = noop

	try {
		const result = input(controller.signal)
		if (controller.signal.aborted) {
			if (isPromiseLike(result)) void Promise.resolve(result).catch(noop)
			throw controller.signal.reason
		}
		if (!isPromiseLike(result)) return result

		const aborted = new Promise<never>((_, reject) => {
			rejectOnAbort = () => reject(controller.signal.reason)
			controller.signal.addEventListener('abort', rejectOnAbort, { once: true })
		})
		return await Promise.race([result, aborted])
	} finally {
		clearTimeout(timer)
		signal?.removeEventListener('abort', onAbort)
		controller.signal.removeEventListener('abort', rejectOnAbort)
	}
}

export type BackoffOptions = {
	/** Delay for the first retry (default 300ms). */
	baseMs?: number | undefined
	/** Upper bound for any delay (default 30s). */
	maxMs?: number | undefined
	/**
	 * `true`/`'full'`: random delay in [0, computed] (default).
	 * `'partial'`: computed plus 0–`jitterRatio` extra (may exceed `maxMs`).
	 */
	jitter?: boolean | 'full' | 'partial' | undefined
	/** Max extra fraction for `'partial'` jitter (default 0.25). */
	jitterRatio?: number | undefined
	/** Source of randomness in [0, 1) (default `Math.random`). */
	random?: (() => number) | undefined
}

/** Exponential backoff delay for a 1-based retry attempt. */
export function exponentialBackoff(
	attempt: number,
	options: BackoffOptions = {}
): number {
	const {
		baseMs = 300,
		maxMs = 30_000,
		jitter = true,
		jitterRatio = 0.25,
		random = Math.random
	} = options
	if (baseMs === 0) return 0
	const delay = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1))

	if (jitter === 'partial') {
		return Math.round(delay * (1 + jitterRatio * random()))
	}
	return jitter ? Math.round(random() * delay) : delay
}

export type RetryOptions = {
	/** Retries after the first attempt (default 3). */
	retries?: number | undefined
	/** Delay before retry `attempt` (1-based). Default: `exponentialBackoff`. */
	delayMs?: number | ((attempt: number, error: unknown) => number) | undefined
	/** Return false to stop retrying and rethrow (`attempt` is 1-based; default: always retry). */
	shouldRetry?: ((error: unknown, attempt: number) => boolean) | undefined
	/** Called before waiting for retry `attempt` (1-based). */
	onRetry?:
		| ((error: unknown, attempt: number, delayMs: number) => void)
		| undefined
	signal?: AbortSignal | undefined
}

/**
 * Calls `fn` and retries on failure. `fn` receives a 0-based `attempt`
 * (`0` on the initial call, `1` on the first retry, ...), while `shouldRetry`,
 * `delayMs`, and `onRetry` receive the 1-based retry number (`1` before the
 * first retry, ...).
 */
export async function retry<T>(
	fn: (context: {
		attempt: number
		signal?: AbortSignal | undefined
	}) => Promise<T> | T,
	options: RetryOptions = {}
): Promise<T> {
	const { retries = 3, delayMs, shouldRetry, onRetry, signal } = options
	if (
		!(retries >= 0) ||
		(!Number.isInteger(retries) && retries !== Number.POSITIVE_INFINITY)
	) {
		throw new Error(
			`Retries must be a non-negative integer or Infinity, got ${retries}`
		)
	}

	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted()
		try {
			return await fn({ attempt, signal })
		} catch (error) {
			signal?.throwIfAborted()
			const nextAttempt = attempt + 1
			if (attempt >= retries || shouldRetry?.(error, nextAttempt) === false) {
				throw error
			}
			const delay = retryDelay(delayMs, nextAttempt, error)
			onRetry?.(error, nextAttempt, delay)
			await promiseTimeout(delay, { signal })
		}
	}
}

function retryDelay(
	delayMs: RetryOptions['delayMs'],
	attempt: number,
	error: unknown
): number {
	if (delayMs === undefined) return exponentialBackoff(attempt)
	if (typeof delayMs === 'function') return delayMs(attempt, error)
	return delayMs
}

/**
 * Maps with bounded concurrency; results keep input order. The first failure
 * rejects and stops starting items. With `stopOnError: false` every item runs,
 * and failures reject at the end with an `AggregateError` whose `errors` keep
 * input order. An abort still stops either way.
 */
export async function pMap<T, R>(
	items: Iterable<T>,
	fn: (item: T, index: number) => Promise<R> | R,
	options: {
		concurrency?: number | undefined
		signal?: AbortSignal | undefined
		stopOnError?: boolean | undefined
	} = {}
): Promise<R[]> {
	const {
		concurrency = Number.POSITIVE_INFINITY,
		signal,
		stopOnError = true
	} = options
	if (!(concurrency >= 1)) {
		throw new Error(`Concurrency must be at least 1, got ${concurrency}`)
	}
	signal?.throwIfAborted()

	const list = [...items]
	const results = new Array<R>(list.length)
	let nextIndex = 0
	let stopped = false
	const failures: { index: number; error: unknown }[] = []

	const worker = async () => {
		while (!stopped) {
			const index = nextIndex++
			if (index >= list.length) return
			try {
				signal?.throwIfAborted()
				results[index] = await fn(list[index] as T, index)
			} catch (error) {
				if (stopOnError || signal?.aborted) {
					stopped = true
					// When collecting errors, an abort wins over the item's own error.
					throw stopOnError ? error : signal?.reason
				}
				failures.push({ index, error })
			}
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(concurrency, list.length) }, worker)
	)
	if (failures.length > 0) {
		failures.sort((a, b) => a.index - b.index)
		throw new AggregateError(
			failures.map((failure) => failure.error),
			`${failures.length} of ${list.length} items failed`
		)
	}
	return results
}

export type TaskPool = {
	/** Queues `task`; it starts once a slot is free. */
	run<T>(task: () => T | PromiseLike<T>): Promise<T>
	/** Resolves once every queued and active task has settled; rejects with the first failure. */
	drain(): Promise<void>
	/** Throws the abort reason or the first failure, if any. */
	throwIfFailed(): void
}

type QueuedTask = {
	start: () => void
	reject: (error: unknown) => void
}

/**
 * A bounded pool for work that arrives over time, such as a crawl that queues
 * pages as it discovers them (`pMap` needs the whole list up front).
 *
 * The first failure, or an abort, discards queued tasks and rejects later
 * `run` calls; `drain` waits for active tasks to settle before rejecting with
 * it. Pass the same `signal` to the tasks' IO so an abort interrupts them too.
 * `stopOnError: false` keeps the pool running when a task fails: task errors
 * only reject their own `run` promise (neither `drain` nor `throwIfFailed`
 * fails for them), while `signal` aborts still stop the pool.
 *
 * A `run` promise that is never awaited does not cause an unhandled rejection;
 * `drain` still reports its failure.
 *
 * @example
 * const pool = createTaskPool({ concurrency: 4, signal })
 * for await (const page of discoverPages(signal)) void pool.run(() => scrape(page, signal))
 * await pool.drain()
 */
export function createTaskPool(options: {
	concurrency: number
	signal?: AbortSignal | undefined
	stopOnError?: boolean | undefined
}): TaskPool {
	const { concurrency, signal, stopOnError = true } = options
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error(
			`Task concurrency must be a positive integer, got ${concurrency}`
		)
	}

	let queued: (QueuedTask | undefined)[] = []
	let head = 0
	const idle: (() => void)[] = []
	let active = 0
	let failed = false
	let failure: unknown
	let abortAttached = false

	const hasQueued = () => head < queued.length

	const shiftQueued = (): QueuedTask | undefined => {
		if (head >= queued.length) return undefined
		const task = queued[head]
		queued[head] = undefined
		head += 1
		if (head === queued.length) {
			queued.length = 0
			head = 0
		} else if (head >= 1024 && head * 2 >= queued.length) {
			queued = queued.slice(head)
			head = 0
		}
		return task
	}

	const onAbort = () => {
		abortAttached = false
		stop(signal!.reason)
		if (!active && !hasQueued()) {
			for (const resolve of idle.splice(0)) resolve()
		}
	}

	const attachAbort = () => {
		if (signal && !abortAttached) {
			abortAttached = true
			signal.addEventListener('abort', onAbort, { once: true })
		}
	}

	const detachAbort = () => {
		if (signal && abortAttached) {
			abortAttached = false
			signal.removeEventListener('abort', onAbort)
		}
	}

	const throwIfFailed = () => {
		signal?.throwIfAborted()
		if (failed) throw failure
	}

	const stop = (error: unknown) => {
		if (!failed) {
			failed = true
			failure = error
		}
		detachAbort()
		if (hasQueued()) {
			const start = head
			const items = queued
			queued = []
			head = 0
			for (let i = start; i < items.length; i++) {
				items[i]?.reject(failure)
			}
		}
	}

	const dispatch = () => {
		if (signal?.aborted) stop(signal.reason)
		while (!failed && active < concurrency && hasQueued()) {
			active += 1
			shiftQueued()!.start()
		}
		if (hasQueued()) {
			attachAbort()
		} else {
			detachAbort()
			if (!active) {
				for (const resolve of idle.splice(0)) resolve()
			}
		}
	}

	const run = <T>(task: () => T | PromiseLike<T>): Promise<T> => {
		if (failed || signal?.aborted) {
			if (signal?.aborted) stop(signal.reason)
			const rejected = Promise.reject<never>(failure)
			void rejected.catch(noop)
			return rejected
		}
		const result = new Promise<T>((resolve, reject) => {
			queued.push({
				reject,
				start: () => {
					// Starting in a microtask makes a synchronous throw from `task` a rejection too.
					queueMicrotask(() => {
						const onError = (error: unknown) => {
							if (signal?.aborted) {
								stop(signal.reason)
							} else if (stopOnError) {
								stop(error)
							}
							reject(error)
							active -= 1
							dispatch()
						}
						try {
							throwIfFailed()
							Promise.resolve(task()).then((value) => {
								resolve(value)
								active -= 1
								dispatch()
							}, onError)
						} catch (error) {
							onError(error)
						}
					})
				}
			})
			dispatch()
		})
		void result.catch(noop)
		return result
	}

	const drain = async () => {
		if (active || hasQueued()) {
			await new Promise<void>((resolve) => idle.push(resolve))
		}
		throwIfFailed()
	}

	return { run, drain, throwIfFailed }
}

const clock = (): number => globalThis.performance?.now() ?? Date.now()

/** Starts a clock; call the returned function to read elapsed ms. */
export function startTimer(): () => number {
	const start = clock()
	return () => clock() - start
}

/** Runs `fn` and reports how long it took (throws pass through). */
export async function timed<T>(
	fn: () => Promise<T> | T
): Promise<{ result: T; durationMs: number }> {
	const elapsed = startTimer()
	const result = await fn()
	return { result, durationMs: elapsed() }
}

/**
 * Aborts when any input aborts, with that signal's `reason`. Undefined inputs
 * are skipped; no inputs gives a signal that never aborts.
 */
export function anySignal(
	...signals: (AbortSignal | undefined)[]
): AbortSignal {
	const list = signals.filter((signal) => signal !== undefined)
	if (list.length === 1) return list[0]!
	if (typeof AbortSignal.any === 'function') return AbortSignal.any(list)

	// ponytail: fallback keeps listeners on inputs until one aborts (no WeakRef).
	const controller = new AbortController()
	const aborted = list.find((signal) => signal.aborted)
	if (aborted) {
		controller.abort(aborted.reason)
		return controller.signal
	}
	const onAbort = (event: Event) => {
		for (const signal of list) signal.removeEventListener('abort', onAbort)
		controller.abort((event.target as AbortSignal).reason)
	}
	for (const signal of list) signal.addEventListener('abort', onAbort)
	return controller.signal
}

/** Aborts with a `TimeoutError` after `ms`, or earlier if `signal` aborts. */
export function timeoutSignal(ms: number, signal?: AbortSignal): AbortSignal {
	if (!Number.isFinite(ms) || ms < 0) {
		throw new RangeError(
			`Timeout must be a non-negative finite number, got ${ms}`
		)
	}
	if (signal?.aborted) return signal
	if (typeof AbortSignal.timeout === 'function') {
		return anySignal(AbortSignal.timeout(ms), signal)
	}
	const controller = new AbortController()
	const onAbort = () => {
		clearTimeout(timer)
		controller.abort(signal!.reason)
	}
	const timer = setTimeout(() => {
		signal?.removeEventListener('abort', onAbort)
		const reason = new Error('The operation timed out.')
		reason.name = 'TimeoutError'
		controller.abort(reason)
	}, ms)
	unrefTimer(timer)
	signal?.addEventListener('abort', onAbort, { once: true })
	return controller.signal
}

/**
 * Settles like `promise`, but rejects with `signal.reason` as soon as the
 * signal aborts. The underlying work is not cancelled.
 */
export async function raceAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined
): Promise<T> {
	if (!signal) return promise
	let onAbort = noop
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(signal.reason)
		if (signal.aborted) {
			onAbort()
		} else {
			signal.addEventListener('abort', onAbort, { once: true })
		}
	})
	try {
		return await Promise.race([aborted, promise])
	} finally {
		signal.removeEventListener('abort', onAbort)
	}
}

export type LatestGuard = {
	/** Starts a new generation; earlier tokens become stale. */
	next(): number
	/** Reads the latest token without starting a new generation (`0` before the first). */
	current(): number
	isCurrent(token: number): boolean
	/** Marks every outstanding token stale. */
	invalidate(): void
	/** Runs `fn` under a new token; stale results and errors become `{ stale: true }`. */
	run<T>(
		fn: () => Promise<T> | T
	): Promise<{ stale: true } | { stale: false; value: T }>
}

/** Ignores results of async work superseded by a newer call. */
export function createLatestGuard(): LatestGuard {
	let latest = 0
	const isCurrent = (token: number) => token > 0 && token === latest
	return {
		next: () => ++latest,
		current: () => latest,
		isCurrent,
		invalidate: () => {
			latest++
		},
		async run(fn) {
			const token = ++latest
			try {
				const value = await fn()
				return isCurrent(token) ? { stale: false, value } : { stale: true }
			} catch (error) {
				if (!isCurrent(token)) return { stale: true }
				throw error
			}
		}
	}
}

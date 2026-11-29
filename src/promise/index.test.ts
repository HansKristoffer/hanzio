import { describe, expect, test } from 'bun:test'
import {
	PromiseTimeoutError,
	backgroundPromise,
	exponentialBackoff,
	pMap,
	retry,
	withTimeout,
	backgroundPromiseSync,
	isFailure,
	isSuccess,
	promiseTimeout,
	tryCatch,
	unwrapResult,
	anySignal,
	createLatestGuard,
	err,
	ok,
	raceAbort,
	startTimer,
	timed,
	timeoutSignal
} from '.'

describe('promise utilities', () => {
	test('tryCatch returns data for resolved promises', async () => {
		await expect(tryCatch(Promise.resolve('ok'))).resolves.toEqual({
			ok: true,
			data: 'ok',
			error: null
		})
	})

	test('tryCatch returns error for rejected promises', async () => {
		const error = new Error('failed')

		await expect(tryCatch(Promise.reject(error))).resolves.toEqual({
			ok: false,
			data: null,
			error
		})
	})

	test('Result helpers narrow and unwrap results', () => {
		const success = { ok: true, data: 'ok', error: null } as const
		const failure = {
			ok: false,
			data: null,
			error: new Error('failed')
		} as const

		if (isSuccess(success)) {
			const value: string = success.data
			expect(value).toBe('ok')
		}

		if (isFailure(failure)) {
			const error = failure.error
			expect(error.message).toBe('failed')
		}

		expect(unwrapResult(success)).toBe('ok')
		expect(() => unwrapResult(failure)).toThrow('failed')
	})

	test('promiseTimeout resolves after a delay', async () => {
		const startedAt = Date.now()

		await promiseTimeout(1)

		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(0)
	})

	test('backgroundPromise calls success and error hooks', async () => {
		let successCount = 0
		let caughtError: unknown
		const error = new Error('background failed')

		backgroundPromise(() => Promise.resolve(), {
			onSuccess: () => {
				successCount++
			}
		})
		backgroundPromise(() => Promise.reject(error), {
			onError: (receivedError) => {
				caughtError = receivedError
			}
		})

		await promiseTimeout(0)

		expect(successCount).toBe(1)
		expect(caughtError).toBe(error)
	})

	test('backgroundPromise routes a synchronous throw to onError', async () => {
		const error = new Error('threw before returning a promise')
		const caught: unknown[] = []
		const factory = (): Promise<void> => {
			throw error
		}

		backgroundPromise(factory, { onError: (e) => caught.push(e) })
		backgroundPromiseSync(factory, { onError: (e) => caught.push(e) })

		await promiseTimeout(0)
		expect(caught).toEqual([error, error])
	})

	test('backgroundPromiseSync schedules work', async () => {
		let didRun = false

		backgroundPromiseSync(() => {
			didRun = true
			return Promise.resolve()
		})

		expect(didRun).toBe(false)
		await promiseTimeout(0)
		expect(didRun).toBe(true)
	})

	test('tryCatch captures sync throws from a function', async () => {
		const result = await tryCatch(() => {
			throw new Error('sync')
		})
		expect(result.ok).toBe(false)
		expect(result.error).toBeInstanceOf(Error)
		expect((result.error as Error).message).toBe('sync')
	})

	test('tryCatch types the error as unknown unless E is given', () => {
		const _typeCheck = async () => {
			const result = await tryCatch(Promise.resolve(1))
			if (!result.ok) {
				const error: unknown = result.error
				// @ts-expect-error the default error type is unknown, not Error
				result.error.message
				void error
			}
			const typed = await tryCatch<number, TypeError>(Promise.resolve(1))
			if (!typed.ok) {
				const _message: string = typed.error.message
			}
		}
		expect(typeof _typeCheck).toBe('function')
	})

	test('promiseTimeout resolves right away for a deadline already past', async () => {
		const deadline = Date.now() - 1000
		await expect(promiseTimeout(deadline - Date.now())).resolves.toBeUndefined()
		await expect(
			promiseTimeout(-1, { signal: new AbortController().signal })
		).resolves.toBeUndefined()
	})

	test('promiseTimeout rejects non-finite ms with a RangeError', async () => {
		await expect(promiseTimeout(Number.NaN)).rejects.toThrow(RangeError)
		await expect(promiseTimeout(Number.NaN)).rejects.toThrow('got NaN')
		await expect(promiseTimeout(Number.NEGATIVE_INFINITY)).rejects.toThrow(
			'got -Infinity'
		)
		await expect(
			promiseTimeout(Number.POSITIVE_INFINITY, {
				signal: new AbortController().signal
			})
		).rejects.toThrow('got Infinity')
	})

	test('isFailure is true even when the thrown value is null', async () => {
		const result = await tryCatch(Promise.reject(null))
		expect(isFailure(result)).toBe(true)
		expect(isSuccess(result)).toBe(false)
	})

	test('promiseTimeout rejects when the signal aborts', async () => {
		const controller = new AbortController()
		const pending = promiseTimeout(10_000, { signal: controller.signal })
		controller.abort(new Error('stop'))
		await expect(pending).rejects.toThrow('stop')
	})

	test('withTimeout rejects slow work and aborts its signal', async () => {
		let innerSignal: AbortSignal | undefined
		const pending = withTimeout((signal) => {
			innerSignal = signal
			return new Promise(() => {})
		}, 5)
		await expect(pending).rejects.toBeInstanceOf(PromiseTimeoutError)
		expect(innerSignal?.aborted).toBe(true)
		await expect(withTimeout(Promise.resolve(1), 50)).resolves.toBe(1)
	})

	test('retry retries until success and respects shouldRetry', async () => {
		let calls = 0
		const value = await retry(
			() => {
				calls++
				if (calls < 3) throw new Error('flaky')
				return 'done'
			},
			{ retries: 5, delayMs: 0 }
		)
		expect(value).toBe('done')
		expect(calls).toBe(3)

		let stopped = 0
		await expect(
			retry(
				() => {
					stopped++
					throw new Error('fatal')
				},
				{ retries: 5, delayMs: 0, shouldRetry: () => false }
			)
		).rejects.toThrow('fatal')
		expect(stopped).toBe(1)
	})

	test('exponentialBackoff doubles and caps without jitter', () => {
		const opts = { baseMs: 100, maxMs: 350, jitter: false }
		expect(exponentialBackoff(1, opts)).toBe(100)
		expect(exponentialBackoff(2, opts)).toBe(200)
		expect(exponentialBackoff(3, opts)).toBe(350)
	})

	test('pMap keeps order and bounds concurrency', async () => {
		let running = 0
		let peak = 0
		const results = await pMap(
			[30, 10, 20, 5],
			async (ms, index) => {
				running++
				peak = Math.max(peak, running)
				await promiseTimeout(ms)
				running--
				return index
			},
			{ concurrency: 2 }
		)
		expect(results).toEqual([0, 1, 2, 3])
		expect(peak).toBe(2)
	})

	test('ok and err build results', () => {
		expect(ok(1)).toEqual({ ok: true, data: 1, error: null })
		expect(err('no')).toEqual({ ok: false, data: null, error: 'no' })
	})

	test('exponentialBackoff supports partial jitter and injected random', () => {
		const partial = { baseMs: 1000, maxMs: 15_000, jitter: 'partial' as const }
		expect(exponentialBackoff(1, { ...partial, random: () => 0 })).toBe(1000)
		expect(exponentialBackoff(1, { ...partial, random: () => 1 })).toBe(1250)
		expect(exponentialBackoff(9, { ...partial, random: () => 1 })).toBe(18_750)
		expect(
			exponentialBackoff(2, { ...partial, jitterRatio: 0.5, random: () => 1 })
		).toBe(3000)
		expect(
			exponentialBackoff(3, { baseMs: 100, jitter: 'full', random: () => 0.5 })
		).toBe(200)
		expect(exponentialBackoff(3, { baseMs: 100, random: () => 0.5 })).toBe(200)
	})

	test('startTimer and timed measure elapsed time', async () => {
		const elapsed = startTimer()
		const { result, durationMs } = await timed(async () => {
			await promiseTimeout(5)
			return 'done'
		})
		expect(result).toBe('done')
		expect(durationMs).toBeGreaterThanOrEqual(4)
		expect(elapsed()).toBeGreaterThanOrEqual(durationMs)
		await expect(
			timed(() => {
				throw new Error('boom')
			})
		).rejects.toThrow('boom')
	})

	for (const native of [true, false]) {
		test(`anySignal propagates the first reason (${native ? 'native' : 'fallback'})`, () => {
			const original = AbortSignal.any
			if (!native) (AbortSignal as { any?: unknown }).any = undefined
			try {
				const a = new AbortController()
				const b = new AbortController()
				const merged = anySignal(a.signal, undefined, b.signal)
				expect(merged.aborted).toBe(false)
				b.abort('b')
				a.abort('a')
				expect(merged.aborted).toBe(true)
				expect(merged.reason).toBe('b')

				const pre = anySignal(
					new AbortController().signal,
					AbortSignal.abort('x')
				)
				expect(pre.reason).toBe('x')
				expect(anySignal().aborted).toBe(false)
				expect(anySignal(undefined, a.signal)).toBe(a.signal)
			} finally {
				AbortSignal.any = original
			}
		})
	}

	test('timeoutSignal aborts on timeout or on the caller signal', async () => {
		const timeout = timeoutSignal(5)
		await promiseTimeout(10)
		expect(timeout.aborted).toBe(true)
		expect((timeout.reason as Error).name).toBe('TimeoutError')

		const controller = new AbortController()
		const combined = timeoutSignal(10_000, controller.signal)
		controller.abort('stop')
		expect(combined.reason).toBe('stop')
	})

	test('raceAbort rejects with the abort reason and cleans up', async () => {
		const controller = new AbortController()
		const pending = raceAbort(new Promise<never>(() => {}), controller.signal)
		controller.abort('cancelled')
		await expect(pending).rejects.toBe('cancelled')

		await expect(raceAbort(Promise.resolve(1), undefined)).resolves.toBe(1)
		await expect(
			raceAbort(Promise.resolve(1), AbortSignal.abort('early'))
		).rejects.toBe('early')

		const signal = new AbortController().signal
		const removed: string[] = []
		const remove = signal.removeEventListener.bind(signal)
		signal.removeEventListener = (type: string, listener: () => void) => {
			removed.push(type)
			remove(type, listener)
		}
		await expect(raceAbort(Promise.resolve(2), signal)).resolves.toBe(2)
		expect(removed).toEqual(['abort'])
	})

	test('createLatestGuard marks superseded work stale', async () => {
		const guard = createLatestGuard()
		const first = guard.next()
		expect(guard.isCurrent(first)).toBe(true)
		const second = guard.next()
		expect(guard.isCurrent(first)).toBe(false)
		guard.invalidate()
		expect(guard.isCurrent(second)).toBe(false)

		const slow = guard.run(async () => {
			await promiseTimeout(5)
			return 'slow'
		})
		const failing = guard.run(async () => {
			await promiseTimeout(5)
			throw new Error('stale failure')
		})
		const fast = guard.run(() => 'fast')
		await expect(slow).resolves.toEqual({ stale: true })
		await expect(failing).resolves.toEqual({ stale: true })
		await expect(fast).resolves.toEqual({ stale: false, value: 'fast' })
		await expect(
			guard.run(() => Promise.reject(new Error('current')))
		).rejects.toThrow('current')
	})

	test('createLatestGuard current() reads the token without advancing it', () => {
		const guard = createLatestGuard()
		expect(guard.current()).toBe(0)
		const token = guard.next()
		expect(guard.current()).toBe(token)
		expect(guard.current()).toBe(token)
		expect(guard.isCurrent(token)).toBe(true)
		guard.invalidate()
		expect(guard.isCurrent(token)).toBe(false)
		expect(guard.current()).not.toBe(token)
	})

	test('createLatestGuard treats token 0 as stale before next()', () => {
		const guard = createLatestGuard()
		expect(guard.isCurrent(0)).toBe(false)
		const first = guard.next()
		expect(guard.isCurrent(0)).toBe(false)
		expect(guard.isCurrent(first)).toBe(true)
	})

	test('pMap stops sibling workers on rejection, checks pre-aborted empty input, and validates concurrency', async () => {
		await expect(pMap([1], (x) => x, { concurrency: 0 })).rejects.toThrow('0')
		await expect(
			pMap([1], (x) => x, { concurrency: Number.NaN })
		).rejects.toThrow('NaN')

		const aborted = AbortSignal.abort(new Error('already cancelled'))
		await expect(pMap([], (x) => x, { signal: aborted })).rejects.toThrow(
			'already cancelled'
		)

		const started: number[] = []
		const gate = Promise.withResolvers<void>()
		await expect(
			pMap(
				[0, 1, 2, 3, 4],
				async (item) => {
					started.push(item)
					if (item === 0) throw new Error('boom')
					if (item === 1) await gate.promise
					return item
				},
				{ concurrency: 2 }
			)
		).rejects.toThrow('boom')
		gate.resolve()
		await promiseTimeout(5)
		expect(started).toEqual([0, 1])
	})

	test('pMap with stopOnError: false runs every item and rejects with an AggregateError', async () => {
		const started: number[] = []
		const error = await pMap(
			[0, 1, 2, 3, 4],
			async (item) => {
				started.push(item)
				await promiseTimeout(item === 3 ? 0 : 2)
				if (item === 1 || item === 3) throw new Error(`boom ${item}`)
				return item
			},
			{ concurrency: 2, stopOnError: false }
		).catch((reason: unknown) => reason)

		expect(started).toEqual([0, 1, 2, 3, 4])
		expect(error).toBeInstanceOf(AggregateError)
		expect((error as AggregateError).message).toBe('2 of 5 items failed')
		expect(
			(error as AggregateError).errors.map((e: Error) => e.message)
		).toEqual(['boom 1', 'boom 3'])

		await expect(
			pMap([1, 2], async (n) => n * 2, { stopOnError: false })
		).resolves.toEqual([2, 4])
	})

	test('pMap with stopOnError: false still stops on abort', async () => {
		const controller = new AbortController()
		const started: number[] = []
		await expect(
			pMap(
				[0, 1, 2, 3],
				async (item) => {
					started.push(item)
					if (item === 0) controller.abort(new Error('cancelled'))
					throw new Error(`boom ${item}`)
				},
				{ concurrency: 1, stopOnError: false, signal: controller.signal }
			)
		).rejects.toThrow('cancelled')
		expect(started).toEqual([0])
	})

	test('retry validates retries, short-circuits on abort in catch, and uses 0-based fn vs 1-based hooks', async () => {
		await expect(retry(() => 'ok', { retries: Number.NaN })).rejects.toThrow(
			'NaN'
		)
		await expect(retry(() => 'ok', { retries: -1 })).rejects.toThrow('-1')
		await expect(retry(() => 'ok', { retries: 1.5 })).rejects.toThrow('1.5')

		const fnAttempts: number[] = []
		const shouldRetryAttempts: number[] = []
		const delayAttempts: number[] = []
		const onRetryAttempts: number[] = []
		const result = await retry(
			({ attempt }) => {
				fnAttempts.push(attempt)
				if (attempt < 2) throw new Error('flaky')
				return 'ok'
			},
			{
				retries: Number.POSITIVE_INFINITY,
				shouldRetry: (_error, attempt) => {
					shouldRetryAttempts.push(attempt)
					return true
				},
				delayMs: (attempt) => {
					delayAttempts.push(attempt)
					return 0
				},
				onRetry: (_error, attempt) => {
					onRetryAttempts.push(attempt)
				}
			}
		)
		expect(result).toBe('ok')
		expect(fnAttempts).toEqual([0, 1, 2])
		expect(shouldRetryAttempts).toEqual([1, 2])
		expect(delayAttempts).toEqual([1, 2])
		expect(onRetryAttempts).toEqual([1, 2])

		const controller = new AbortController()
		let hooksCalled = false
		await expect(
			retry(
				() => {
					controller.abort(new Error('aborted during fn'))
					throw new Error('fn error')
				},
				{
					retries: 3,
					signal: controller.signal,
					shouldRetry: () => {
						hooksCalled = true
						return true
					},
					delayMs: () => {
						hooksCalled = true
						return 0
					},
					onRetry: () => {
						hooksCalled = true
					}
				}
			)
		).rejects.toThrow('aborted during fn')
		expect(hooksCalled).toBe(false)
	})

	test('timeoutSignal validates ms, short-circuits pre-aborted signal, and cleans up in fallback', async () => {
		expect(() => timeoutSignal(-1)).toThrow('-1')
		expect(() => timeoutSignal(Number.NaN)).toThrow('NaN')
		expect(() => timeoutSignal(Number.POSITIVE_INFINITY)).toThrow('Infinity')

		const preAborted = AbortSignal.abort('done')
		expect(timeoutSignal(1000, preAborted)).toBe(preAborted)

		const original = AbortSignal.timeout
		;(AbortSignal as { timeout?: unknown }).timeout = undefined
		try {
			const caller = new AbortController()
			const removed: string[] = []
			const origRemove = caller.signal.removeEventListener.bind(caller.signal)
			caller.signal.removeEventListener = (
				...args: Parameters<AbortSignal['removeEventListener']>
			) => {
				removed.push(args[0])
				origRemove(...args)
			}

			const timedOut = timeoutSignal(5, caller.signal)
			await promiseTimeout(15)
			expect(timedOut.aborted).toBe(true)
			expect((timedOut.reason as Error).name).toBe('TimeoutError')
			expect(removed).toEqual(['abort'])

			const early = new AbortController()
			const combined = timeoutSignal(10_000, early.signal)
			early.abort('early-stop')
			expect(combined.aborted).toBe(true)
			expect(combined.reason).toBe('early-stop')
		} finally {
			AbortSignal.timeout = original
		}
	})

	test('withTimeout validates ms, handles pre-aborted signal without unhandled rejection, and accepts PromiseLike/sync factories', async () => {
		const rejectedForInvalid = Promise.reject(new Error('late'))
		await expect(withTimeout(rejectedForInvalid, Number.NaN)).rejects.toThrow(
			'NaN'
		)
		await expect(
			withTimeout(() => 'ok', Number.POSITIVE_INFINITY)
		).rejects.toThrow('Infinity')
		await expect(withTimeout(() => 'ok', -5)).rejects.toThrow('-5')

		const preAborted = AbortSignal.abort(new Error('pre-aborted'))
		let factoryCalled = false
		await expect(
			withTimeout(
				() => {
					factoryCalled = true
					return 'ok'
				},
				50,
				{ signal: preAborted }
			)
		).rejects.toThrow('pre-aborted')
		expect(factoryCalled).toBe(false)

		const rejectedForAbort = Promise.reject(new Error('ignored'))
		await expect(
			withTimeout(rejectedForAbort, 50, { signal: preAborted })
		).rejects.toThrow('pre-aborted')

		const makeThenable = <T>(value: T): PromiseLike<T> =>
			Object.defineProperty({}, 'then', {
				value: (onfulfilled?: (v: T) => unknown) =>
					Promise.resolve(onfulfilled ? onfulfilled(value) : value)
			}) as PromiseLike<T>

		const thenable = makeThenable(7)
		await expect(withTimeout(thenable, 50)).resolves.toBe(7)
		await expect(withTimeout(() => 42, 50)).resolves.toBe(42)

		const syncAbort = new AbortController()
		await expect(
			withTimeout(
				() => {
					syncAbort.abort(new Error('sync-abort'))
					return new Promise<never>(() => {})
				},
				50,
				{ signal: syncAbort.signal }
			)
		).rejects.toThrow('sync-abort')

		const callerAbort = new AbortController()
		const pending = withTimeout(new Promise<never>(() => {}), 10_000, {
			signal: callerAbort.signal
		})
		callerAbort.abort(new Error('promise-aborted'))
		await expect(pending).rejects.toThrow('promise-aborted')
	})

	test('exponentialBackoff returns 0 when baseMs is 0 even for huge attempts', () => {
		expect(exponentialBackoff(2000, { baseMs: 0, jitter: false })).toBe(0)
		expect(exponentialBackoff(2000, { baseMs: 0, jitter: 'partial' })).toBe(0)
		expect(exponentialBackoff(2000, { baseMs: 0, jitter: true })).toBe(0)
	})

	test('tryCatch accepts PromiseLike and sync/async functions', async () => {
		const thenable = Object.defineProperty({}, 'then', {
			value: (onfulfilled?: (v: string) => unknown) =>
				Promise.resolve(onfulfilled ? onfulfilled('thenable') : 'thenable')
		}) as PromiseLike<string>
		await expect(tryCatch(thenable)).resolves.toEqual({
			ok: true,
			data: 'thenable',
			error: null
		})
		await expect(tryCatch(() => thenable)).resolves.toEqual({
			ok: true,
			data: 'thenable',
			error: null
		})
		await expect(tryCatch(() => 99)).resolves.toEqual({
			ok: true,
			data: 99,
			error: null
		})
	})

	test('compile-time types for promise utilities', () => {
		const _typeCheck = async () => {
			const thenable: PromiseLike<number> = Promise.resolve(1)
			const r1 = await tryCatch(thenable)
			if (r1.ok) {
				const n: number = r1.data
				// @ts-expect-error tryCatch preserves inferred number data
				const _s: string = r1.data
				void n
				void _s
			}

			const r2 = await tryCatch(() => 'hi')
			if (r2.ok) {
				const s: string = r2.data
				// @ts-expect-error tryCatch preserves sync return type
				const _n: number = r2.data
				void s
				void _n
			}

			const w1: number = await withTimeout(thenable, 10)
			const w2: string = await withTimeout(() => 'ok', 10)
			// @ts-expect-error withTimeout preserves PromiseLike result type
			const _wBad: string = await withTimeout(thenable, 10)
			void w1
			void w2
			void _wBad

			const mapped: string[] = await pMap([1, 2], (n) => String(n), {
				concurrency: undefined,
				signal: undefined,
				stopOnError: false
			})
			// @ts-expect-error pMap preserves mapped element type
			const _mappedBad: number[] = mapped
			void _mappedBad

			const retried: boolean = await retry(
				({ attempt, signal }) => {
					const a: number = attempt
					const s: AbortSignal | undefined = signal
					void a
					void s
					return true
				},
				{ retries: undefined, signal: undefined }
			)
			// @ts-expect-error retry preserves return type
			const _retriedBad: string = retried
			void _retriedBad
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

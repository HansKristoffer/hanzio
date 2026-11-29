import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createHeartbeat, debounce, keyedDebounce, once, throttle } from '.'

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
const advance = (ms: number) => jest.advanceTimersByTime(ms)

describe('debounce', () => {
	test('trailing call with the latest args', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100)
		fn(1)
		advance(50)
		fn(2)
		expect(fn.pending()).toBe(true)
		advance(99)
		expect(calls).toEqual([])
		advance(1)
		expect(calls).toEqual([2])
		expect(fn.pending()).toBe(false)
	})

	test('leading calls first, trailing only if called again', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100, { leading: true })
		fn(1)
		expect(calls).toEqual([1])
		advance(100)
		expect(calls).toEqual([1])
		fn(2)
		fn(3)
		advance(100)
		expect(calls).toEqual([1, 2, 3])
	})

	test('maxWaitMs forces calls during a continuous burst', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100, { maxWaitMs: 250 })
		for (let i = 1; i <= 6; i++) {
			fn(i)
			advance(50)
		}
		expect(calls).toEqual([5])
	})

	test('cancel and flush', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100)
		fn(1)
		fn.cancel()
		advance(100)
		fn(2)
		fn.flush()
		fn.flush()
		advance(100)
		expect(calls).toEqual([2])
	})

	test('flush without pending call does not clear leading cooldown timer', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100, { leading: true })
		fn(1)
		expect(calls).toEqual([1])
		advance(20)
		fn.flush()
		advance(10)
		fn(2)
		// Still inside leading cooldown, so 2 waits for trailing edge.
		expect(calls).toEqual([1])
		advance(100)
		expect(calls).toEqual([1, 2])
	})

	test('leading with maxWaitMs does not double-fire during a burst or break cooldown', () => {
		const calls: number[] = []
		const fn = debounce((n: number) => calls.push(n), 100, {
			leading: true,
			maxWaitMs: 250
		})
		for (let i = 1; i <= 7; i++) {
			fn(i)
			advance(50)
		}
		// 1 fires leading at t=0, 5 fires on maxWait at t=250; 6 at t=250 does not double-fire.
		expect(calls).toEqual([1, 5])
		advance(100)
		expect(calls).toEqual([1, 5, 7])

		// Short maxWaitMs on a single leading call keeps the waitMs cooldown intact.
		const shortCalls: number[] = []
		const shortFn = debounce((n: number) => shortCalls.push(n), 100, {
			leading: true,
			maxWaitMs: 50
		})
		shortFn(1)
		advance(60)
		shortFn(2)
		expect(shortCalls).toEqual([1])
		advance(50)
		expect(shortCalls).toEqual([1, 2])
	})

	test('validates waitMs and maxWaitMs and accepts explicit undefined options', () => {
		expect(() => debounce(() => {}, -1)).toThrow('waitMs')
		expect(() => debounce(() => {}, Number.NaN)).toThrow('waitMs')
		expect(() => debounce(() => {}, Number.POSITIVE_INFINITY)).toThrow('waitMs')
		expect(() => debounce(() => {}, 10, { maxWaitMs: -5 })).toThrow('maxWaitMs')
		expect(() => debounce(() => {}, 10, { maxWaitMs: Number.NaN })).toThrow(
			'maxWaitMs'
		)
		expect(() => keyedDebounce(() => {}, -1)).toThrow('waitMs')

		const fn = debounce(() => {}, 0, {
			leading: undefined,
			maxWaitMs: undefined
		})
		expect(fn.pending()).toBe(false)
	})
})

test('keyedDebounce debounces each key independently', () => {
	const calls: string[] = []
	const debounced = keyedDebounce(
		(key: string, n: number) => calls.push(`${key}${n}`),
		100
	)
	debounced.call('a', 1)
	debounced.call('b', 1)
	advance(50)
	debounced.call('a', 2)
	advance(50)
	expect(calls).toEqual(['b1'])
	advance(50)
	expect(calls).toEqual(['b1', 'a2'])

	debounced.call('a', 3)
	debounced.call('b', 3)
	debounced.call('c', 3)
	debounced.cancel('a')
	debounced.flush('b')
	expect(calls).toEqual(['b1', 'a2', 'b3'])
	debounced.flush()
	expect(calls).toEqual(['b1', 'a2', 'b3', 'c3'])
	debounced.call('d', 4)
	debounced.cancel()
	advance(100)
	expect(calls).toEqual(['b1', 'a2', 'b3', 'c3'])
})

describe('throttle', () => {
	test('leading call, then the latest call once per interval', () => {
		const calls: number[] = []
		const fn = throttle((n: number) => calls.push(n), 100)
		fn(1)
		fn(2)
		fn(3)
		expect(calls).toEqual([1])
		advance(100)
		expect(calls).toEqual([1, 3])
		fn(4)
		advance(100)
		expect(calls).toEqual([1, 3, 4])
		advance(100)
		fn(5)
		expect(calls).toEqual([1, 3, 4, 5])
	})

	test('trailing: false drops calls inside the interval; cancel resets', () => {
		const calls: number[] = []
		const fn = throttle((n: number) => calls.push(n), 100, { trailing: false })
		fn(1)
		fn(2)
		advance(100)
		fn(3)
		fn.cancel()
		fn(4)
		expect(calls).toEqual([1, 3, 4])
	})

	test('validates intervalMs and accepts explicit undefined trailing', () => {
		expect(() => throttle(() => {}, -1)).toThrow('intervalMs')
		expect(() => throttle(() => {}, Number.NaN)).toThrow('intervalMs')
		expect(() => throttle(() => {}, Number.POSITIVE_INFINITY)).toThrow(
			'intervalMs'
		)
		const fn = throttle(() => {}, 0, { trailing: undefined })
		fn.cancel()
	})
})

test('once calls fn a single time, caches undefined and retries after a throw', () => {
	let calls = 0
	const init = once((n: number) => {
		calls++
		return n * 2
	})
	expect(init(2)).toBe(4)
	expect(init(5)).toBe(4)
	expect(calls).toBe(1)

	let flakyCalls = 0
	const flaky = once((value: string) => {
		flakyCalls++
		if (flakyCalls === 1) throw new Error('first failed')
		return value
	})
	expect(() => flaky('a')).toThrow('first failed')
	expect(flaky('b')).toBe('b')
	expect(flaky('c')).toBe('b')
	expect(flakyCalls).toBe(2)

	let undefCalls = 0
	const returnsUndefined = once(() => {
		undefCalls++
		return undefined
	})
	expect(returnsUndefined()).toBeUndefined()
	expect(returnsUndefined()).toBeUndefined()
	expect(undefCalls).toBe(1)
})

describe('createHeartbeat', () => {
	let time = 0
	const setup = (intervalMs = 30, idleMs = 40) => {
		time = 0
		const sent: boolean[] = []
		const heartbeat = createHeartbeat({
			intervalMs,
			idleMs,
			send: () => sent.push(true),
			onStop: () => sent.push(false),
			now: () => time
		})
		const tick = (ms: number) => {
			time += ms
			advance(ms)
		}
		return { heartbeat, sent, tick }
	}

	test('sends once on first activity, then at most once per interval', () => {
		const { heartbeat, sent, tick } = setup(20, 500)
		heartbeat.activity()
		heartbeat.activity()
		expect(sent).toEqual([true])
		tick(30)
		heartbeat.activity()
		expect(sent).toEqual([true, true])
		heartbeat.stop()
	})

	test('stops after idleMs without activity', () => {
		const { heartbeat, sent, tick } = setup(500, 20)
		heartbeat.activity()
		tick(15)
		heartbeat.activity()
		tick(15)
		expect(sent).toEqual([true])
		tick(5)
		expect(sent).toEqual([true, false])
		heartbeat.activity()
		expect(sent).toEqual([true, false, true])
		heartbeat.stop()
	})

	test('stop is idempotent, never fires before activity, and cancels the idle timer', () => {
		const { heartbeat, sent, tick } = setup(500, 20)
		heartbeat.stop()
		expect(sent).toEqual([])
		heartbeat.activity()
		heartbeat.stop()
		heartbeat.stop()
		tick(40)
		expect(sent).toEqual([true, false])
	})

	test('uses typed injected timers', () => {
		const scheduled: (() => void)[] = []
		const cleared: number[] = []
		const sent: string[] = []
		const heartbeat = createHeartbeat({
			intervalMs: 10,
			idleMs: 10,
			send: () => sent.push('send'),
			onStop: () => sent.push('stop'),
			now: () => 0,
			setTimeout: (callback) => scheduled.push(callback),
			clearTimeout: (timer) => {
				const _typedTimer: number = timer
				cleared.push(_typedTimer)
			}
		})
		heartbeat.activity()
		scheduled.at(-1)?.()
		expect(sent).toEqual(['send', 'stop'])
		expect(cleared).toEqual([1])
	})

	test('re-entrant stop inside send does not leak an idle timer', () => {
		const scheduled: (() => void)[] = []
		const events: string[] = []
		const heartbeat = createHeartbeat({
			intervalMs: 10,
			idleMs: 20,
			send: () => {
				events.push('send')
				heartbeat.stop()
			},
			onStop: () => events.push('stop'),
			now: () => 0,
			setTimeout: (callback) => scheduled.push(callback),
			clearTimeout: () => {}
		})
		heartbeat.activity()
		expect(events).toEqual(['send', 'stop'])
		expect(scheduled).toHaveLength(0)
	})

	test('throwing initial send restores inactive state and avoids leaking timers', () => {
		const scheduled: (() => void)[] = []
		const events: string[] = []
		let shouldThrow = true
		const heartbeat = createHeartbeat({
			intervalMs: 100,
			idleMs: 20,
			send: () => {
				if (shouldThrow) throw new Error('boom')
				events.push('send')
			},
			onStop: () => events.push('stop'),
			now: () => 0,
			setTimeout: (callback) => scheduled.push(callback),
			clearTimeout: () => {}
		})

		expect(() => heartbeat.activity()).toThrow('boom')
		expect(scheduled).toHaveLength(0)
		// Not active, so stop does not fire onStop.
		heartbeat.stop()
		expect(events).toEqual([])

		// Subsequent activity retries send immediately (even within intervalMs).
		shouldThrow = false
		heartbeat.activity()
		expect(events).toEqual(['send'])
		expect(scheduled).toHaveLength(1)
	})

	test('validates intervalMs and idleMs and accepts explicit undefined options', () => {
		expect(() =>
			createHeartbeat({ intervalMs: -1, idleMs: 10, send: () => {} })
		).toThrow('intervalMs')
		expect(() =>
			createHeartbeat({
				intervalMs: 10,
				idleMs: Number.POSITIVE_INFINITY,
				send: () => {}
			})
		).toThrow('idleMs')
		expect(() =>
			createHeartbeat({ intervalMs: Number.NaN, idleMs: 10, send: () => {} })
		).toThrow('intervalMs')

		const hb = createHeartbeat({
			intervalMs: 0,
			idleMs: 0,
			send: () => {},
			onStop: undefined,
			now: undefined,
			setTimeout: undefined,
			clearTimeout: undefined
		})
		hb.stop()
	})
})

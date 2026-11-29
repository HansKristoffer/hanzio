import { describe, expect, test } from 'bun:test'
import { createTaskPool } from '.'

describe('createTaskPool', () => {
	test('starts newly queued work in spare slots and reuses each slot immediately', async () => {
		const pool = createTaskPool({ concurrency: 2 })
		const slow = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()
		const third = Promise.withResolvers<void>()
		let active = 0
		let peak = 0
		const first = pool.run(async () => {
			peak = Math.max(peak, ++active)
			started.resolve()
			await slow.promise
			active--
			return 'first'
		})
		await started.promise
		const second = pool.run(async () => {
			peak = Math.max(peak, ++active)
			active--
			return 'second'
		})
		const last = pool.run(async () => {
			peak = Math.max(peak, ++active)
			third.resolve()
			active--
			return 'third'
		})
		try {
			await third.promise
			expect(active).toBe(1)
			expect(peak).toBe(2)
		} finally {
			slow.resolve()
		}
		await pool.drain()
		expect(await Promise.all([first, second, last])).toEqual([
			'first',
			'second',
			'third'
		])
	})

	test('failure discards queued work but waits for active siblings before drain rejects', async () => {
		const pool = createTaskPool({ concurrency: 2 })
		const slow = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()
		let queuedRan = false
		void pool.run(async () => {
			started.resolve()
			await slow.promise
		})
		await started.promise
		const failed = pool.run(async () => {
			throw new Error('publication failed')
		})
		void pool.run(async () => {
			queuedRan = true
		})
		let settled = false
		const draining = pool.drain().finally(() => {
			settled = true
		})
		void draining.catch(() => {})
		await expect(failed).rejects.toThrow('publication failed')
		expect(settled).toBe(false)
		expect(queuedRan).toBe(false)
		slow.resolve()
		await expect(draining).rejects.toThrow('publication failed')
	})

	test('abort skips queued work and drains the active operation', async () => {
		const controller = new AbortController()
		const pool = createTaskPool({ concurrency: 1, signal: controller.signal })
		const slow = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()
		let queuedRan = false
		void pool.run(async () => {
			started.resolve()
			await slow.promise
		})
		await started.promise
		void pool.run(async () => {
			queuedRan = true
		})
		controller.abort(new Error('lost ownership'))
		slow.resolve()
		await expect(pool.drain()).rejects.toThrow('lost ownership')
		expect(queuedRan).toBe(false)
	})

	test('abort rejects queued tasks immediately with signal.reason even if active task throws another error', async () => {
		const controller = new AbortController()
		const pool = createTaskPool({ concurrency: 1, signal: controller.signal })
		const active = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()

		const first = pool.run(async () => {
			started.resolve()
			await active.promise
			throw new Error('active failure')
		})
		await started.promise

		const queued = pool.run(async () => 'never')
		const abortReason = new Error('cancelled')
		controller.abort(abortReason)

		// Queued task rejects immediately while active task is still running.
		await expect(queued).rejects.toBe(abortReason)
		active.resolve()
		await expect(first).rejects.toThrow('active failure')
		await expect(pool.drain()).rejects.toBe(abortReason)
		expect(() => pool.throwIfFailed()).toThrow('cancelled')
	})

	test('detaches lazy abort listener when queue drains and never attaches when idle', async () => {
		const controller = new AbortController()
		let attached = 0
		const origAdd = controller.signal.addEventListener.bind(controller.signal)
		const origRemove = controller.signal.removeEventListener.bind(
			controller.signal
		)
		controller.signal.addEventListener = (
			...args: Parameters<AbortSignal['addEventListener']>
		) => {
			if (args[0] === 'abort') attached++
			origAdd(...args)
		}
		controller.signal.removeEventListener = (
			...args: Parameters<AbortSignal['removeEventListener']>
		) => {
			if (args[0] === 'abort') attached--
			origRemove(...args)
		}

		const pool = createTaskPool({ concurrency: 1, signal: controller.signal })
		// Starts immediately without queuing: no listener needed.
		expect(await pool.run(() => 'fast')).toBe('fast')
		expect(attached).toBe(0)

		const gate = Promise.withResolvers<void>()
		const first = pool.run(async () => {
			await gate.promise
			return 1
		})
		const second = pool.run(() => 2)
		expect(attached).toBe(1)

		gate.resolve()
		expect(await Promise.all([first, second])).toEqual([1, 2])
		await pool.drain()
		expect(attached).toBe(0)
	})

	test('stopOnError: false keeps running after task failures while still honoring abort', async () => {
		const controller = new AbortController()
		const pool = createTaskPool({
			concurrency: 2,
			stopOnError: false,
			signal: controller.signal
		})

		const failed = pool.run(async () => {
			throw new Error('per-task error')
		})
		const ok = pool.run(() => 'still works')

		await expect(failed).rejects.toThrow('per-task error')
		await expect(ok).resolves.toBe('still works')
		expect(() => pool.throwIfFailed()).not.toThrow()
		await expect(pool.drain()).resolves.toBeUndefined()

		// Subsequent work still runs.
		await expect(pool.run(() => 123)).resolves.toBe(123)

		// Abort still stops the pool.
		controller.abort(new Error('pool aborted'))
		expect(() => pool.throwIfFailed()).toThrow('pool aborted')
		await expect(pool.run(() => 456)).rejects.toThrow('pool aborted')
		await expect(pool.drain()).rejects.toThrow('pool aborted')
	})

	test('throwIfFailed throws first task failure when stopOnError is true', async () => {
		const pool = createTaskPool({ concurrency: 1 })
		expect(() => pool.throwIfFailed()).not.toThrow()
		await expect(
			pool.run(() => {
				throw new Error('sync boom')
			})
		).rejects.toThrow('sync boom')
		expect(() => pool.throwIfFailed()).toThrow('sync boom')
	})

	test('head-index queue compacts across thousands of queued tasks without losing order', async () => {
		const pool = createTaskPool({ concurrency: 2 })
		const count = 2200
		const results = await Promise.all(
			Array.from({ length: count }, (_, i) => pool.run(() => i))
		)
		await pool.drain()
		expect(results.length).toBe(count)
		expect(results[0]).toBe(0)
		expect(results[1024]).toBe(1024)
		expect(results[count - 1]).toBe(count - 1)
	})

	test('compile-time types for TaskPool.run accept sync values and PromiseLike', () => {
		const _typeCheck = async () => {
			const pool = createTaskPool({
				concurrency: 2,
				signal: undefined,
				stopOnError: undefined
			})
			const a: number = await pool.run(() => 1)
			const thenable: PromiseLike<string> = Promise.resolve('x')
			const b: string = await pool.run(() => thenable)
			// @ts-expect-error pool.run preserves sync return type
			const _bad: string = await pool.run(() => 1)
			void a
			void b
			void _bad
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

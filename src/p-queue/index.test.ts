import { describe, expect, test } from 'bun:test'
import PQueue, {
	PriorityQueue,
	type Queue,
	type QueueAddOptions,
	type RunFunction,
	TimeoutError
} from '.'
import { promiseTimeout } from '../promise'

describe('PQueue', () => {
	test('limits concurrency and resolves task results', async () => {
		const queue = new PQueue({ concurrency: 2 })
		let running = 0
		let maxRunning = 0

		const tasks = Array.from({ length: 5 }, async (_, index) =>
			queue.add(async () => {
				running++
				maxRunning = Math.max(maxRunning, running)
				await promiseTimeout(5)
				running--
				return index
			})
		)

		await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3, 4])
		expect(maxRunning).toBe(2)
		expect(queue.pending).toBe(0)
		expect(queue.size).toBe(0)
	})

	test('addAll resolves results in input order', async () => {
		const queue = new PQueue({ concurrency: 2 })

		const results = await queue.addAll([
			async () => {
				await promiseTimeout(10)
				return 'first'
			},
			async () => 'second'
		])

		expect(results).toEqual(['first', 'second'])
	})

	test('supports pause, start, and autoStart false', async () => {
		const queue = new PQueue({ autoStart: false })
		let didRun = false
		const task = queue.add(async () => {
			didRun = true
		})

		await promiseTimeout(0)
		expect(didRun).toBe(false)
		expect(queue.isPaused).toBe(true)

		queue.start()
		await task
		expect(didRun).toBe(true)

		queue.pause()
		expect(queue.isPaused).toBe(true)
	})

	test('waits for empty, idle, pending zero, and size less than', async () => {
		const queue = new PQueue({ concurrency: 1 })
		const started: string[] = []

		const first = queue.add(async () => {
			started.push('first')
			await promiseTimeout(10)
		})
		const second = queue.add(async () => {
			started.push('second')
			await promiseTimeout(1)
		})

		await queue.onSizeLessThan(1)
		expect(queue.size).toBe(0)
		await queue.onEmpty()
		await queue.onPendingZero()
		await queue.onIdle()
		await Promise.all([first, second])
		expect(started).toEqual(['first', 'second'])
	})

	test('clears queued tasks', async () => {
		const queue = new PQueue({ concurrency: 1 })
		let ranSecond = false

		const first = queue.add(async () => {
			await promiseTimeout(10)
		})
		queue.add(async () => {
			ranSecond = true
		})

		expect(queue.size).toBe(1)
		queue.clear()
		await first
		await queue.onIdle()
		expect(ranSecond).toBe(false)
		expect(queue.size).toBe(0)
	})

	test('runs higher priority tasks first and can update priority', async () => {
		const queue = new PQueue({ concurrency: 1, autoStart: false })
		const order: string[] = []

		queue.add(async () => order.push('low'), { priority: 0, id: 'low' })
		queue.add(async () => order.push('medium'), { priority: 1, id: 'medium' })
		queue.add(async () => order.push('promoted'), {
			priority: 0,
			id: 'promoted'
		})
		queue.setPriority('promoted', 2)

		queue.start()
		await queue.onIdle()

		expect(order).toEqual(['promoted', 'medium', 'low'])
		expect(queue.sizeBy({ priority: 1 })).toBe(0)
	})

	test('times out running tasks', async () => {
		const queue = new PQueue({ timeout: 1 })

		await expect(
			queue.add(async () => promiseTimeout(20))
		).rejects.toBeInstanceOf(TimeoutError)
	})

	test('removes aborted queued tasks', async () => {
		const queue = new PQueue({ concurrency: 1 })
		const controller = new AbortController()

		const first = queue.add(async () => {
			await promiseTimeout(10)
		})
		const second = queue.add(async () => 'second', {
			signal: controller.signal
		})

		controller.abort(new Error('aborted'))

		await expect(second).rejects.toThrow('aborted')
		await first
		expect(queue.size).toBe(0)
	})

	test('rejects running tasks when signal aborts', async () => {
		const queue = new PQueue()
		const controller = new AbortController()

		const task = queue.add(async () => promiseTimeout(20), {
			signal: controller.signal
		})

		controller.abort(new Error('running aborted'))

		await expect(task).rejects.toThrow('running aborted')
	})

	test('rate limits fixed windows and strict mode', async () => {
		const fixed = new PQueue({ intervalCap: 1, interval: 20 })
		const fixedStartedAt: number[] = []

		await Promise.all([
			fixed.add(async () => fixedStartedAt.push(Date.now())),
			fixed.add(async () => fixedStartedAt.push(Date.now()))
		])

		expect(fixedStartedAt[1]! - fixedStartedAt[0]!).toBeGreaterThanOrEqual(15)

		const strict = new PQueue({ intervalCap: 1, interval: 20, strict: true })
		const strictStartedAt: number[] = []

		await Promise.all([
			strict.add(async () => strictStartedAt.push(Date.now())),
			strict.add(async () => strictStartedAt.push(Date.now()))
		])

		expect(strictStartedAt[1]! - strictStartedAt[0]!).toBeGreaterThanOrEqual(15)
	})

	test('emits lifecycle events and reports running tasks', async () => {
		const queue = new PQueue({ concurrency: 1, intervalCap: 1, interval: 10 })
		const events: string[] = []

		queue.on('add', () => events.push('add'))
		queue.on('active', () => events.push('active'))
		queue.on('completed', () => events.push('completed'))
		queue.on('next', () => events.push('next'))
		queue.on('empty', () => events.push('empty'))
		queue.on('idle', () => events.push('idle'))
		queue.on('rateLimit', () => events.push('rateLimit'))
		queue.on('rateLimitCleared', () => events.push('rateLimitCleared'))

		const task = queue.add(
			async () => {
				expect(queue.runningTasks).toHaveLength(1)
				expect(queue.isSaturated).toBe(false)
				await promiseTimeout(1)
				return 'done'
			},
			{ id: 'task' }
		)

		await expect(task).resolves.toBe('done')
		await queue.onIdle()

		expect(events).toContain('add')
		expect(events).toContain('active')
		expect(events).toContain('completed')
		expect(events).toContain('next')
		expect(events).toContain('empty')
		expect(events).toContain('idle')
	})

	test('onError rejects when a task fails', async () => {
		const queue = new PQueue()
		const error = new Error('failed')
		const onError = queue.onError()

		queue
			.add(async () => {
				throw error
			})
			.catch(() => {})

		await expect(onError).rejects.toBe(error)
	})

	test('PriorityQueue heap preserves priority order, strict FIFO ties, setPriority, remove, and filter options', () => {
		const pq = new PriorityQueue()
		const order: string[] = []
		const make = (label: string) => () => order.push(label)

		pq.enqueue(make('p0-1'), { id: 'a', priority: 0, timeout: 100 })
		pq.enqueue(make('p0-2'), { id: 'b', priority: 0, timeout: 200 })
		pq.enqueue(make('p5-1'), { id: 'c', priority: 5, timeout: 100 })
		pq.enqueue(make('p5-2'), { id: 'd', priority: 5, timeout: 200 })
		pq.enqueue(make('p-1'), { id: 'e', priority: -1, timeout: 100 })

		expect(pq.size).toBe(5)
		expect(pq.filter({ timeout: 100 })).toHaveLength(3)
		expect(pq.filter({ priority: 5, timeout: 200 })).toHaveLength(1)

		// Demote c to 0 -> lands after existing priority-0 items (a, b).
		pq.setPriority('c', 0)
		// Remove middle item b.
		pq.remove('b')
		// Promote e to 10 -> runs first.
		pq.setPriority('e', 10)
		expect(() => pq.setPriority('missing', 1)).toThrow(ReferenceError)

		while (pq.size > 0) {
			pq.dequeue()?.()
		}
		expect(order).toEqual(['p-1', 'p5-2', 'p0-1', 'p5-1'])
		expect(pq.dequeue()).toBeUndefined()
	})

	test('PriorityQueue matches reference ordering across randomized enqueue/setPriority/remove/dequeue', () => {
		const pq = new PriorityQueue()
		const ref: {
			id: string
			priority: number
			seq: number
			run: RunFunction
		}[] = []
		let seq = 0
		let state = 42
		const nextInt = (max: number) => {
			state = (state * 1103515245 + 12345) & 0x7fffffff
			return state % max
		}

		for (let step = 0; step < 300; step++) {
			const op = nextInt(10)
			if (op < 5 || ref.length === 0) {
				const id = `id-${step}`
				const priority = nextInt(11) - 5
				const run = () => id
				pq.enqueue(run, { id, priority })
				ref.push({ id, priority, seq: seq++, run })
			} else if (op < 7) {
				const pick = ref[nextInt(ref.length)]!
				const priority = nextInt(11) - 5
				pq.setPriority(pick.id, priority)
				pick.priority = priority
				pick.seq = seq++
			} else if (op < 8) {
				const idx = nextInt(ref.length)
				const [removed] = ref.splice(idx, 1)
				pq.remove(removed!.id)
			} else {
				ref.sort((a, b) =>
					a.priority !== b.priority ? b.priority - a.priority : a.seq - b.seq
				)
				const expected = ref.shift()!.run
				expect(pq.dequeue()).toBe(expected)
			}
			expect(pq.size).toBe(ref.length)
		}

		ref.sort((a, b) =>
			a.priority !== b.priority ? b.priority - a.priority : a.seq - b.seq
		)
		while (ref.length > 0) {
			expect(pq.dequeue()).toBe(ref.shift()!.run)
		}
		expect(pq.size).toBe(0)
	})

	test('sizeBy supports filtering by timeout', () => {
		const queue = new PQueue({ autoStart: false, timeout: 250 })
		void queue.add(() => 'a')
		void queue.add(() => 'b', { timeout: 500 })
		void queue.add(() => 'c', { timeout: 500, priority: 2 })

		expect(queue.sizeBy({ timeout: 250 })).toBe(1)
		expect(queue.sizeBy({ timeout: 500 })).toBe(2)
		expect(queue.sizeBy({ timeout: 500, priority: 2 })).toBe(1)
		queue.clear()
	})

	test('clear() detaches queued AbortSignal listeners and prevents phantom aborts', () => {
		const queue = new PQueue({ autoStart: false })
		const controller = new AbortController()
		let removed = 0
		const origRemove = controller.signal.removeEventListener.bind(
			controller.signal
		)
		controller.signal.removeEventListener = (
			...args: Parameters<AbortSignal['removeEventListener']>
		) => {
			if (args[0] === 'abort') removed++
			origRemove(...args)
		}

		let nextAfterClear = 0
		void queue.add(() => 'discarded', { signal: controller.signal })
		queue.clear()
		expect(removed).toBe(1)

		queue.on('next', () => {
			nextAfterClear++
		})
		controller.abort(new Error('late abort'))
		expect(nextAfterClear).toBe(0)
	})

	test('aborting the last rate-limited queued task clears isRateLimited and resolves onRateLimitCleared', async () => {
		const queue = new PQueue({ intervalCap: 1, interval: 5000 })
		const controller = new AbortController()

		await queue.add(() => 'first')
		const second = queue.add(() => 'second', { signal: controller.signal })

		expect(queue.isRateLimited).toBe(true)
		const cleared = queue.onRateLimitCleared()

		controller.abort(new Error('cancelled while rate-limited'))
		await expect(second).rejects.toThrow('cancelled while rate-limited')
		await cleared
		expect(queue.isRateLimited).toBe(false)
		queue.clear()
	})

	test('custom queue without remove skips aborted queued tasks cleanly', async () => {
		class SimpleQueue implements Queue<RunFunction, QueueAddOptions> {
			readonly #items: RunFunction[] = []
			enqueue(run: RunFunction) {
				this.#items.push(run)
			}
			dequeue() {
				return this.#items.shift()
			}
			filter() {
				return [...this.#items]
			}
			setPriority() {}
			get size() {
				return this.#items.length
			}
		}

		const queue = new PQueue({ concurrency: 1, queueClass: SimpleQueue })
		const gate = Promise.withResolvers<void>()
		const controller = new AbortController()
		const ran: string[] = []
		let activeEvents = 0
		queue.on('active', () => {
			activeEvents++
		})

		const first = queue.add(async () => {
			ran.push('first')
			await gate.promise
			return 'first'
		})
		const aborted = queue.add(
			() => {
				ran.push('aborted')
				return 'aborted'
			},
			{ signal: controller.signal }
		)
		const third = queue.add(() => {
			ran.push('third')
			return 'third'
		})

		controller.abort(new Error('skip me'))
		await expect(aborted).rejects.toThrow('skip me')

		gate.resolve()
		expect(await Promise.all([first, third])).toEqual(['first', 'third'])
		await queue.onIdle()
		expect(ran).toEqual(['first', 'third'])
		expect(activeEvents).toBe(2)
	})

	test('onSizeLessThan resolves on active when paused queue starts and validates limit', async () => {
		const queue = new PQueue({ concurrency: 2, autoStart: false })
		await expect(queue.onSizeLessThan(0)).rejects.toThrow('0')
		await expect(queue.onSizeLessThan(-1)).rejects.toThrow('-1')
		await expect(queue.onSizeLessThan(Number.NaN)).rejects.toThrow('NaN')

		const gate = Promise.withResolvers<void>()
		const t1 = queue.add(() => gate.promise)
		const t2 = queue.add(() => gate.promise)
		expect(queue.size).toBe(2)

		let resolved = false
		const waiting = queue.onSizeLessThan(2).then(() => {
			resolved = true
		})

		// Starting dequeues both tasks (emitting 'active') while both are still pending.
		queue.start()
		await waiting
		expect(resolved).toBe(true)
		expect(queue.size).toBe(0)
		expect(queue.pending).toBe(2)

		gate.resolve()
		await Promise.all([t1, t2])
	})

	test('rejects immediately when task synchronously aborts its signal before settling', async () => {
		const queue = new PQueue()
		const controller = new AbortController()
		const reason = new Error('sync abort inside fn')

		const task = queue.add(
			() => {
				controller.abort(reason)
				return new Promise<never>(() => {})
			},
			{ signal: controller.signal }
		)

		await expect(task).rejects.toBe(reason)
	})

	test('validates priority, timeout getter/setter, and names bad values in all validation errors', async () => {
		expect(() => new PQueue({ concurrency: 0 })).toThrow('0')
		expect(() => new PQueue({ intervalCap: 0 })).toThrow('0')
		expect(() => new PQueue({ interval: -5 })).toThrow('-5')
		expect(() => new PQueue({ strict: true, interval: 0 })).toThrow('0')
		expect(() => new PQueue({ strict: true, interval: 10 })).toThrow('Infinity')
		expect(() => new PQueue({ timeout: 0 })).toThrow('0')
		expect(() => new PQueue({ timeout: Number.NaN })).toThrow('NaN')
		expect(() => new PQueue({ timeout: Number.POSITIVE_INFINITY })).toThrow(
			'Infinity'
		)

		const queue = new PQueue({ timeout: 100 })
		expect(queue.timeout).toBe(100)
		expect(() => {
			queue.concurrency = Number.NaN
		}).toThrow('NaN')
		expect(() => {
			queue.timeout = -1
		}).toThrow('-1')
		expect(() => {
			queue.timeout = Number.NaN
		}).toThrow('NaN')
		expect(() => {
			queue.timeout = Number.POSITIVE_INFINITY
		}).toThrow('Infinity')
		queue.timeout = undefined
		expect(queue.timeout).toBeUndefined()

		await expect(
			queue.add(() => 'x', { priority: Number.NaN })
		).rejects.toThrow('NaN')
		await expect(
			queue.add(() => 'x', { priority: Number.POSITIVE_INFINITY })
		).rejects.toThrow('Infinity')
		await expect(queue.add(() => 'x', { timeout: -2 })).rejects.toThrow('-2')
		expect(() => queue.setPriority('x', Number.NaN)).toThrow('NaN')
	})

	test('compile-time types for PQueue accept sync/async union tasks and exactOptionalPropertyTypes', () => {
		const _typeCheck = async () => {
			const queue = new PQueue({
				concurrency: undefined,
				autoStart: undefined,
				timeout: undefined,
				intervalCap: undefined,
				interval: undefined,
				strict: undefined,
				carryoverIntervalCount: undefined
			})

			const maybeAsync = (flag: boolean): Promise<string> | string =>
				flag ? Promise.resolve('async') : 'sync'

			const a: string = await queue.add(({ signal }) => {
				const s: AbortSignal | undefined = signal
				void s
				return maybeAsync(true)
			})
			const b: number = await queue.add(() => 42)
			// @ts-expect-error add preserves inferred string result type
			const _bad: number = await queue.add(() => maybeAsync(false))
			// @ts-expect-error concurrency must be a number
			new PQueue({ concurrency: '2' })
			void a
			void b
			void _bad
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

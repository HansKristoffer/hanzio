export type RunFunction = () => Promise<unknown> | unknown

export type Queue<Element, Options> = {
	size: number
	filter: (options: Readonly<Partial<Options>>) => Element[]
	dequeue: () => Element | undefined
	enqueue: (run: Element, options?: Partial<Options>) => void
	setPriority: (id: string, priority: number) => void
	remove?: ((id: string) => void) | undefined
}

export type TaskOptions = {
	readonly signal?: AbortSignal | undefined
}

type TimeoutOptions = {
	timeout?: number | undefined
}

export type QueueAddOptions = {
	readonly priority?: number | undefined
	id?: string | undefined
} & TaskOptions &
	TimeoutOptions

export type Options<
	QueueType extends Queue<RunFunction, QueueOptions> = PriorityQueue,
	QueueOptions extends QueueAddOptions = QueueAddOptions
> = {
	readonly concurrency?: number | undefined
	readonly autoStart?: boolean | undefined
	readonly queueClass?: (new () => QueueType) | undefined
	readonly intervalCap?: number | undefined
	readonly interval?: number | undefined
	readonly carryoverIntervalCount?: boolean | undefined
	readonly carryoverConcurrencyCount?: boolean | undefined
	readonly strict?: boolean | undefined
} & TimeoutOptions

type Task<TaskResultType> = (
	options: TaskOptions
) => PromiseLike<TaskResultType> | TaskResultType

type EventMap = {
	active: []
	idle: []
	empty: []
	add: []
	next: []
	completed: [unknown]
	error: [unknown]
	pendingZero: []
	rateLimit: []
	rateLimitCleared: []
}

type EventName = keyof EventMap
type Listener<Event extends EventName> = (
	...arguments_: EventMap[Event]
) => void

export class TimeoutError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TimeoutError'
	}
}

export type PriorityQueueOptions = {
	priority?: number | undefined
} & QueueAddOptions

type HeapItem = PriorityQueueOptions & {
	priority: number
	run: RunFunction
	seq: number
}

export class PriorityQueue implements Queue<RunFunction, PriorityQueueOptions> {
	readonly #heap: HeapItem[] = []
	readonly #idToIndex = new Map<string, number>()
	#seq = 0

	enqueue(run: RunFunction, options: Partial<PriorityQueueOptions> = {}): void {
		const element: HeapItem = {
			...options,
			priority: options.priority ?? 0,
			run,
			seq: this.#seq++
		}

		const index = this.#heap.length
		this.#heap.push(element)
		if (element.id !== undefined) {
			this.#idToIndex.set(element.id, index)
		}
		this.#siftUp(index)
	}

	dequeue(): RunFunction | undefined {
		if (this.#heap.length === 0) {
			return undefined
		}

		return this.#removeAt(0).run
	}

	filter(options: Readonly<Partial<PriorityQueueOptions>>): RunFunction[] {
		const entries = Object.entries(options)
		if (entries.length === 0) {
			return this.#heap.map((item) => item.run)
		}

		const matches: RunFunction[] = []
		for (const item of this.#heap) {
			let matched = true
			for (const [key, value] of entries) {
				if (item[key as keyof PriorityQueueOptions] !== value) {
					matched = false
					break
				}
			}
			if (matched) {
				matches.push(item.run)
			}
		}

		return matches
	}

	setPriority(id: string, priority: number): void {
		const index = this.#idToIndex.get(id)

		if (index === undefined) {
			throw new ReferenceError(
				`No promise function with the id "${id}" exists in the queue.`
			)
		}

		const item = this.#heap[index]!
		item.priority = priority
		// Re-stamp seq so reprioritized items land after existing items of the same priority.
		item.seq = this.#seq++
		const movedIndex = this.#siftUp(index)
		if (movedIndex === index) {
			this.#siftDown(index)
		}
	}

	remove(id: string): void {
		const index = this.#idToIndex.get(id)

		if (index !== undefined) {
			this.#removeAt(index)
		}
	}

	get size(): number {
		return this.#heap.length
	}

	// Higher priority first; ties broken by earliest insertion sequence (strict FIFO).
	#hasHigherOrder(a: HeapItem, b: HeapItem): boolean {
		return a.priority !== b.priority ? a.priority > b.priority : a.seq < b.seq
	}

	#swap(i: number, j: number): void {
		const a = this.#heap[i]!
		const b = this.#heap[j]!
		this.#heap[i] = b
		this.#heap[j] = a
		const aTracked = a.id !== undefined && this.#idToIndex.get(a.id) === i
		const bTracked = b.id !== undefined && this.#idToIndex.get(b.id) === j
		if (aTracked) this.#idToIndex.set(a.id!, j)
		if (bTracked) this.#idToIndex.set(b.id!, i)
	}

	#siftUp(index: number): number {
		let current = index
		while (current > 0) {
			const parent = (current - 1) >>> 1
			if (!this.#hasHigherOrder(this.#heap[current]!, this.#heap[parent]!)) {
				break
			}
			this.#swap(current, parent)
			current = parent
		}
		return current
	}

	#siftDown(index: number): void {
		let current = index
		const length = this.#heap.length
		while (true) {
			const left = current * 2 + 1
			const right = left + 1
			let best = current
			if (
				left < length &&
				this.#hasHigherOrder(this.#heap[left]!, this.#heap[best]!)
			) {
				best = left
			}
			if (
				right < length &&
				this.#hasHigherOrder(this.#heap[right]!, this.#heap[best]!)
			) {
				best = right
			}
			if (best === current) {
				break
			}
			this.#swap(current, best)
			current = best
		}
	}

	#removeAt(index: number): HeapItem {
		const removed = this.#heap[index]!
		const lastIndex = this.#heap.length - 1
		const last = this.#heap.pop()!

		if (removed.id !== undefined && this.#idToIndex.get(removed.id) === index) {
			this.#idToIndex.delete(removed.id)
		}

		if (index < lastIndex) {
			this.#heap[index] = last
			if (last.id !== undefined && this.#idToIndex.get(last.id) === lastIndex) {
				this.#idToIndex.set(last.id, index)
			}
			const movedIndex = this.#siftUp(index)
			if (movedIndex === index) {
				this.#siftDown(index)
			}
		}

		return removed
	}
}

export default class PQueue<
	QueueType extends Queue<RunFunction, EnqueueOptionsType> = PriorityQueue,
	EnqueueOptionsType extends QueueAddOptions = QueueAddOptions
> {
	readonly #listeners = new Map<EventName, Set<Listener<EventName>>>()
	readonly #queuedAbortCleanups = new Set<() => void>()
	readonly #abortedRuns = new WeakSet<RunFunction>()
	#queue: QueueType
	readonly #queueClass: new () => QueueType
	#pending = 0
	#concurrency: number
	#isPaused: boolean
	readonly #intervalCap: number
	readonly #interval: number
	readonly #carryoverIntervalCount: boolean
	readonly #strict: boolean
	#intervalCount = 0
	#intervalEnd = 0
	#intervalTimer: ReturnType<typeof setTimeout> | undefined
	#strictTimestamps: number[] = []
	#strictHead = 0
	#rateLimited = false
	#idCounter = 1n
	readonly #runningTasks = new Map<
		symbol,
		{
			id?: string | undefined
			priority: number
			startTime: number
			timeout?: number | undefined
		}
	>()
	#timeout: number | undefined

	constructor(options: Options<QueueType, EnqueueOptionsType> = {}) {
		const {
			concurrency = Number.POSITIVE_INFINITY,
			autoStart = true,
			// The default is PriorityQueue, which TypeScript cannot prove is a QueueType.
			queueClass = PriorityQueue as unknown as new () => QueueType,
			intervalCap = Number.POSITIVE_INFINITY,
			interval = 0,
			carryoverIntervalCount,
			carryoverConcurrencyCount,
			strict = false,
			timeout
		} = options

		assertConcurrency(concurrency)

		if (!(typeof intervalCap === 'number' && intervalCap >= 1)) {
			throw new TypeError(
				`Expected \`intervalCap\` to be a number from 1 and up, got ${intervalCap}`
			)
		}

		if (
			!(
				typeof interval === 'number' &&
				Number.isFinite(interval) &&
				interval >= 0
			)
		) {
			throw new TypeError(
				`Expected \`interval\` to be a finite number >= 0, got ${interval}`
			)
		}

		if (strict && interval === 0) {
			throw new TypeError(
				`The \`strict\` option requires a non-zero \`interval\`, got ${interval}`
			)
		}

		if (strict && intervalCap === Number.POSITIVE_INFINITY) {
			throw new TypeError(
				`The \`strict\` option requires a finite \`intervalCap\`, got ${intervalCap}`
			)
		}

		assertTimeout(timeout)

		this.#queueClass = queueClass
		this.#queue = new queueClass()
		this.#concurrency = concurrency
		this.#isPaused = !autoStart
		this.#intervalCap = intervalCap
		this.#interval = interval
		this.#carryoverIntervalCount =
			carryoverIntervalCount ?? carryoverConcurrencyCount ?? false
		this.#strict = strict
		this.#timeout = timeout
	}

	on<Event extends EventName>(event: Event, listener: Listener<Event>): this {
		const listeners = this.#listeners.get(event) ?? new Set()
		listeners.add(listener as Listener<EventName>)
		this.#listeners.set(event, listeners)
		return this
	}

	off<Event extends EventName>(event: Event, listener: Listener<Event>): this {
		this.#listeners.get(event)?.delete(listener as Listener<EventName>)
		return this
	}

	emit<Event extends EventName>(
		event: Event,
		...arguments_: EventMap[Event]
	): boolean {
		const listeners = this.#listeners.get(event)

		if (!listeners || listeners.size === 0) {
			return false
		}

		for (const listener of [...listeners]) {
			listener(...(arguments_ as EventMap[EventName]))
		}

		return true
	}

	get concurrency(): number {
		return this.#concurrency
	}

	set concurrency(newConcurrency: number) {
		assertConcurrency(newConcurrency)

		this.#concurrency = newConcurrency
		this.#processQueue()
	}

	get timeout(): number | undefined {
		return this.#timeout
	}

	set timeout(value: number | undefined) {
		assertTimeout(value)
		this.#timeout = value
	}

	get size(): number {
		return this.#queue.size
	}

	sizeBy(options: Readonly<Partial<EnqueueOptionsType>>): number {
		return this.#queue.filter(options).length
	}

	get pending(): number {
		return this.#pending
	}

	get isPaused(): boolean {
		return this.#isPaused
	}

	get isRateLimited(): boolean {
		this.#updateRateLimitState()
		return this.#rateLimited
	}

	get isSaturated(): boolean {
		return (
			(this.#pending >= this.#concurrency && this.#queue.size > 0) ||
			(this.isRateLimited && this.#queue.size > 0)
		)
	}

	get runningTasks(): ReadonlyArray<{
		readonly id?: string | undefined
		readonly priority: number
		readonly startTime: number
		readonly timeout?: number | undefined
	}> {
		return [...this.#runningTasks.values()].map((task) => ({ ...task }))
	}

	setPriority(id: string, priority: number): void {
		assertPriority(priority)

		this.#queue.setPriority(id, priority)
	}

	async add<TaskResultType>(
		function_: Task<TaskResultType>,
		options: Partial<EnqueueOptionsType> = {}
	): Promise<TaskResultType> {
		if (options.priority !== undefined) {
			assertPriority(options.priority)
		}
		assertTimeout(options.timeout)

		const taskId = options.id ?? (this.#idCounter++).toString()
		const taskOptions = {
			timeout: this.#timeout,
			...options,
			id: taskId
		} as Partial<EnqueueOptionsType> & { id: string }

		return new Promise<TaskResultType>((resolve, reject) => {
			const { signal } = taskOptions
			const taskSymbol = Symbol(taskId)
			let didRun = false
			let aborted = false
			let queuedAbortHandler: (() => void) | undefined
			let runningAbortHandler: (() => void) | undefined

			const cleanupQueuedAbort = () => {
				if (queuedAbortHandler) {
					signal?.removeEventListener('abort', queuedAbortHandler)
					queuedAbortHandler = undefined
					this.#queuedAbortCleanups.delete(cleanupQueuedAbort)
				}
			}

			const run = async () => {
				if (aborted) {
					return
				}
				didRun = true
				cleanupQueuedAbort()
				this.#pending++
				this.#runningTasks.set(taskSymbol, {
					id: taskId,
					priority: taskOptions.priority ?? 0,
					startTime: Date.now(),
					timeout: taskOptions.timeout
				})

				try {
					signal?.throwIfAborted()
					const operation = Promise.resolve(function_({ signal }))
					const result = await this.#withTimeoutAndAbort(
						operation,
						taskOptions,
						(listener) => {
							runningAbortHandler = listener
						}
					)
					resolve(result)
					this.emit('completed', result)
				} catch (error) {
					reject(error)
					this.emit('error', error)
				} finally {
					if (runningAbortHandler) {
						signal?.removeEventListener('abort', runningAbortHandler)
					}

					this.#runningTasks.delete(taskSymbol)
					queueMicrotask(() => {
						this.#next()
					})
				}
			}

			if (signal?.aborted) {
				reject(signal.reason)
				return
			}

			if (signal) {
				// A task that has started is aborted by its running listener instead.
				queuedAbortHandler = () => {
					if (didRun) {
						return
					}

					aborted = true
					this.#abortedRuns.add(run)
					this.#queuedAbortCleanups.delete(cleanupQueuedAbort)
					queuedAbortHandler = undefined
					this.#queue.remove?.(taskId)
					reject(signal.reason)
					this.emit('next')
					this.#processQueue()
				}
				signal.addEventListener('abort', queuedAbortHandler, { once: true })
				this.#queuedAbortCleanups.add(cleanupQueuedAbort)
			}

			this.#queue.enqueue(run, taskOptions)
			this.emit('add')
			this.#processQueue()
		})
	}

	async addAll<TaskResultsType>(
		functions: ReadonlyArray<Task<TaskResultsType>>,
		options?: Partial<EnqueueOptionsType>
	): Promise<TaskResultsType[]> {
		return Promise.all(
			functions.map((function_) => this.add(function_, options))
		)
	}

	start(): this {
		if (!this.#isPaused) {
			return this
		}

		this.#isPaused = false
		this.#processQueue()
		return this
	}

	pause(): void {
		this.#isPaused = true
	}

	clear(): void {
		for (const cleanup of [...this.#queuedAbortCleanups]) {
			cleanup()
		}
		this.#queuedAbortCleanups.clear()
		this.#queue = new this.#queueClass()
		this.#clearIntervalTimer()
		this.#updateRateLimitState()
		this.emit('empty')

		if (this.#pending === 0) {
			this.emit('idle')
		}

		this.emit('next')
	}

	async onEmpty(): Promise<void> {
		if (this.#queue.size === 0) {
			return
		}

		await this.#onEvent('empty')
	}

	async onIdle(): Promise<void> {
		if (this.#queue.size === 0 && this.#pending === 0) {
			return
		}

		await this.#onEvent('idle')
	}

	async onPendingZero(): Promise<void> {
		if (this.#pending === 0) {
			return
		}

		await this.#onEvent('pendingZero')
	}

	async onRateLimit(): Promise<void> {
		if (this.isRateLimited) {
			return
		}

		await this.#onEvent('rateLimit')
	}

	async onRateLimitCleared(): Promise<void> {
		if (!this.isRateLimited) {
			return
		}

		await this.#onEvent('rateLimitCleared')
	}

	onError(): Promise<never> {
		return new Promise<never>((_resolve, reject) => {
			const listener = (error: unknown) => {
				this.off('error', listener)
				reject(error)
			}

			this.on('error', listener)
		})
	}

	async onSizeLessThan(limit: number): Promise<void> {
		if (!(typeof limit === 'number' && limit > 0)) {
			throw new TypeError(
				`Expected \`limit\` to be a number greater than 0, got ${limit}`
			)
		}

		if (this.#queue.size < limit) {
			return
		}

		await new Promise<void>((resolve) => {
			const listener = () => {
				if (this.#queue.size >= limit) {
					return
				}

				this.off('active', listener)
				this.off('next', listener)
				resolve()
			}

			this.on('active', listener)
			this.on('next', listener)
		})
	}

	#onEvent(event: EventName, filter?: () => boolean): Promise<void> {
		return new Promise((resolve) => {
			const listener = () => {
				if (filter && !filter()) {
					return
				}

				this.off(event, listener)
				resolve()
			}

			this.on(event, listener)
		})
	}

	async #withTimeoutAndAbort<TaskResultType>(
		operation: Promise<TaskResultType>,
		options: Partial<EnqueueOptionsType>,
		setAbortListener: (listener: () => void) => void
	): Promise<TaskResultType> {
		const { signal, timeout } = options
		const races: Array<Promise<TaskResultType>> = [operation]
		let timeoutId: ReturnType<typeof setTimeout> | undefined

		if (timeout) {
			races.push(
				new Promise<never>((_resolve, reject) => {
					timeoutId = setTimeout(() => {
						reject(new TimeoutError(`Task timed out after ${timeout}ms`))
					}, timeout)
				})
			)
		}

		if (signal) {
			races.push(
				new Promise<never>((_resolve, reject) => {
					if (signal.aborted) {
						reject(signal.reason)
						return
					}

					const listener = () => {
						reject(signal.reason)
					}

					setAbortListener(listener)
					signal.addEventListener('abort', listener, { once: true })
				})
			)
		}

		try {
			return await Promise.race(races)
		} finally {
			if (timeoutId) {
				clearTimeout(timeoutId)
			}
		}
	}

	#next(): void {
		this.#pending--

		if (this.#pending === 0) {
			this.emit('pendingZero')
		}

		this.#processQueue()
		this.emit('next')
	}

	#processQueue(): void {
		while (this.#tryToStartAnother()) {}
		this.#updateRateLimitState()
	}

	#tryToStartAnother(): boolean {
		if (this.#queue.size === 0) {
			this.#clearIntervalTimer()
			this.emit('empty')

			if (this.#pending === 0) {
				this.emit('idle')
			}

			return false
		}

		if (
			this.#isPaused ||
			this.#pending >= this.#concurrency ||
			!this.#doesIntervalAllowAnother()
		) {
			return false
		}

		const job = this.#queue.dequeue()

		if (!job) {
			return false
		}

		if (this.#abortedRuns.has(job)) {
			this.#abortedRuns.delete(job)
			return true
		}

		this.#consumeIntervalSlot()
		this.emit('active')
		job()
		return true
	}

	#doesIntervalAllowAnother(): boolean {
		if (
			this.#intervalCap === Number.POSITIVE_INFINITY ||
			this.#interval === 0
		) {
			return true
		}

		const now = Date.now()

		if (this.#strict) {
			while (
				this.#strictHead < this.#strictTimestamps.length &&
				now - this.#strictTimestamps[this.#strictHead]! >= this.#interval
			) {
				this.#strictHead++
			}

			if (this.#strictHead === this.#strictTimestamps.length) {
				this.#strictTimestamps.length = 0
				this.#strictHead = 0
			} else if (
				this.#strictHead >= 1024 &&
				this.#strictHead * 2 >= this.#strictTimestamps.length
			) {
				this.#strictTimestamps = this.#strictTimestamps.slice(this.#strictHead)
				this.#strictHead = 0
			}

			if (
				this.#strictTimestamps.length - this.#strictHead <
				this.#intervalCap
			) {
				return true
			}

			// At the cap there is a timestamp to wait on, because intervalCap is at least 1.
			const oldest = this.#strictTimestamps[this.#strictHead]!
			this.#scheduleIntervalResume(this.#interval - (now - oldest))
			return false
		}

		if (this.#intervalEnd === 0 || now >= this.#intervalEnd) {
			this.#intervalCount = this.#carryoverIntervalCount ? this.#pending : 0
			this.#intervalEnd = now + this.#interval
		}

		if (this.#intervalCount < this.#intervalCap) {
			return true
		}

		this.#scheduleIntervalResume(this.#intervalEnd - now)
		return false
	}

	#consumeIntervalSlot(): void {
		if (
			this.#intervalCap === Number.POSITIVE_INFINITY ||
			this.#interval === 0
		) {
			return
		}

		if (this.#strict) {
			this.#strictTimestamps.push(Date.now())
			return
		}

		this.#intervalCount++
	}

	#scheduleIntervalResume(delay: number): void {
		if (this.#intervalTimer) {
			return
		}

		this.#intervalTimer = setTimeout(
			() => {
				this.#intervalTimer = undefined
				this.#processQueue()
			},
			Math.max(0, delay)
		)
	}

	#clearIntervalTimer(): void {
		if (this.#intervalTimer) {
			clearTimeout(this.#intervalTimer)
			this.#intervalTimer = undefined
		}
	}

	#updateRateLimitState(): void {
		const previous = this.#rateLimited
		const isRateLimited =
			this.#queue.size > 0 &&
			this.#intervalCap !== Number.POSITIVE_INFINITY &&
			this.#interval > 0 &&
			!this.#doesIntervalAllowAnother()

		this.#rateLimited = isRateLimited

		if (previous !== isRateLimited) {
			this.emit(isRateLimited ? 'rateLimit' : 'rateLimitCleared')
		}
	}
}

export { PQueue }

function assertConcurrency(value: number): void {
	if (!(typeof value === 'number' && value >= 1)) {
		throw new TypeError(
			`Expected \`concurrency\` to be a number from 1 and up, got ${value}`
		)
	}
}

function assertPriority(value: number): void {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new TypeError(
			`Expected \`priority\` to be a finite number, got ${value}`
		)
	}
}

function assertTimeout(value: number | undefined): void {
	if (
		value !== undefined &&
		!(typeof value === 'number' && Number.isFinite(value) && value > 0)
	) {
		throw new TypeError(
			`Expected \`timeout\` to be a positive finite number, got ${value}`
		)
	}
}

import { describe, expect, test } from 'bun:test'
import {
	createSseKeepAliveTransform,
	SSE_KEEPALIVE_COMMENT,
	withSseKeepAlive
} from '.'

type Scheduled = { at: number; fn: () => void; id: number }

function createFakeTimers() {
	let now = 0
	let nextId = 1
	const timers: Scheduled[] = []

	return {
		now: () => now,
		pendingCount: () => timers.length,
		setTimeout(fn: () => void, ms: number) {
			const id = nextId++
			timers.push({ at: now + ms, fn, id })
			return id
		},
		clearTimeout(id: number) {
			const index = timers.findIndex((timer) => timer.id === id)
			if (index >= 0) timers.splice(index, 1)
		},
		advance(ms: number) {
			now += ms
			const due = timers
				.filter((timer) => timer.at <= now)
				.sort((a, b) => a.at - b.at)
			for (const timer of due) {
				const index = timers.indexOf(timer)
				if (index >= 0) {
					timers.splice(index, 1)
					timer.fn()
				}
			}
		}
	}
}

describe('createSseKeepAliveTransform', () => {
	test('emits a comment immediately and again after silence', async () => {
		const clock = createFakeTimers()
		const transform = createSseKeepAliveTransform(1_000, clock)
		const writer = transform.writable.getWriter()
		const reader = transform.readable.getReader()

		const first = await reader.read()
		expect(first.value).toEqual(SSE_KEEPALIVE_COMMENT)

		clock.advance(1_000)
		const second = await reader.read()
		expect(second.value).toEqual(SSE_KEEPALIVE_COMMENT)

		await writer.close()
		await reader.cancel()
	})

	test('does not emit comments while data keeps flowing', async () => {
		const clock = createFakeTimers()
		const transform = createSseKeepAliveTransform(1_000, clock)
		const writer = transform.writable.getWriter()
		const reader = transform.readable.getReader()

		await reader.read()
		const payload = new TextEncoder().encode('data: hello\n\n')
		const dataRead = reader.read()
		await writer.write(payload)
		const data = await dataRead
		expect(data.value).toEqual(payload)

		let resolvedEarly = false
		const next = reader.read().then((result) => {
			resolvedEarly = true
			return result
		})
		clock.advance(999)
		await Promise.resolve()
		expect(resolvedEarly).toBe(false)
		clock.advance(1)
		const afterSilence = await next
		expect(afterSilence.value).toEqual(SSE_KEEPALIVE_COMMENT)

		await writer.close()
		await reader.cancel()
	})

	test('clears timer when the readable side is cancelled', async () => {
		const clock = createFakeTimers()
		const transform = createSseKeepAliveTransform(1_000, clock)
		const reader = transform.readable.getReader()

		await reader.read()
		expect(clock.pendingCount()).toBe(1)

		await reader.cancel()
		expect(clock.pendingCount()).toBe(0)

		clock.advance(5_000)
		expect(clock.pendingCount()).toBe(0)
	})

	test('validates intervalMs upfront', () => {
		for (const bad of [
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			2_147_483_648
		]) {
			expect(() => createSseKeepAliveTransform(bad)).toThrow(RangeError)
			expect(() => createSseKeepAliveTransform(bad)).toThrow(`got ${bad}`)
			expect(() => withSseKeepAlive(new Response(null), bad)).toThrow(
				RangeError
			)
		}
	})

	test('enqueues isolated copies of SSE_KEEPALIVE_COMMENT', async () => {
		const clock = createFakeTimers()
		const transform = createSseKeepAliveTransform(1_000, clock)
		const reader = transform.readable.getReader()

		const first = await reader.read()
		expect(first.value).toEqual(SSE_KEEPALIVE_COMMENT)
		expect(first.value).not.toBe(SSE_KEEPALIVE_COMMENT)
		first.value![0] = 0x00

		clock.advance(1_000)
		const second = await reader.read()
		expect(second.value).toEqual(new Uint8Array([0x3a, 0x0a, 0x0a]))
		expect(SSE_KEEPALIVE_COMMENT).toEqual(new Uint8Array([0x3a, 0x0a, 0x0a]))

		await reader.cancel()
	})

	test('skips keep-alive enqueue under backpressure and resumes once drained', async () => {
		const clock = createFakeTimers()
		const transform = createSseKeepAliveTransform(1_000, clock)
		const reader = transform.readable.getReader()

		// Advance many intervals without reading; queue must not grow past highWaterMark (16).
		for (let i = 0; i < 40; i += 1) {
			clock.advance(1_000)
		}

		let buffered = 0
		while (buffered < 16) {
			const chunk = await reader.read()
			expect(chunk.value).toEqual(SSE_KEEPALIVE_COMMENT)
			buffered += 1
		}

		// Queue is now empty: a read should wait until the next keep-alive tick.
		let settled = false
		const pending = reader.read().then((res) => {
			settled = true
			return res
		})
		await Promise.resolve()
		expect(settled).toBe(false)

		clock.advance(1_000)
		const resumed = await pending
		expect(resumed.value).toEqual(SSE_KEEPALIVE_COMMENT)

		await reader.cancel()
	})

	test('works with default timers without Illegal invocation', async () => {
		const transform = createSseKeepAliveTransform(20)
		const reader = transform.readable.getReader()
		const first = await reader.read()
		expect(first.value).toEqual(SSE_KEEPALIVE_COMMENT)
		await reader.cancel()
	})
})

describe('withSseKeepAlive', () => {
	test('sets anti-buffer headers, omits Connection, and removes Content-Length', () => {
		const response = withSseKeepAlive(
			new Response('ok', {
				headers: {
					'Content-Type': 'text/event-stream',
					'Content-Length': '2'
				}
			})
		)
		expect(response.headers.get('Cache-Control')).toBe('no-cache, no-transform')
		expect(response.headers.get('X-Accel-Buffering')).toBe('no')
		expect(response.headers.get('Connection')).toBeNull()
		expect(response.headers.get('Content-Type')).toBe('text/event-stream')
		expect(response.headers.get('Content-Length')).toBeNull()
	})

	test('preserves existing Cache-Control directives while ensuring no-cache and no-transform', () => {
		const cases = [
			['private, no-store', 'private, no-store, no-cache, no-transform'],
			['no-cache', 'no-cache, no-transform'],
			['no-transform, private', 'no-transform, private, no-cache'],
			['NO-CACHE, No-Transform', 'NO-CACHE, No-Transform'],
			[
				'private="a, b", no-store',
				'private="a, b", no-store, no-cache, no-transform'
			],
			[
				'no-cache="Set-Cookie", private',
				'no-cache="Set-Cookie", private, no-cache, no-transform'
			],
			[' , ', 'no-cache, no-transform']
		] as const

		for (const [input, expected] of cases) {
			const response = withSseKeepAlive(
				new Response(null, { headers: { 'Cache-Control': input } })
			)
			expect(response.headers.get('Cache-Control')).toBe(expected)
			expect(response.headers.get('Connection')).toBeNull()
		}
	})

	test('compile-time types: TextDecoderStream piping and typed timers', () => {
		const _typeCheck = (source: ReadableStream<Uint8Array<ArrayBuffer>>) => {
			const textStream: ReadableStream<string> = source
				.pipeThrough(createSseKeepAliveTransform())
				.pipeThrough(new TextDecoderStream())

			const clock = createFakeTimers()
			const typedTransform: TransformStream<
				Uint8Array<ArrayBuffer>,
				Uint8Array<ArrayBuffer>
			> = createSseKeepAliveTransform(1_000, clock)

			createSseKeepAliveTransform(1_000, {
				// @ts-expect-error setTimeout return type must match clearTimeout parameter
				setTimeout: () => 'timer-id',
				clearTimeout: (_id: number) => {}
			})

			void textStream
			void typedTransform
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

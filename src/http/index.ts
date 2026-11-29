/**
 * Byte-level SSE keep-alives. Empty `:` comments keep proxy and load-balancer
 * idle timers (Railway, nginx) from resetting a stream that goes quiet, such
 * as an LLM thinking or a slow tool call. Assumes idle pauses happen on SSE
 * event boundaries (after `\n\n`).
 */
const SSE_KEEPALIVE_INTERVAL_MS = 15_000
const MAX_INTERVAL_MS = 2_147_483_647
export const SSE_KEEPALIVE_COMMENT: Uint8Array<ArrayBuffer> =
	/* @__PURE__ */ new Uint8Array([0x3a, 0x0a, 0x0a])

export type SseKeepAliveTimers<Timer = ReturnType<typeof setTimeout>> = {
	setTimeout: (fn: () => void, ms: number) => Timer
	clearTimeout: (id: Timer) => void
}

const defaultTimers: SseKeepAliveTimers = {
	setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
	clearTimeout: (id) => globalThis.clearTimeout(id)
}

function assertIntervalMs(intervalMs: number): void {
	if (
		!Number.isFinite(intervalMs) ||
		intervalMs <= 0 ||
		intervalMs > MAX_INTERVAL_MS
	) {
		throw new RangeError(
			`intervalMs must be a positive finite number <= ${MAX_INTERVAL_MS}, got ${intervalMs}`
		)
	}
}

type CancelableTransformer<I, O> = Transformer<I, O> & {
	cancel?: (reason?: unknown) => void | PromiseLike<void>
}

/** Passes bytes through, writing a comment first and after every `intervalMs` of silence. */
export function createSseKeepAliveTransform<
	Timer = ReturnType<typeof setTimeout>,
	T extends ArrayBufferLike = ArrayBuffer
>(
	intervalMs = SSE_KEEPALIVE_INTERVAL_MS,
	timers: SseKeepAliveTimers<Timer> = defaultTimers as unknown as SseKeepAliveTimers<Timer>
): TransformStream<Uint8Array<T>, Uint8Array<T>> {
	assertIntervalMs(intervalMs)

	let timer: Timer | undefined
	let closed = false
	let enqueueKeepAlive: (() => void) | undefined

	const clear = () => {
		if (timer === undefined) return
		timers.clearTimeout(timer)
		timer = undefined
	}

	const arm = () => {
		clear()
		timer = timers.setTimeout(() => {
			enqueueKeepAlive?.()
		}, intervalMs)
	}

	// WHATWG Streams supports `cancel()` on transformers even though older DOM typings omit it.
	const transformer: CancelableTransformer<Uint8Array<T>, Uint8Array<T>> = {
		start(controller) {
			enqueueKeepAlive = () => {
				if (closed) return
				if ((controller.desiredSize ?? 0) > 0) {
					try {
						controller.enqueue(SSE_KEEPALIVE_COMMENT.slice() as Uint8Array<T>)
					} catch {
						closed = true
						clear()
						return
					}
				}
				arm()
			}
			// Immediate comment so the edge sees body bytes before the first
			// event, which can take a long time to arrive.
			enqueueKeepAlive()
		},
		transform(chunk, controller) {
			if (closed) return
			controller.enqueue(chunk)
			arm()
		},
		flush() {
			closed = true
			clear()
		},
		cancel() {
			closed = true
			clear()
		}
	}

	return new TransformStream<Uint8Array<T>, Uint8Array<T>>(
		transformer,
		{ highWaterMark: 16 },
		{ highWaterMark: 16 }
	)
}

function mergeCacheControl(existing: string | null): string {
	const directives: string[] = []
	if (existing) {
		// Split on commas outside quoted strings (e.g. `private="a, b"`).
		let start = 0
		let inQuotes = false
		let escaped = false
		for (let i = 0; i <= existing.length; i += 1) {
			const ch = existing[i]
			if (i === existing.length || (ch === ',' && !inQuotes)) {
				const part = existing.slice(start, i).trim()
				if (part) directives.push(part)
				start = i + 1
				continue
			}
			if (escaped) {
				escaped = false
			} else if (inQuotes && ch === '\\') {
				escaped = true
			} else if (ch === '"') {
				inQuotes = !inQuotes
			}
		}
	}

	const names = new Set(directives.map((d) => d.toLowerCase()))
	if (!names.has('no-cache')) directives.push('no-cache')
	if (!names.has('no-transform')) directives.push('no-transform')
	return directives.join(', ')
}

/**
 * Copies an SSE response with keep-alive comments in its body and headers that
 * stop proxies from buffering or transforming it. Assumes idle pauses happen on
 * SSE event boundaries.
 *
 * @example
 * return withSseKeepAlive(createUIMessageStreamResponse({ stream }))
 */
export function withSseKeepAlive(
	response: Response,
	intervalMs = SSE_KEEPALIVE_INTERVAL_MS
) {
	assertIntervalMs(intervalMs)

	const headers = new Headers(response.headers)
	headers.delete('Content-Length')
	headers.set('Cache-Control', mergeCacheControl(headers.get('Cache-Control')))
	headers.set('X-Accel-Buffering', 'no')
	const body = response.body
		? response.body.pipeThrough(
				createSseKeepAliveTransform<
					ReturnType<typeof setTimeout>,
					ArrayBufferLike
				>(intervalMs)
			)
		: response.body
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers
	})
}

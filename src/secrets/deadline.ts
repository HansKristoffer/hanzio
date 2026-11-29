import { SecretLoadError } from './errors'

export type SecretRequestOptions = {
	readonly timeoutMs?: number | undefined
	readonly signal?: AbortSignal | undefined
}

/**
 * Long enough for a startup load to ride out a short network outage, short
 * enough that a broken deployment still fails and restarts within a minute.
 */
export const DEFAULT_SECRET_TIMEOUT_MS = 60_000

/**
 * The longest timer a runtime accepts. A set's built-in loaders run under it,
 * so the set's signal, not a second timer, decides when they stop.
 */
export const MAX_SECRET_TIMEOUT_MS = 2_147_483_647

// Preserve internal deadline errors across nested boundaries while normalizing
// caller-supplied abort reasons so arbitrary values cannot leak secrets.
function normalizeAbortReason(signal: AbortSignal): SecretLoadError {
	return signal.reason instanceof SecretLoadError
		? signal.reason
		: new SecretLoadError('ABORTED', 'Secret loading was cancelled.')
}

/** Settle with `promise`, or reject with the signal's reason as soon as it aborts. */
export function raceAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason)

			return
		}

		const abort = () => reject(signal.reason)

		signal.addEventListener('abort', abort, { once: true })
		promise
			.then(resolve, reject)
			.finally(() => signal.removeEventListener('abort', abort))
	})
}

/** One deadline includes authentication, retries, body reads, and validation. */
export async function withSecretDeadline<T>(
	options: SecretRequestOptions,
	operation: (signal: AbortSignal) => Promise<T>
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS

	if (
		!Number.isFinite(timeoutMs) ||
		timeoutMs <= 0 ||
		timeoutMs > MAX_SECRET_TIMEOUT_MS
	) {
		throw new SecretLoadError(
			'CONFIGURATION',
			'Secret timeoutMs must be a positive finite timer duration.'
		)
	}

	if (options.signal?.aborted) {
		throw normalizeAbortReason(options.signal)
	}

	const controller = new AbortController()
	const cancel = () => {
		if (options.signal) {
			controller.abort(normalizeAbortReason(options.signal))
		}
	}

	options.signal?.addEventListener('abort', cancel, { once: true })

	const timer = setTimeout(
		() =>
			controller.abort(
				new SecretLoadError(
					'TIMEOUT',
					`Secret loading timed out after ${timeoutMs}ms.`
				)
			),
		timeoutMs
	)
	let rejectOnAbort: () => void = () => {}

	try {
		const aborted = new Promise<never>((_, reject) => {
			rejectOnAbort = () => reject(controller.signal.reason)
			controller.signal.addEventListener('abort', rejectOnAbort, { once: true })
		})

		// Reject promptly even if a custom loader ignores the abort signal.
		return await Promise.race([operation(controller.signal), aborted])
	} finally {
		// Neither completed loads nor failures should retain listeners or timers.
		clearTimeout(timer)
		options.signal?.removeEventListener('abort', cancel)
		controller.signal.removeEventListener('abort', rejectOnAbort)
	}
}

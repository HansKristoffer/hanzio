/** Thrown by `must` and `invariant` when no custom error is given. */
export class InvariantError extends Error {
	override name = 'InvariantError'
}

/** An error's message: Error → `message`, string → itself, `{ message: string }` → that, else `String(error)`. */
export function getErrorMessage(error: unknown, fallback = ''): string {
	let message: string
	if (typeof error === 'string') message = error
	else if (
		typeof error === 'object' &&
		error !== null &&
		'message' in error &&
		typeof error.message === 'string'
	)
		message = error.message
	else {
		try {
			message = String(error)
		} catch {
			// e.g. Object.create(null) has no toString
			message = ''
		}
	}
	return message || fallback
}

export type ToErrorOptions = {
	prefix?: string | undefined
	/**
	 * Attach the original value as `cause` (default `true`). Turn it off when
	 * errors go to a tracker and the original value is large or private.
	 */
	cause?: boolean | undefined
}

/**
 * Returns Errors unchanged and wraps anything else, with the original value
 * as `cause`. A `prefix` always wraps, as `${prefix}: ${message}` (or just
 * `prefix` when the message is empty). Pass the prefix alone or in options.
 */
export function toError(
	error: unknown,
	prefixOrOptions?: string | ToErrorOptions
): Error {
	const { prefix, cause = true } =
		typeof prefixOrOptions === 'string'
			? { prefix: prefixOrOptions }
			: (prefixOrOptions ?? {})
	if (error instanceof Error && !prefix) return error
	const message = getErrorMessage(error)
	const text = prefix ? (message ? `${prefix}: ${message}` : prefix) : message
	return cause ? new Error(text, { cause: error }) : new Error(text)
}

function fail(
	message: string | (() => Error) | undefined,
	fallback: string
): never {
	throw typeof message === 'function'
		? message()
		: new InvariantError(message ?? fallback)
}

/** Returns `value`, throwing when it is null or undefined. Pass a function to throw your own error. */
export function must<T>(
	value: T,
	message?: string | (() => Error)
): NonNullable<T> {
	if (value === null || value === undefined) {
		fail(message, 'Expected value to be defined')
	}
	return value
}

/** Throws when `condition` is falsy. Pass a function to throw your own error. */
export function invariant(
	condition: unknown,
	message?: string | (() => Error)
): asserts condition {
	if (!condition) fail(message, 'Invariant failed')
}

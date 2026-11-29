type LogMethod = (...args: unknown[]) => void

export type NoopLogger = {
	trace: LogMethod
	debug: LogMethod
	info: LogMethod
	warn: LogMethod
	error: LogMethod
	fatal: LogMethod
	bind: (...args: unknown[]) => NoopLogger
	child: (...args: unknown[]) => NoopLogger
}

const noop: LogMethod = () => {}

/** A logger that discards everything; `bind` and `child` return itself. */
export const noopLogger: NoopLogger = {
	trace: noop,
	debug: noop,
	info: noop,
	warn: noop,
	error: noop,
	fatal: noop,
	bind: () => noopLogger,
	child: () => noopLogger
}

/**
 * Reads one argument from a mock's call history as `T`. Bun types
 * `mock.calls` as `never[]` for loosely typed mocks. A negative `callIndex`
 * counts from the last call, like `calls.at(-1)`. Throws when the call or
 * argument does not exist.
 *
 * @example
 * const input = mockCallArg<CreateUserInput>(createUser) // first call, first argument
 * const latest = mockCallArg<CreateUserInput>(createUser, -1) // last call
 */
export function mockCallArg<T = unknown>(
	fn: { mock: { calls: readonly (readonly unknown[])[] } },
	callIndex = 0,
	argIndex = 0
): T {
	const { calls } = fn.mock
	const call = Number.isInteger(callIndex) ? calls.at(callIndex) : undefined
	if (!call) {
		throw new Error(
			`mock was called ${calls.length} time(s); no call at index ${callIndex}`
		)
	}
	if (!Number.isInteger(argIndex) || argIndex < 0 || argIndex >= call.length) {
		throw new Error(
			`mock was called ${calls.length} time(s); call ${callIndex} has ${call.length} argument(s), no argument at index ${argIndex}`
		)
	}
	return call[argIndex] as T
}

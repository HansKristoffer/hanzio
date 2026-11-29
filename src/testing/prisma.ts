import type { Mock, mock } from 'bun:test'

/**
 * A mock returning `Result`. `never[]` parameters let `mockImplementation`
 * take a callback that types its arguments; the plain call signature keeps the
 * mock callable with any.
 */
type MethodMock<Result> = Mock<(...args: never[]) => Result> &
	((...args: unknown[]) => Result)

/** The mock for a method that returns a promise, such as `findUnique`. */
export type PrismaMethodMock = MethodMock<Promise<unknown>>

// Async methods keep `mockResolvedValue`; sync ones (`$on`, `$use`,
// `$extends`) take `mockReturnValue` with any value.
type MockOf<Method> = Method extends (...args: never[]) => PromiseLike<unknown>
	? PrismaMethodMock
	: MethodMock<unknown>

/**
 * A Prisma client where every model delegate and every method is a Bun mock,
 * created on first access, like `jest-mock-extended`'s `mockDeep()`.
 * `$`-prefixed client methods (`$transaction`, `$queryRaw`) are mocks too.
 */
export type DeepMockedPrisma<Client extends object> = {
	[K in keyof Client]: Client[K] extends (...args: never[]) => unknown
		? MockOf<Client[K]>
		: { [Method in keyof Client[K]]: MockOf<Client[K][Method]> }
} & {
	/** Resets every mock created so far. Call it in `beforeEach`. */
	$reset: () => void
}

const IGNORED_PROPERTIES = new Set<string>([
	'then',
	'catch',
	'finally',
	'__esModule',
	'$$typeof',
	'toJSON'
])

/**
 * Builds a deep auto-mock of a Prisma client from Bun's `mock`. Register it
 * with `mock.module` in place of the module that exports your client.
 *
 * @example
 * import { mock } from 'bun:test'
 * import type { prisma } from '../lib/prisma'
 *
 * export const prismaMock = createPrismaMock<typeof prisma>(mock)
 * mock.module(prismaModulePath, () => ({ ...prismaExports, prisma: prismaMock }))
 *
 * prismaMock.user.findUnique.mockResolvedValue({ id: 'u1' })
 * expect(prismaMock.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' } })
 */
export function createPrismaMock<Client extends object>(
	createMock: typeof mock
): DeepMockedPrisma<Client> {
	const created = new Set<{ mockReset: () => void }>()
	const reset = () => {
		for (const method of created) method.mockReset()
	}

	const trackResettable = (value: unknown) => {
		if (
			(typeof value === 'function' ||
				(typeof value === 'object' && value !== null)) &&
			'mockReset' in value &&
			typeof (value as { mockReset: unknown }).mockReset === 'function'
		) {
			created.add(value as { mockReset: () => void })
		}
	}

	const methodsOf = (methods: Map<string, unknown>, key: string) => {
		if (methods.has(key)) return methods.get(key)
		const method = createMock() as unknown as PrismaMethodMock
		created.add(method)
		methods.set(key, method)
		return method
	}

	const delegates = new Map<string, unknown>()
	const rootMethods = new Map<string, unknown>()

	const delegateFor = (model: string) => {
		if (delegates.has(model)) return delegates.get(model)
		const methods = new Map<string, unknown>()
		const delegate = new Proxy(
			{},
			{
				get(target, method) {
					if (typeof method === 'symbol') return undefined
					if (IGNORED_PROPERTIES.has(method)) return undefined
					if (method in Object.prototype) return Reflect.get(target, method)
					return methodsOf(methods, method)
				},
				set(_target, method, value) {
					if (typeof method === 'symbol') return false
					trackResettable(value)
					methods.set(method, value)
					return true
				}
			}
		)
		delegates.set(model, delegate)
		return delegate
	}

	return new Proxy({} as DeepMockedPrisma<Client>, {
		get(target, property) {
			if (property === '$reset') return reset
			if (typeof property === 'symbol') return undefined
			if (IGNORED_PROPERTIES.has(property)) return undefined
			if (property in Object.prototype) return Reflect.get(target, property)
			if (property.startsWith('$')) return methodsOf(rootMethods, property)
			return delegateFor(property)
		},
		set(_target, property, value) {
			if (typeof property === 'symbol' || property === '$reset') return false
			trackResettable(value)
			if (property.startsWith('$')) rootMethods.set(property, value)
			else delegates.set(property, value)
			return true
		}
	})
}

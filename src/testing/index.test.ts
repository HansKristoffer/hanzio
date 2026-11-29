import {
	afterEach,
	describe,
	expect,
	expectTypeOf,
	mock,
	spyOn,
	test
} from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
	createPrismaMock,
	createTestStorage,
	installWindowShim,
	ModuleMocker,
	mockCallArg,
	noopLogger
} from '.'

const fixtureDir = mkdtempSync(path.join(tmpdir(), 'hanzio-module-mocker-'))
const fixture = path.join(fixtureDir, 'greeting.ts')
writeFileSync(
	fixture,
	`export const greeting = 'hello'
export const farewell = 'bye'
export const shout = (text: string) => \`\${text.toUpperCase()}!\`
`
)
const onlyHere = path.join(fixtureDir, 'node_modules/only-here')
mkdirSync(onlyHere, { recursive: true })
writeFileSync(
	path.join(onlyHere, 'package.json'),
	'{"name":"only-here","type":"module","main":"index.js"}'
)
writeFileSync(path.join(onlyHere, 'index.js'), "export const name = 'real'\n")
const sideEffect = path.join(fixtureDir, 'side-effect.ts')
writeFileSync(
	sideEffect,
	"throw new Error('imported the real module')\nexport const db = 'real'\n"
)
const sideEffectRelative = path.join(fixtureDir, 'side-effect-rel.ts')
writeFileSync(
	sideEffectRelative,
	"throw new Error('imported the real module')\nexport const db = 'real'\n"
)
const sideEffectPkg = path.join(fixtureDir, 'node_modules/only-here-side')
mkdirSync(sideEffectPkg, { recursive: true })
writeFileSync(
	path.join(sideEffectPkg, 'package.json'),
	'{"name":"only-here-side","type":"module","main":"index.js"}'
)
writeFileSync(
	path.join(sideEffectPkg, 'index.js'),
	"throw new Error('imported side-effect pkg')\nexport const value = 'real'\n"
)
const secondFixture = path.join(fixtureDir, 'second.ts')
writeFileSync(secondFixture, "export const label = 'original'\n")

describe('ModuleMocker', () => {
	const moduleMocker = new ModuleMocker()
	afterEach(() => moduleMocker.clear())

	test('a partial mock keeps the exports it does not override', async () => {
		await moduleMocker.mock(fixture, () => ({ greeting: 'mocked' }))

		const during = await import(fixture)
		expect(during.greeting).toBe('mocked')
		expect(during.farewell).toBe('bye')
		expect(during.shout('hi')).toBe('HI!')
	})

	test('clear restores the original module', async () => {
		await moduleMocker.mock(fixture, () => ({ greeting: 'mocked' }))
		moduleMocker.clear()

		expect((await import(fixture)).greeting).toBe('hello')
	})

	test('resolves paths and package names from a base directory', async () => {
		const fromFixtures = new ModuleMocker(fixtureDir)
		await fromFixtures.mock('greeting.ts', () => ({ farewell: 'ciao' }))
		await fromFixtures.mock('./greeting.ts', () => ({ greeting: 'hej' }))
		expect(await import(fixture)).toMatchObject({
			greeting: 'hej',
			farewell: 'ciao'
		})

		// A package installed only under the base directory, as with isolated installs.
		const resolved = Bun.resolveSync('only-here', fixtureDir)
		await fromFixtures.mock('only-here', () => ({ name: 'mocked' }))
		expect((await import(resolved)).name).toBe('mocked')
		fromFixtures.clear()
		expect((await import(resolved)).name).toBe('real')
		expect((await import(fixture)).greeting).toBe('hello')
	})

	test('resolves shorthand specifiers through the resolver', async () => {
		const aliased = new ModuleMocker((specifier) =>
			path.join(fixtureDir, specifier.replace('@/', ''))
		)
		await aliased.mock('@/greeting.ts', () => ({ farewell: 'ciao' }))
		expect((await import(fixture)).farewell).toBe('ciao')
		aliased.clear()
		expect((await import(fixture)).farewell).toBe('bye')
	})

	test('rejects an override the real module does not export, including Object.prototype keys', async () => {
		await expect(
			moduleMocker.mock(fixture, () => ({ greting: 'typo' }))
		).rejects.toThrow(
			`${fixture} has no export "greting" (has: farewell, greeting, shout)`
		)
		await expect(
			moduleMocker.mock(fixture, () => ({
				toString: () => 'fake',
				constructor: () => {}
			}))
		).rejects.toThrow(
			`${fixture} has no export "toString", "constructor" (has: farewell, greeting, shout)`
		)
		expect((await import(fixture)).greeting).toBe('hello')
	})

	test('replace swaps a module without importing it', async () => {
		await moduleMocker.replace(sideEffect, () => ({ db: 'fake' }))
		expect((await import(sideEffect)).db).toBe('fake')

		await expect(
			moduleMocker.replace(path.join(fixtureDir, 'missing.ts'), () => ({}))
		).rejects.toThrow('missing.ts does not resolve')
	})

	test('replace resolves to a restore that brings the real module back without loading it', async () => {
		const local = new ModuleMocker()
		const restore = await local.replace(secondFixture, () => ({
			label: 'replaced'
		}))
		expect((await import(secondFixture)).label).toBe('replaced')
		// clear() leaves a replacement in place, as in 5.0.
		local.clear()
		expect((await import(secondFixture)).label).toBe('replaced')
		restore()
		expect((await import(secondFixture)).label).toBe('original')

		// A module with import-time I/O stays unloaded until something imports it.
		const restoreSideEffect = await local.replace(sideEffect, () => ({
			db: 'fake'
		}))
		await import(sideEffect)
		expect(restoreSideEffect).not.toThrow()
		await expect(import(sideEffect)).rejects.toThrow('imported the real module')

		// A package resolved from baseDir comes back too.
		const fromFixtures = new ModuleMocker(fixtureDir)
		const resolved = Bun.resolveSync('only-here', fixtureDir)
		const restorePackage = await fromFixtures.replace('only-here', () => ({
			name: 'replaced'
		}))
		expect((await import(resolved)).name).toBe('replaced')
		restorePackage()
		expect((await import(resolved)).name).toBe('real')
	})

	test('replace resolves relative paths and packages from baseDir and names specifier and baseDir on failure', async () => {
		const fromFixtures = new ModuleMocker(fixtureDir)
		await fromFixtures.replace('side-effect-rel.ts', () => ({ db: 'rel' }))
		expect((await import(sideEffectRelative)).db).toBe('rel')

		const pkgEntry = Bun.resolveSync('only-here-side', fixtureDir)
		await fromFixtures.replace('only-here-side', () => ({ value: 'replaced' }))
		expect((await import(pkgEntry)).value).toBe('replaced')

		await expect(
			fromFixtures.replace('does-not-exist.ts', () => ({}))
		).rejects.toThrow(
			`Could not resolve "does-not-exist.ts" from "${fixtureDir}"`
		)
		await expect(
			fromFixtures.replace(path.join(fixtureDir, 'missing.ts'), () => ({}))
		).rejects.toThrow('missing.ts does not resolve')
	})

	test('clear attempts every restoration and resets restorers even if one throws', async () => {
		const local = new ModuleMocker()
		await local.mock(fixture, () => ({ greeting: 'm1' }))
		await local.mock(secondFixture, () => ({ label: 'm2' }))

		const realMockModule = mock.module.bind(mock)
		let calls = 0
		const spy = spyOn(mock, 'module').mockImplementation(((
			id: string,
			factory: () => unknown
		) => {
			calls++
			if (calls === 1) throw new Error('restore boom')
			return realMockModule(id, factory)
		}) as typeof mock.module)

		try {
			expect(() => local.clear()).toThrow('restore boom')
		} finally {
			spy.mockRestore()
		}

		// The earlier module was still restored despite the newest restorer throwing.
		expect((await import(fixture)).greeting).toBe('hello')
		// Restorers were cleared so a second clear() does not re-throw.
		expect(() => local.clear()).not.toThrow()
		// Clean up secondFixture manually since its restorer threw.
		await mock.module(secondFixture, () => ({ label: 'original' }))
	})
})

// Never called: compile-time checks only.
function _mockTypes(moduleMocker: ModuleMocker) {
	type Greeting = { greeting: string; shout: (text: string) => string }
	void moduleMocker.mock<Greeting>('x', () => ({ greeting: 'typed' }))
	// @ts-expect-error a typed factory rejects a wrong export type
	void moduleMocker.mock<Greeting>('x', () => ({ greeting: 1 }))
	// Untyped stays loose.
	void moduleMocker.mock('x', () => ({ anything: 1 }))

	void moduleMocker.replace<Greeting>('x', () => ({ greeting: 'typed' }))
	// @ts-expect-error a typed replace factory rejects a wrong export type
	void moduleMocker.replace<Greeting>('x', () => ({ greeting: 1 }))
	void moduleMocker.replace('x', () => ({ anything: 1 }))
	expectTypeOf(moduleMocker.replace('x', () => ({}))).resolves.toEqualTypeOf<
		() => void
	>()
}
void _mockTypes

type FakePrisma = {
	user: {
		findUnique: (args: { where: { id: string } }) => Promise<unknown>
		create: (args: unknown) => Promise<unknown>
	}
	$transaction: (fn: unknown) => Promise<unknown>
	$on: (event: 'query', callback: () => void) => void
	$extends: (extension: unknown) => FakePrisma
}

describe('createPrismaMock', () => {
	test('auto-creates a stable mock per model method', async () => {
		const prisma = createPrismaMock<FakePrisma>(mock)
		prisma.user.findUnique.mockResolvedValue({ id: 'u1' })

		expect(await prisma.user.findUnique({ where: { id: 'u1' } })).toEqual({
			id: 'u1'
		})
		expect(prisma.user.findUnique).toBe(prisma.user.findUnique)
		expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' } })
		expect(prisma.$transaction).toBe(prisma.$transaction)
	})

	test('$reset clears every created mock', async () => {
		const prisma = createPrismaMock<FakePrisma>(mock)
		prisma.user.create.mockResolvedValue('created')
		await prisma.user.create({})

		prisma.$reset()
		expect(prisma.user.create).not.toHaveBeenCalled()
		expect(await prisma.user.create({})).toBeUndefined()
	})

	test('does not act as a thenable or fabricate mocks on JS protocol and Object.prototype properties', async () => {
		const prisma = createPrismaMock<FakePrisma>(mock)
		const rawRoot = prisma as unknown as Record<string, unknown>
		const rawDelegate = prisma.user as unknown as Record<string, unknown>

		expect(await Promise.resolve(prisma)).toBe(prisma)
		expect(await Promise.resolve(prisma.user)).toBe(prisma.user)

		for (const key of [
			'then',
			'catch',
			'finally',
			'__esModule',
			'$$typeof',
			'toJSON'
		]) {
			expect(rawRoot[key]).toBeUndefined()
			expect(rawDelegate[key]).toBeUndefined()
		}

		expect(Object.prototype.toString.call(prisma)).toBe('[object Object]')
		expect(prisma.toString()).toBe('[object Object]')
		expect(prisma.user.toString()).toBe('[object Object]')
		expect(prisma.constructor).toBe(Object)
		expect(prisma.user.constructor).toBe(Object)
		expect(JSON.stringify(prisma)).toBe('{}')
	})

	test('supports direct assignment on root and delegate proxies and resets assigned mocks', async () => {
		const prisma = createPrismaMock<FakePrisma>(mock)
		const customFind = mock(async () => ({ id: 'custom' }))
		const customTx = mock(async () => 'tx-result')

		prisma.user.findUnique = customFind as never
		prisma.$transaction = customTx as never

		expect(prisma.user.findUnique).toBe(customFind as never)
		expect(prisma.$transaction).toBe(customTx as never)
		expect(await prisma.user.findUnique({ where: { id: '1' } })).toEqual({
			id: 'custom'
		})
		expect(await prisma.$transaction(() => {})).toBe('tx-result')

		// A nested client API is assigned as a plain object of mocks.
		const metrics = { json: mock(() => ({ counters: [] })) }
		const raw = prisma as unknown as { $metrics: typeof metrics }
		raw.$metrics = metrics
		expect(raw.$metrics.json()).toEqual({ counters: [] })

		prisma.$reset()
		expect(customFind).not.toHaveBeenCalled()
		expect(customTx).not.toHaveBeenCalled()
	})
})

function typeTests() {
	const prisma = createPrismaMock<FakePrisma>(mock)
	prisma.user.findUnique.mockResolvedValue(null)
	prisma.user.findUnique.mockImplementation(
		async (args: { where: { id: string } }) => ({ id: args.where.id })
	)
	// @ts-expect-error models the client does not have are not mocked
	prisma.post.findMany.mockResolvedValue([])
	// @ts-expect-error neither are methods missing from a delegate
	prisma.user.upsert.mockResolvedValue(null)
	// @ts-expect-error Client must be an object type
	createPrismaMock<string>(mock)

	// Async methods resolve; sync ones return their value directly.
	prisma.$transaction.mockResolvedValue('done')
	prisma.$on.mockReturnValue(undefined)
	prisma.$extends.mockReturnValue(prisma)
	expectTypeOf(prisma.$on('query', () => {})).toEqualTypeOf<unknown>()
	expectTypeOf(prisma.$extends({})).toEqualTypeOf<unknown>()
	expectTypeOf(prisma.user.create({})).toEqualTypeOf<Promise<unknown>>()
	expectTypeOf(prisma.$transaction(null)).toEqualTypeOf<Promise<unknown>>()
}
void typeTests

type ShimmedGlobal = {
	window?: {
		location: URL
		localStorage: Storage
		addEventListener: (...args: unknown[]) => void
		[key: string]: unknown
	}
}

describe('installWindowShim', () => {
	test('keeps its own shape when a test assigns a partial window and cleans extra properties', () => {
		const global = globalThis as ShimmedGlobal
		const reset = installWindowShim('http://localhost:3000/app?x=1')
		const listen = mock(() => {})
		const window = () => global.window!
		const initialRef = window()
		expect(window().location.pathname).toBe('/app')

		global.window = {
			addEventListener: listen,
			innerWidth: 1280
		} as never
		expect(window()).toBe(initialRef)
		expect(window().innerWidth).toBe(1280)
		window().addEventListener('storage', () => {})
		expect(listen).toHaveBeenCalledTimes(1)
		expect(window().location.origin).toBe('http://localhost:3000')

		// Re-assigning replaces previously-assigned extra properties.
		global.window = { innerHeight: 720 } as never
		expect(window()).toBe(initialRef)
		expect('innerWidth' in window()).toBe(false)
		expect(window().innerHeight).toBe(720)

		// Direct mutations on window are also cleared by reset().
		window().customFlag = true
		window().localStorage.setItem('key', 'value')
		reset()
		expect(window()).toBe(initialRef)
		expect('innerHeight' in window()).toBe(false)
		expect('customFlag' in window()).toBe(false)
		expect(window().localStorage.getItem('key')).toBeNull()
		expect(window().addEventListener).not.toBe(listen)

		reset.restore()
		expect('window' in globalThis).toBe(false)
	})

	test('keep holds chosen properties across assignments and resets', () => {
		const global = globalThis as ShimmedGlobal
		const reset = installWindowShim('http://localhost/', {
			keep: { performance }
		})
		const window = () => global.window!
		try {
			expect(window().performance).toBe(performance)

			// An assigned window may override a kept property until the reset.
			const fake = { now: () => 1 }
			global.window = { innerWidth: 800, performance: fake } as never
			expect(window().performance).toBe(fake)
			global.window = { innerWidth: 800 } as never
			expect(window().performance).toBe(performance)

			window().performance = fake
			reset()
			expect(window().performance).toBe(performance)
			expect('innerWidth' in window()).toBe(false)
		} finally {
			reset.restore()
		}

		expect(() =>
			installWindowShim('http://localhost/', { keep: { location: {} } })
		).toThrow('keep.location')
	})

	test('assigning undefined or null simulates server rendering until reset', () => {
		const global = globalThis as { window?: unknown }
		const reset = installWindowShim()
		const shim = global.window as ShimmedGlobal['window']
		const window = () => global.window

		try {
			global.window = undefined
			expect(typeof window()).toBe('undefined')

			global.window = null
			expect(window()).toBeNull()

			reset()
			expect(window()).toBe(shim)

			global.window = undefined
			global.window = { innerWidth: 800 }
			expect(window()).toBe(shim)
			expect(shim?.innerWidth).toBe(800)
		} finally {
			reset.restore()
		}
	})

	test('normalizes location.href and restores a pre-existing window descriptor', () => {
		const global = globalThis as ShimmedGlobal
		const original = { existing: true } as never
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			enumerable: true,
			writable: true,
			value: original
		})
		try {
			const reset = installWindowShim('http://localhost')
			expect(global.window?.location.href).toBe('http://localhost/')

			reset.restore()
			expect(global.window).toBe(original)
		} finally {
			delete global.window
		}
	})

	test('createTestStorage implements the Storage API', () => {
		const storage = createTestStorage()
		storage.setItem('a', '1')
		storage.setItem('b', '2')
		expect(storage.length).toBe(2)
		expect(storage.key(1)).toBe('b')
		storage.removeItem('a')
		expect(storage.getItem('a')).toBeNull()
		storage.clear()
		expect(storage.length).toBe(0)
	})
})

describe('helpers', () => {
	test('mockCallArg reads a typed call argument and rejects invalid indices', () => {
		const fn = mock((_input: { id: string }, _flag?: boolean) => {})
		fn({ id: 'first' })
		fn({ id: 'second' }, true)
		expect(mockCallArg<{ id: string }>(fn, 1).id).toBe('second')
		expect(mockCallArg<boolean>(fn, 1, 1)).toBe(true)
		const firstArg = mockCallArg(fn)
		expect(firstArg).toEqual({ id: 'first' })

		const readonlySpy = { mock: { calls: [['only', 99]] as const } }
		expect(mockCallArg<string>(readonlySpy, 0, 0)).toBe('only')
		expect(mockCallArg<number>(readonlySpy, 0, 1)).toBe(99)

		// Negative indices count from the last call, like `calls.at(-1)`.
		expect(mockCallArg<{ id: string }>(fn, -1).id).toBe('second')
		expect(mockCallArg<{ id: string }>(fn, -2).id).toBe('first')
		expect(mockCallArg<boolean>(fn, -1, 1)).toBe(true)

		for (const badCall of [5, 2, -3, 0.5, -0.5, Number.NaN]) {
			expect(() => mockCallArg(fn, badCall)).toThrow(
				`mock was called 2 time(s); no call at index ${badCall}`
			)
		}
		for (const badArg of [1, -1, 0.5, Number.NaN]) {
			expect(() => mockCallArg(fn, 0, badArg)).toThrow(
				`mock was called 2 time(s); call 0 has 1 argument(s), no argument at index ${badArg}`
			)
		}
	})

	test('noopLogger binds to itself', () => {
		expect(noopLogger.bind({ scope: 'x' }).child()).toBe(noopLogger)
		noopLogger.error('ignored')
	})
})

function _helperTypes() {
	const fn = mock((_input: { id: string }) => {})
	const untyped = mockCallArg(fn)
	expectTypeOf(untyped).toEqualTypeOf<unknown>()
	const readonlySpy = { mock: { calls: [['x', 1]] as const } }
	const arg = mockCallArg(readonlySpy)
	expectTypeOf(arg).toEqualTypeOf<unknown>()
}
void _helperTypes

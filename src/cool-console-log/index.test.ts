import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
	type CoolLogger,
	colorize,
	createCoolLogger,
	type LogLevel,
	logBanner,
	logOperationSummary,
	startOperation,
	supportsColor
} from '.'

const ENV_KEYS = ['NODE_ENV', 'NO_COLOR', 'FORCE_COLOR'] as const
const ESC = '\x1b['
let savedEnv: Record<string, string | undefined>
let spies: ReturnType<typeof spyOn>[]

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
	for (const key of ENV_KEYS) {
		const value = values[key]
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
}

beforeEach(() => {
	savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
	spies = (['log', 'debug', 'info', 'warn', 'error'] as const).map((method) =>
		spyOn(console, method).mockImplementation(() => {})
	)
})

afterEach(() => {
	for (const spy of spies) spy.mockRestore()
	setEnv(savedEnv)
})

const logged = (
	method: 'log' | 'debug' | 'info' | 'warn' | 'error'
): unknown[][] =>
	(console[method] as unknown as ReturnType<typeof spyOn>).mock.calls

function withStdoutTty(isTTY: boolean, fn: () => void) {
	const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
	Object.defineProperty(process.stdout, 'isTTY', {
		configurable: true,
		value: isTTY
	})
	try {
		fn()
	} finally {
		if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor)
		else delete (process.stdout as { isTTY?: boolean }).isTTY
	}
}

describe('supportsColor', () => {
	test('NO_COLOR disables, FORCE_COLOR=0/false disables even on TTY, empty FORCE_COLOR falls back to TTY', () => {
		withStdoutTty(true, () => {
			setEnv({ NO_COLOR: '1', FORCE_COLOR: '1' })
			expect(supportsColor()).toBe(false)
			setEnv({ FORCE_COLOR: '0' })
			expect(supportsColor()).toBe(false)
			setEnv({ FORCE_COLOR: 'false' })
			expect(supportsColor()).toBe(false)
			setEnv({ FORCE_COLOR: '' })
			expect(supportsColor()).toBe(true)
			setEnv({})
			expect(supportsColor()).toBe(true)
		})

		withStdoutTty(false, () => {
			setEnv({ FORCE_COLOR: '1' })
			expect(supportsColor()).toBe(true)
			setEnv({ FORCE_COLOR: '0' })
			expect(supportsColor()).toBe(false)
			setEnv({ FORCE_COLOR: 'false' })
			expect(supportsColor()).toBe(false)
			setEnv({ FORCE_COLOR: '' })
			expect(supportsColor()).toBe(false)
			setEnv({})
			expect(supportsColor()).toBe(false)
		})
	})

	test('does not throw without process', () => {
		const saved = globalThis.process
		;(globalThis as { process?: unknown }).process = undefined
		try {
			expect(supportsColor()).toBe(false)
			expect(colorize('x', 'red')).toBe('x')
			createCoolLogger().debug('hi')
		} finally {
			globalThis.process = saved
		}
		expect(logged('debug')).toEqual([['[DEBUG]', 'hi']])
	})
})

describe('createCoolLogger', () => {
	test('plain output uses console[level] and omits 3rd arg when attributes are undefined', () => {
		setEnv({ NO_COLOR: '1' })
		const logger = createCoolLogger()
		logger.warn('careful', { n: 1 })
		logger.warn('no-attrs')
		expect(logged('warn')).toEqual([
			['[WARN]', 'careful', { n: 1 }],
			['[WARN]', 'no-attrs']
		])
	})

	test('colored output routes every level to console[level] and formats attributes compactly', () => {
		setEnv({ FORCE_COLOR: '1' })
		const logger = createCoolLogger()
		logger.debug('dbg')
		logger.warn('careful')
		logger.error('boom')

		const circular: Record<string, unknown> = {}
		circular.self = circular
		logger.info('hello', {
			user: { id: 1, big: 99n, inner: new Error('nested') },
			err: new Error('boom'),
			empty: { toJSON: () => undefined },
			circular
		})

		expect(logged('log')).toHaveLength(0)
		expect(logged('debug')[0]?.[0]).toContain(ESC)
		expect(logged('debug')[0]?.[0]).toContain('[DEBUG]')
		expect(logged('warn')[0]?.[0]).toContain('[WARN ]')
		expect(logged('error')[0]?.[0]).toContain('[ERROR]')

		const line = logged('info')[0]?.[0] as string
		expect(line).toContain(ESC)
		expect(line).toContain('{"id":1,"big":"99","inner":"Error: nested"}')
		expect(line).toContain('Error: boom')
		expect(line).toContain('empty=')
		expect(line).toContain('undefined')
		expect(line).toContain('[Unserializable]')
	})

	test('validates minLevel and returns shared noop for filtered levels without onLog', () => {
		expect(() => createCoolLogger({ minLevel: 'verbose' as LogLevel })).toThrow(
			'Invalid log level: verbose'
		)

		setEnv({ NO_COLOR: '1' })
		const logger = createCoolLogger({ minLevel: 'error' })
		expect(logger.debug).toBe(logger.info)
		expect(logger.info).toBe(logger.warn)
		logger.debug('a', { x: 1 })
		logger.info('b', { x: 2 })
		logger.warn('c', { x: 3 })
		expect(logged('debug')).toHaveLength(0)
		expect(logged('info')).toHaveLength(0)
		expect(logged('warn')).toHaveLength(0)
	})

	test('child({}) preserves empty base', () => {
		setEnv({ NO_COLOR: '1' })
		const child = createCoolLogger().child({})
		child.info('plain')
		expect(logged('info')).toEqual([['[INFO]', 'plain']])
	})

	test('minLevel defaults to info in production and is configurable', () => {
		setEnv({ NODE_ENV: 'production', NO_COLOR: '1' })
		const onLog: unknown[] = []
		const logger = createCoolLogger({ onLog: (level) => onLog.push(level) })
		logger.debug('hidden')
		logger.info('shown')
		expect(logged('debug')).toHaveLength(0)
		expect(logged('info')).toHaveLength(1)
		expect(onLog).toEqual(['debug', 'info'])

		setEnv({ NO_COLOR: '1' })
		createCoolLogger({ minLevel: 'error' }).warn('hidden')
		expect(logged('warn')).toHaveLength(0)
	})

	test('child merges attributes; call-site wins', () => {
		setEnv({ NO_COLOR: '1' })
		const child = createCoolLogger()
			.child({ requestId: 'r1', a: 1 })
			.child({ b: 2 })
		child.error('failed', { a: 3 })
		child.error('plain')
		expect(logged('error')).toEqual([
			['[ERROR]', 'failed', { requestId: 'r1', a: 3, b: 2 }],
			['[ERROR]', 'plain', { requestId: 'r1', a: 1, b: 2 }]
		])
	})

	test('is assignable to the api-wrapper logger option', () => {
		const logger: Pick<Console, 'debug' | 'error'> = createCoolLogger()
		const coolLogger: CoolLogger = createCoolLogger()
		expect(logger).toBeDefined()
		expect(coolLogger).toBeDefined()
	})
})

describe('operation helpers', () => {
	test('startOperation logs duration and error', () => {
		setEnv({ NO_COLOR: '1' })
		startOperation('user.create')()
		startOperation('user.delete')(false, new Error('nope'))
		const [ok, failed] = logged('log').map((call) => call[0] as string)
		expect(ok).toMatch(/^user\.create ✓ · \d+\.\dms$/)
		expect(failed).toMatch(/^user\.delete ✗ · \d+\.\dms · nope$/)
	})

	test('logOperationSummary is silent in production by default', () => {
		setEnv({ NODE_ENV: 'production' })
		logOperationSummary('op', 1, true)
		expect(logged('log')).toHaveLength(0)
	})

	test('logOperationSummary handles falsy and empty errors cleanly', () => {
		setEnv({ NO_COLOR: '1' })
		logOperationSummary('op', 1.2, false, { error: 0 })
		logOperationSummary('op', 1.2, false, { error: false })
		logOperationSummary('op', 1.2, false, { error: new Error('') })
		logOperationSummary('op', 1.2, false, { error: '' })
		logOperationSummary('op', 1.2, false, { error: null })
		expect(logged('log').map((call) => call[0])).toEqual([
			'op ✗ · 1.2ms · 0',
			'op ✗ · 1.2ms · false',
			'op ✗ · 1.2ms',
			'op ✗ · 1.2ms',
			'op ✗ · 1.2ms'
		])

		setEnv({ FORCE_COLOR: '1' })
		logOperationSummary('op', 2.5, true)
		const colored = logged('log')[5]?.[0] as string
		expect(colored).toContain(ESC)
		expect(colored).toContain('2.5ms')
	})

	test('colorize and logBanner respect color support and production devOnly', () => {
		setEnv({ NO_COLOR: '1' })
		expect(colorize('x', 'red', 'bold')).toBe('x')
		logBanner('Hi')
		expect(logged('log')).toEqual([['=== Hi ===']])

		setEnv({ FORCE_COLOR: '1' })
		expect(colorize('x', 'red')).toBe(`${ESC}31mx${ESC}0m`)
		logBanner('Hi', 'green')
		expect(logged('log').slice(1)).toEqual([
			[`${ESC}32m╔══════╗${ESC}0m`],
			[`${ESC}32m║  ${ESC}1mHi${ESC}0m${ESC}32m  ║${ESC}0m`],
			[`${ESC}32m╚══════╝${ESC}0m`]
		])

		setEnv({ NODE_ENV: 'production', FORCE_COLOR: '1' })
		logBanner('Prod')
		expect(logged('log')).toHaveLength(4)

		setEnv({ NODE_ENV: 'production', NO_COLOR: '1' })
		logBanner('ProdPlain')
		expect(logged('log')).toHaveLength(4)
		logBanner('ProdPlainForced', 'cyan', { devOnly: false })
		expect(logged('log')[4]).toEqual(['=== ProdPlainForced ==='])

		setEnv({ NODE_ENV: 'production', FORCE_COLOR: '1' })
		logBanner('ProdStyled', 'cyan', { devOnly: false })
		expect(logged('log')[5]?.[0]).toContain('╔')
	})

	test('logBanner computes border width by grapheme clusters and handles multi-line text', () => {
		setEnv({ FORCE_COLOR: '1' })
		logBanner('⚠️  Warning', 'yellow')
		// '⚠️' is 1 grapheme cluster (2 UTF-16 code units) + 2 spaces + 7 letters = 10 graphemes -> 14 border chars
		expect(logged('log')).toEqual([
			[`${ESC}33m╔${'═'.repeat(14)}╗${ESC}0m`],
			[`${ESC}33m║  ${ESC}1m⚠️  Warning${ESC}0m${ESC}33m  ║${ESC}0m`],
			[`${ESC}33m╚${'═'.repeat(14)}╝${ESC}0m`]
		])

		logBanner('Line 1\r\nLonger line 2\n🚀 Go', 'cyan')
		// Widest line is 'Longer line 2' (13 graphemes) -> 17 border chars
		expect(logged('log').slice(3)).toEqual([
			[`${ESC}36m╔${'═'.repeat(17)}╗${ESC}0m`],
			[`${ESC}36m║  ${ESC}1mLine 1${ESC}0m${ESC}36m         ║${ESC}0m`],
			[`${ESC}36m║  ${ESC}1mLonger line 2${ESC}0m${ESC}36m  ║${ESC}0m`],
			[`${ESC}36m║  ${ESC}1m🚀 Go${ESC}0m${ESC}36m           ║${ESC}0m`],
			[`${ESC}36m╚${'═'.repeat(17)}╝${ESC}0m`]
		])
	})

	test('compile-time types: exactOptionalPropertyTypes and literal checks', () => {
		const _typeCheck = () => {
			createCoolLogger({
				colorsInDevOnly: undefined,
				minLevel: undefined,
				onLog: undefined
			})
			logOperationSummary('op', 1, true, {
				devOnly: undefined,
				error: undefined
			})
			startOperation('op', { devOnly: undefined })
			logBanner('Hi', 'cyan', { devOnly: undefined })

			// @ts-expect-error invalid log level
			createCoolLogger({ minLevel: 'trace' })
			// @ts-expect-error invalid terminal color
			colorize('x', 'orange')
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

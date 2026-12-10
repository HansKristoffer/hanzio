import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineRegistry } from '../registry'
import { createStateMachine } from '../state'
import {
	assertJsonSchemaSafe,
	type Equal,
	type Expect,
	forEachRegistered,
	type IsAny,
	type NoAny,
	roundTripFailures,
	type SafeCodec,
	seededRandom,
	transitionGraphProblems
} from '.'

describe('testing type assertions', () => {
	test('Equal, Expect, IsAny, and NoAny catch mismatches and any leaks', () => {
		type _T1 = Expect<Equal<1, 1>>
		type _T2 = Expect<Equal<{ readonly a: string }, { readonly a: string }>>
		type _T3 = Expect<Equal<Equal<{ a?: 1 }, { a: 1 | undefined }>, false>>
		type _T4 = Expect<Equal<IsAny<unknown>, false>>
		type _T5 = Expect<Equal<IsAny<never>, false>>
		type _T6 = Expect<
			Equal<NoAny<{ a: string; b: number }>, { a: string; b: number }>
		>

		// @ts-expect-error optional property is not equal to required | undefined
		type _FailOptional = Expect<Equal<{ a?: 1 }, { a: 1 | undefined }>>
		// @ts-expect-error string is not equal to number
		type _FailDistinct = Expect<Equal<string, number>>
		const _badNoAny: NoAny<{
			ok: string
			leaked: ReturnType<typeof JSON.parse>
		}> = {
			ok: 'yes',
			// @ts-expect-error NoAny turns any-valued properties into never
			leaked: 'should-fail'
		}

		const _proof: [_T1, _T2, _T3, _T4, _T5, _T6] = [
			true,
			true,
			true,
			true,
			true,
			true
		]
		expect(_proof.every(Boolean)).toBe(true)
		void _badNoAny
	})
})

describe('seededRandom', () => {
	test('produces deterministic sequences in [0, 1) and rejects non-finite seeds', () => {
		const a = seededRandom(12345)
		const b = seededRandom(12345)
		const c = seededRandom(54321)

		const seqA = Array.from({ length: 10 }, () => a())
		const seqB = Array.from({ length: 10 }, () => b())
		const seqC = Array.from({ length: 10 }, () => c())

		expect(seqA).toEqual(seqB)
		expect(seqA).not.toEqual(seqC)
		for (const value of seqA) {
			expect(value).toBeGreaterThanOrEqual(0)
			expect(value).toBeLessThan(1)
		}

		expect(() => seededRandom(Number.NaN)).toThrow('finite seed')
		expect(() => seededRandom(Number.POSITIVE_INFINITY)).toThrow('finite seed')
	})
})

describe('roundTripFailures', () => {
	test('works synchronously with Zod 4 codecs and uses isDeepStrictEqual by default', () => {
		const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
			decode: (iso) => new Date(iso),
			encode: (date) => date.toISOString()
		})

		const validSamples = [
			new Date('2026-01-01T00:00:00.000Z'),
			new Date('2026-12-09T11:30:00.123Z')
		]
		expect(roundTripFailures(isoDateCodec, validSamples)).toEqual([])

		// Lossy codec reports the mismatched value, encoded wire form, and decoded form.
		const lossyCodec = z.codec(z.string(), z.string(), {
			decode: (wire) => wire.trim(),
			encode: (value) => value
		})
		expect(roundTripFailures(lossyCodec, ['clean', ' padded '])).toEqual([
			{ value: ' padded ', encoded: ' padded ', decoded: 'padded' }
		])

		// Custom equals override can relax equality.
		expect(
			roundTripFailures(lossyCodec, [' padded '], {
				equals: (left, right) => left.trim() === right.trim()
			})
		).toEqual([])
	})

	test('reports encode and decode failures', () => {
		const flakyCodec: SafeCodec<number> = {
			safeEncode: (n) =>
				n < 0
					? { success: false, error: { issues: ['negative'] } }
					: { success: true, data: String(n) },
			safeDecode: (wire) =>
				wire === '99'
					? { success: false, error: { issues: ['forbidden'] } }
					: { success: true, data: Number(wire) }
		}

		const failures = roundTripFailures(flakyCodec, [1, -5, 99])
		expect(failures).toEqual([
			{ value: -5, encoded: { issues: ['negative'] }, decoded: undefined },
			{ value: 99, encoded: '99', decoded: { issues: ['forbidden'] } }
		])

		// Unidirectional Zod transforms throw on safeEncode and are reported as failures.
		const oneWay = z.string().transform((s) => s.length)
		const transformFailures = roundTripFailures(oneWay, [3])
		expect(transformFailures).toHaveLength(1)
		expect(transformFailures[0]?.value).toBe(3)
		expect(transformFailures[0]?.encoded).toBeInstanceOf(Error)
		expect(transformFailures[0]?.decoded).toBeUndefined()
	})
})

describe('assertJsonSchemaSafe', () => {
	test('passes for JSON-Schema-safe schemas and throws naming direction for transforms', () => {
		const safe = z.strictObject({
			id: z.string(),
			count: z.number().int(),
			optionalNote: z.string().optional()
		})
		expect(() => assertJsonSchemaSafe(safe, 'Order')).not.toThrow()

		const withTransform = z.string().transform((s) => s.length)
		expect(() => assertJsonSchemaSafe(withTransform, 'TextLength')).toThrow(
			/Schema "TextLength" is not JSON-Schema-safe for io: "output"/
		)

		const brokenInput = {
			toJSONSchema: (params?: { io?: 'input' | 'output' }) => {
				if (params?.io === 'input') throw new Error('unsupported input type')
				return {}
			}
		}
		expect(() => assertJsonSchemaSafe(brokenInput)).toThrow(
			'Schema is not JSON-Schema-safe for io: "input": unsupported input type'
		)
	})
})

describe('forEachRegistered', () => {
	test('visits every registered entry with paired fixture and enforces exact key parity', () => {
		const registry = defineRegistry({
			card: { key: 'card', feeBps: 150 },
			cash: { key: 'cash', feeBps: 0 }
		})

		const visited: string[] = []
		const validFixtures = {
			card: { sample: '4242' },
			cash: { sample: '100' }
		} as const

		forEachRegistered(registry, validFixtures, (key, entry, fixture) => {
			visited.push(`${key}:${entry.feeBps}:${fixture.sample}`)
		})
		expect(visited).toEqual(['card:150:4242', 'cash:0:100'])

		expect(() =>
			forEachRegistered(
				registry,
				{ card: { sample: '4242' } } as unknown as typeof validFixtures,
				() => {}
			)
		).toThrow('missing: cash')

		expect(() =>
			forEachRegistered(
				registry,
				{
					card: { sample: '4242' },
					cash: { sample: '100' },
					extra: { sample: 'x' }
				} as unknown as typeof validFixtures,
				() => {}
			)
		).toThrow('extra: extra')

		const extraFixtures = {
			card: { sample: '4242' },
			cash: { sample: '100' },
			voucher: { sample: 'v1' }
		} as const

		const _typeCheck = () => {
			// @ts-expect-error pre-declared fixtures variable carries extra key 'voucher'
			forEachRegistered(registry, extraFixtures, () => {})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

describe('transitionGraphProblems', () => {
	test('passes on valid transition graphs including createStateMachine().config.stateTransitions', () => {
		type Status = 'draft' | 'open' | 'paid' | 'void'
		type Action = 'finalize' | 'pay' | 'cancel'
		const invoiceMachine = createStateMachine<
			Status,
			Action,
			{ status: Status }
		>({
			initialState: 'draft',
			stateActionMap: {
				draft: { finalize: 'open', cancel: 'void' },
				open: { pay: 'paid', cancel: 'void' },
				paid: {},
				void: {}
			}
		})

		expect(
			transitionGraphProblems({
				initial: 'draft',
				transitions: invoiceMachine.config.stateTransitions,
				terminal: ['paid', 'void']
			})
		).toEqual([])
	})

	test('flags unreachable states, unknown targets, and outgoing edges from terminal states', () => {
		const problems = transitionGraphProblems({
			initial: 'pending',
			transitions: {
				pending: ['done', 'ghost' as 'done'],
				done: ['pending'],
				orphan: ['done']
			},
			terminal: ['done']
		})

		expect(problems).toEqual([
			{ kind: 'unknown-target', from: 'pending', to: 'ghost' },
			{ kind: 'terminal-has-outgoing', state: 'done', targets: ['pending'] },
			{ kind: 'unreachable', state: 'orphan' }
		])
	})

	test('throws when initial or terminal states are not declared in transitions', () => {
		expect(() =>
			transitionGraphProblems({
				initial: 'missing' as 'a',
				transitions: { a: [] }
			})
		).toThrow('initial state "missing" is not declared')

		expect(() =>
			transitionGraphProblems({
				initial: 'a',
				transitions: { a: [] },
				terminal: ['ghost' as 'a']
			})
		).toThrow('terminal state "ghost" is not declared')
	})
})

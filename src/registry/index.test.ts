import { describe, expect, test } from 'bun:test'
import type { Equal, Expect } from '../testing'
import {
	assertPairedRegistry,
	defineRegistry,
	indexRegistry,
	type KeyedUnder,
	type NoExtraKeys
} from '.'

describe('indexRegistry', () => {
	test('a fixed key selects its own parameters and result across feature lists', async () => {
		const totals = [
			{ key: 'sales.total', resolve: async (days: number) => days * 2 }
		] as const
		const { keys, get } = indexRegistry([
			...totals,
			{ key: 'sales.rows', resolve: async (region: string) => [{ region }] }
		])
		const ordered: readonly ['sales.total', 'sales.rows'] = keys
		expect(ordered).toEqual(['sales.total', 'sales.rows'])
		expect(get('sales.total')).toBe(totals[0])
		const total: number = await get('sales.total').resolve(3)
		const rows: { region: string }[] = await get('sales.rows').resolve('eu')
		expect(total).toBe(6)
		expect(rows).toEqual([{ region: 'eu' }])

		const _typeCheck = (key: string, known: (typeof keys)[number]) => {
			const entry = get(known)
			type _Both = Expect<Equal<typeof entry.key, typeof known>>
			get('sales.rows').resolve('eu')
			// @ts-expect-error a row query takes a region
			get('sales.rows').resolve(3)
			get(key)?.key
			// @ts-expect-error a caller-supplied key might not exist
			get(key).key
		}
	})

	test('rejects duplicate keys and handles prototype names as ordinary strings', () => {
		expect(() => indexRegistry([{ key: 'wait' }, { key: 'wait' }])).toThrow(
			'Duplicate registry key "wait"'
		)
		const registry = indexRegistry([{ key: '__proto__', label: 'Prototype' }])
		expect(registry.get('__proto__').label).toBe('Prototype')
		expect(registry.get('constructor')).toBeUndefined()
		expect(registry.get('toString')).toBeUndefined()
		expect(indexRegistry([]).get('unknown')).toBeUndefined()
		expect(() => indexRegistry([{ key: 42 as unknown as string }])).toThrow(
			'42'
		)
	})

	test('snapshots membership and preserves the entries themselves', () => {
		const entries = [{ key: '10' }, { key: '2' }]
		const registry = indexRegistry(entries)
		const removed = entries.pop()
		expect(registry.keys).toEqual(['10', '2'])
		expect(Object.isFrozen(registry.keys)).toBe(true)
		expect(Object.isFrozen(registry)).toBe(true)
		expect(registry.get('2')).toBe(removed)
		const _typeCheck = (get: typeof registry.get) => {
			// @ts-expect-error the index is frozen
			registry.get = get
			// @ts-expect-error its ordered keys are frozen too
			registry.keys.push('3')
		}
	})

	test('only a fixed position with a single key guarantees a match', () => {
		const _typeCheck = (
			rows: readonly { key: 'wait' }[],
			choice: 'wait' | 'branch',
			pattern: `task.${string}`,
			variants: readonly [{ key: 'a' }] | readonly [{ key: 'b' }]
		) => {
			const actions = indexRegistry([{ key: 'stop' }, ...rows])
			const _stop: 'stop' = actions.get('stop').key
			// @ts-expect-error the spread can be empty
			actions.get('wait').key
			// @ts-expect-error an array element type cannot prove membership
			indexRegistry(rows).get('wait').key
			// @ts-expect-error one entry may be either key
			indexRegistry([{ key: choice }]).get('branch').key
			// @ts-expect-error a template key may be a different string
			indexRegistry([{ key: pattern }]).get('task.start').key
			// @ts-expect-error the selected tuple may not contain a
			indexRegistry(variants).get('a').key
			// @ts-expect-error entries need string keys
			indexRegistry([{ key: 42 }])
		}
		expect(indexRegistry([{ key: 'stop' }]).get('wait')).toBeUndefined()
	})
})

describe('defineRegistry', () => {
	test('freezes a shallow copy and preserves literal key types', () => {
		const input = {
			card: { key: 'card', label: 'Card' },
			cash: { key: 'cash', label: 'Cash' },
			plain: { label: 'No key field' }
		} as const
		const mutableInput = { ...input }
		const registry = defineRegistry(mutableInput)

		expect(Object.isFrozen(registry)).toBe(true)
		expect(registry).not.toBe(mutableInput)
		expect(registry.card.key).toBe('card')
		expect(registry.plain.label).toBe('No key field')

		// Mutating the input does not affect the returned shallow copy.
		Object.assign(mutableInput, { extra: { key: 'extra' } })
		expect('extra' in registry).toBe(false)

		const cardKey: 'card' = registry.card.key
		expect(cardKey).toBe('card')
	})

	test('accepts an empty registry', () => {
		const empty = defineRegistry({})
		expect(Object.isFrozen(empty)).toBe(true)
		expect(Object.keys(empty)).toEqual([])
	})

	test('throws at runtime when an entry declares a mismatched key', () => {
		const broken = {
			card: { key: 'cash' }
		} as unknown as KeyedUnder<{ card: { key: 'card' } }>

		expect(() => defineRegistry(broken)).toThrow(
			'Registry entry "card" declares mismatched key "cash"'
		)
	})

	test('rejects mismatched .key at compile time with positive twin', () => {
		const validInline = defineRegistry({
			alpha: { key: 'alpha', count: 1 },
			beta: { key: 'beta', count: 2 }
		})
		const alphaKey: 'alpha' = validInline.alpha.key
		expect(alphaKey).toBe('alpha')

		const validVar = {
			alpha: { key: 'alpha', count: 1 }
		} as const
		const fromVar = defineRegistry(validVar)
		expect(fromVar.alpha.count).toBe(1)

		const _typeCheck = () => {
			defineRegistry({
				// @ts-expect-error entry key 'wrong' does not match registry key 'alpha'
				alpha: { key: 'wrong', count: 1 }
			})

			const badVar = {
				alpha: { key: 'beta', count: 1 }
			} as const
			// @ts-expect-error pre-declared variable with mismatched key is rejected
			defineRegistry(badVar)
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

describe('assertPairedRegistry', () => {
	test('verifies 1:1 parity and contract identity and returns a frozen shallow copy', () => {
		const card = { key: 'card' } as const
		const cash = { key: 'cash' } as const
		const contracts = defineRegistry({ card, cash })

		const mutableImpls = {
			card: { contract: contracts.card, run: () => 'charged' },
			cash: { contract: contracts.cash, run: () => 'counted' }
		}
		const impls = assertPairedRegistry(contracts, mutableImpls)

		expect(Object.isFrozen(impls)).toBe(true)
		expect(impls).not.toBe(mutableImpls)
		expect(impls.card.contract).toBe(contracts.card)
		expect(impls.cash.run()).toBe('counted')
	})

	test('throws on missing keys, extra keys, and wrong contract instances', () => {
		const card = { key: 'card' } as const
		const cash = { key: 'cash' } as const
		const contracts = defineRegistry({ card, cash })

		expect(() =>
			assertPairedRegistry(contracts, {
				card: { contract: contracts.card }
			})
		).toThrow(/missing: cash/)

		expect(() =>
			assertPairedRegistry(contracts, {
				card: { contract: contracts.card },
				cash: { contract: contracts.cash },
				voucher: { contract: { key: 'voucher' } }
			})
		).toThrow(/extra: voucher/)

		// Structurally identical object, but not the registered contract instance.
		expect(() =>
			assertPairedRegistry(contracts, {
				card: { contract: { key: 'card' } },
				cash: { contract: contracts.cash }
			})
		).toThrow(
			'Paired registry entry "card" does not reference the registered contract instance'
		)
	})

	test('NoExtraKeys rejects extra keys on a pre-declared variable with positive twin', () => {
		const contracts = defineRegistry({
			card: { key: 'card', optionalFlag: undefined as boolean | undefined },
			cash: { key: 'cash' }
		})

		function pair<
			const C extends Readonly<Record<string, { readonly key: string }>>,
			const I extends { readonly [K in keyof C]: { readonly contract: C[K] } }
		>(c: C, impls: I & NoExtraKeys<I, C>): Readonly<I> {
			return assertPairedRegistry(c, impls)
		}

		const exactImpls = {
			card: { contract: contracts.card },
			cash: { contract: contracts.cash }
		} as const
		const paired = pair(contracts, exactImpls)
		expect(paired.card.contract).toBe(contracts.card)

		const extraImpls = {
			card: { contract: contracts.card },
			cash: { contract: contracts.cash },
			bonus: { contract: contracts.card }
		} as const

		const _typeCheck = () => {
			// @ts-expect-error pre-declared variable carries extra key 'bonus' rejected by NoExtraKeys
			pair(contracts, extraImpls)
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

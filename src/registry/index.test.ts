import { describe, expect, test } from 'bun:test'
import {
	assertPairedRegistry,
	defineRegistry,
	type KeyedUnder,
	type NoExtraKeys
} from '.'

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
		;(mutableInput as Record<string, unknown>).extra = { key: 'extra' }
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

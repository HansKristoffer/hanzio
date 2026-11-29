import { describe, expect, test } from 'bun:test'
import { InvariantError } from '../error'
import {
	hasKey,
	isBoolean,
	isDefined,
	isFunction,
	isNonEmpty,
	isNumber,
	isOneOf,
	isPlainObject,
	isRecord,
	isString,
	isTruthy,
	nonEmpty
} from '.'

describe('object guards', () => {
	test('isRecord accepts non-null non-array objects', () => {
		expect(isRecord({})).toBe(true)
		expect(isRecord(new Date())).toBe(true)
		expect(isRecord(Object.create(null))).toBe(true)
		expect(isRecord([])).toBe(false)
		expect(isRecord(null)).toBe(false)
		expect(isRecord('x')).toBe(false)
	})

	test('isPlainObject rejects class instances', () => {
		expect(isPlainObject({ a: 1 })).toBe(true)
		expect(isPlainObject(Object.create(null))).toBe(true)
		expect(isPlainObject(new Date())).toBe(false)
		expect(isPlainObject(new Map())).toBe(false)
		expect(isPlainObject(new (class {})())).toBe(false)
		expect(isPlainObject([])).toBe(false)
	})

	test('hasKey checks own properties and narrows unknown keys', () => {
		const labels = { draft: 'Draft', sent: 'Sent' }
		const key: string = 'draft'
		expect(hasKey(labels, 'toString')).toBe(false)
		expect(hasKey(labels, 'sent')).toBe(true)
		if (hasKey(labels, key)) {
			const _label: string = labels[key]
			expect(_label).toBe('Draft')
		}
		// @ts-expect-error string cannot index labels without narrowing
		const _unsafe: string = labels[key]

		const unknownKey: unknown = 'sent'
		if (hasKey(labels, unknownKey)) {
			const _narrowed: 'draft' | 'sent' = unknownKey
			expect(labels[_narrowed]).toBe('Sent')
		}

		const tricky = { null: 1, undefined: 2, '[object Object]': 3 }
		expect(hasKey(tricky, null)).toBe(false)
		expect(hasKey(tricky, undefined)).toBe(false)
		expect(hasKey(tricky, {})).toBe(false)

		const sym = Symbol('k')
		const withSym = { [sym]: 'ok', 1: 'one' }
		expect(hasKey(withSym, sym)).toBe(true)
		expect(hasKey(withSym, 1)).toBe(true)
	})
})

describe('primitive guards', () => {
	test('isDefined and isTruthy filter with narrowed types', () => {
		const values = [1, null, 0, undefined, 2]
		const defined: number[] = values.filter(isDefined)
		expect(defined).toEqual([1, 0, 2])

		const mixed = ['a', '', null, 'b'] as const
		const truthy: ('a' | 'b')[] = mixed.filter(isTruthy)
		expect(truthy).toEqual(['a', 'b'])
		// @ts-expect-error null is removed from the element type
		const _withNull: null[] = mixed.filter(isTruthy)
		expect(isTruthy(0n)).toBe(false)
	})

	test('typeof guards', () => {
		expect(isString('')).toBe(true)
		expect(isString(1)).toBe(false)
		expect(isNumber(0)).toBe(true)
		expect(isNumber(Number.POSITIVE_INFINITY)).toBe(true)
		expect(isNumber(Number.NaN)).toBe(false)
		expect(isNumber('1')).toBe(false)
		expect(isBoolean(false)).toBe(true)
		expect(isBoolean(0)).toBe(false)
		expect(isFunction(() => {})).toBe(true)
		expect(isFunction(class {})).toBe(true)
		expect(isFunction({})).toBe(false)

		const format = (value: string | ((n: number) => string)) =>
			isFunction(value) ? value(1) : value
		expect(format((n) => `${n}`)).toBe('1')
		expect(format('x')).toBe('x')
	})

	test('isFunction keeps exact signatures and never narrows to any', () => {
		function _types(union: string | ((n: number) => string), input: unknown) {
			if (isFunction(union)) {
				const _exact: (n: number) => string = union
				// @ts-expect-error the exact signature takes a number
				union('x')
			} else {
				const _rest: string = union
			}
			if (isFunction(input)) {
				const result = input()
				// @ts-expect-error the result is unknown, not any
				result.toFixed()
				// @ts-expect-error a narrowed unknown takes no arguments
				input(1)
			}
		}
		expect(isFunction(_types)).toBe(true)
	})
})

describe('isOneOf', () => {
	const STATUSES = ['draft', 'sent'] as const

	test('checks membership and narrows', () => {
		const input: unknown = 'sent'
		expect(isOneOf(STATUSES, 'nope')).toBe(false)
		if (isOneOf(STATUSES, input)) {
			const _status: 'draft' | 'sent' = input
			// @ts-expect-error narrowed to the list's literals only
			const _draft: 'draft' = input
			expect(_status).toBe('sent')
		}
		expect(isOneOf([undefined], undefined)).toBe(true)
	})

	test('curried form returns a guard for both small and large lists', () => {
		const isStatus = isOneOf(STATUSES)
		const filtered: ('draft' | 'sent')[] = ['draft', 'x', 'sent'].filter(
			isStatus
		)
		expect(filtered).toEqual(['draft', 'sent'])
		expect(isStatus(undefined)).toBe(false)

		const many = ['a', 'b', 'c', 'd', 'e', Number.NaN] as const
		const isMany = isOneOf(many)
		expect(isMany('e')).toBe(true)
		expect(isMany(Number.NaN)).toBe(true)
		expect(isMany('z')).toBe(false)
		expect(isOneOf(many, 'a')).toBe(true)
		expect(isOneOf(many, undefined)).toBe(false)
	})
})

describe('non-empty arrays', () => {
	test('isNonEmpty narrows readonly and mutable arrays appropriately', () => {
		const readonlyItems: readonly number[] = [1]
		expect(isNonEmpty([])).toBe(false)
		if (isNonEmpty(readonlyItems)) {
			const _first: number = readonlyItems[0]
			expect(_first).toBe(1)
			const _typeCheck = () => {
				// @ts-expect-error readonly input stays readonly
				readonlyItems.push(2)
			}
			expect(_typeCheck).toBeInstanceOf(Function)
		}

		const mutableItems: number[] = [1]
		if (isNonEmpty(mutableItems)) {
			const _tuple: [number, ...number[]] = mutableItems
			mutableItems.push(2)
			expect(_tuple).toEqual([1, 2])
		}
	})

	test('nonEmpty returns a typed copy or throws', () => {
		const source = ['a', 'b'] as const
		const result: ['a' | 'b', ...('a' | 'b')[]] = nonEmpty(source)
		expect(result).toEqual(['a', 'b'])
		expect(result).not.toBe(source)
		expect(() => nonEmpty([])).toThrow(
			new InvariantError('Expected a non-empty array')
		)
		expect(() => nonEmpty([], 'No models')).toThrow('No models')
	})
})

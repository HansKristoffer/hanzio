import { describe, expect, test } from 'bun:test'
import {
	chunkArray,
	compact,
	countBy,
	countByMap,
	findArrayDifferenceByKey,
	getUniqueValues,
	getUniqueValuesByKey,
	groupBy,
	groupByMap,
	keyBy,
	partition,
	pickItemsInArray,
	range,
	sortBy,
	sumBy,
	toArray
} from '.'

describe('array utilities', () => {
	test('chunkArray splits arrays into fixed-size chunks', () => {
		expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
		expect(chunkArray([1, 2], 5)).toEqual([[1, 2]])
		expect(chunkArray([], 2)).toEqual([])
	})

	test('chunkArray rejects non-positive and non-integer sizes', () => {
		expect(() => chunkArray([1], 0)).toThrow('positive integer, got 0')
		expect(() => chunkArray([1], -2)).toThrow('positive integer, got -2')
		expect(() => chunkArray([1], 1.5)).toThrow('positive integer, got 1.5')
		expect(() => chunkArray([1], Number.NaN)).toThrow(
			'positive integer, got NaN'
		)
	})

	test('findArrayDifferenceByKey groups new, upsert, and delete items', () => {
		const current = [
			{ id: 1, name: 'one' },
			{ id: 2, name: 'two' }
		]
		const next = [
			{ id: 2, name: 'updated two' },
			{ id: 3, name: 'three' }
		]

		expect(findArrayDifferenceByKey(current, next, 'id')).toEqual({
			new: [{ id: 3, name: 'three' }],
			upsert: [{ id: 2, name: 'updated two' }],
			delete: [{ id: 1, name: 'one' }]
		})
	})

	test('findArrayDifferenceByKey accepts a key function', () => {
		const current = [{ id: 1 }, { id: 2 }]
		const next = [{ userId: 2 }, { userId: 3 }]

		expect(
			findArrayDifferenceByKey(current, next, (item) =>
				'id' in item ? item.id : item.userId
			)
		).toEqual({
			new: [{ userId: 3 }],
			upsert: [{ userId: 2 }],
			delete: [{ id: 1 }]
		})
	})

	test('findArrayDifferenceByKey splits upsert with isEqual', () => {
		const current = [
			{ id: 1, name: 'one' },
			{ id: 2, name: 'two' }
		]
		const next = [
			{ id: 1, name: 'one' },
			{ id: 2, name: 'changed' }
		]

		const difference = findArrayDifferenceByKey(current, next, 'id', {
			isEqual: (a, b) => a.name === b.name
		})
		const update: { id: number; name: string }[] = difference.update

		expect(update).toEqual([{ id: 2, name: 'changed' }])
		expect(difference.unchanged).toEqual([{ id: 1, name: 'one' }])
		expect(difference.upsert).toEqual(next)
		expect(difference.delete).toEqual([])
	})

	test('findArrayDifferenceByKey keeps every current item that matches a key', () => {
		expect(
			findArrayDifferenceByKey([{ id: 1 }, { id: 1 }], [{ id: 1 }], 'id').delete
		).toEqual([])
	})

	test('findArrayDifferenceByKey calls key function once per item and accepts explicit undefined isEqual', () => {
		let calls = 0
		const current = [{ id: 1 }, { id: 2 }, { id: 3 }]
		const next = [{ id: 2 }, { id: 4 }]
		const diff = findArrayDifferenceByKey(
			current,
			next,
			(item) => {
				calls++
				return item.id
			},
			{ isEqual: undefined }
		)

		expect(calls).toBe(current.length + next.length)
		expect(diff).toEqual({
			new: [{ id: 4 }],
			upsert: [{ id: 2 }],
			delete: [{ id: 1 }, { id: 3 }]
		})
	})

	test('getUniqueValues keeps first unique serialized value', () => {
		expect(getUniqueValues([1, 1, 2, 3, 2])).toEqual([1, 2, 3])
		expect(getUniqueValues([{ id: 1 }, { id: 1 }, { id: 2 }])).toEqual([
			{ id: 1 },
			{ id: 2 }
		])
		expect(
			getUniqueValues([
				{ a: 1, b: 2 },
				{ b: 2, a: 1 }
			])
		).toEqual([{ a: 1, b: 2 }])
	})

	test('getUniqueValues compares objects by value, not by reference', () => {
		class Point {
			constructor(
				readonly x: number,
				readonly y: number
			) {}
		}
		const point = new Point(1, 2)
		expect(getUniqueValues([point, { x: 1, y: 2 }])).toEqual([point])
		expect(getUniqueValues([{ a: undefined }, {}])).toHaveLength(1)
		expect(
			getUniqueValues([new Set([1, 2]), new Set([1, 2]), new Set([2, 1])])
		).toHaveLength(2)
		expect(getUniqueValues([Number.NaN, Number.NaN, 1n, '1n'])).toHaveLength(3)
	})

	test('getUniqueValues distinguishes primitives that collide in JSON serialization', () => {
		const result = getUniqueValues([
			null,
			Number.NaN,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			10n,
			'10n',
			undefined,
			'undefined'
		])
		expect(result).toHaveLength(8)
		expect(result[0]).toBeNull()
		expect(Number.isNaN(result[1])).toBe(true)
		expect(result[2]).toBe(Number.POSITIVE_INFINITY)
		expect(result[3]).toBe(Number.NEGATIVE_INFINITY)
		expect(result[4]).toBe(10n)
		expect(result[5]).toBe('10n')
		expect(result[6]).toBeUndefined()
		expect(result[7]).toBe('undefined')
	})

	test('getUniqueValuesByKey keeps first item for each key value', () => {
		const items = [
			{ id: 'a', value: 1 },
			{ id: 'a', value: 2 },
			{ id: 'b', value: 3 }
		]

		expect(getUniqueValuesByKey(items, 'id')).toEqual([
			{ id: 'a', value: 1 },
			{ id: 'b', value: 3 }
		])
		expect(getUniqueValuesByKey(items, (item) => item.value % 2)).toEqual([
			{ id: 'a', value: 1 },
			{ id: 'a', value: 2 }
		])
	})

	test('compact removes null and undefined values', () => {
		expect(compact([1, null, 2, undefined, 3])).toEqual([1, 2, 3])

		const values = compact(['a', null] as const)
		const typedValues: 'a'[] = values
		expect(typedValues).toEqual(['a'])
	})

	test('groupBy groups by property or callback', () => {
		const items = [
			{ type: 'fruit', name: 'apple', quantity: 1 },
			{ type: 'fruit', name: 'pear', quantity: 2 },
			{ type: 'veg', name: 'carrot', quantity: 3 }
		]

		expect(groupBy(items, 'type')).toEqual({
			fruit: [items[0]!, items[1]!],
			veg: [items[2]!]
		})
		expect(groupBy(items, (item) => item.quantity % 2)).toEqual({
			1: [items[0]!, items[2]!],
			0: [items[1]!]
		})
	})

	test('keyBy indexes items by property or callback', () => {
		const items = [
			{ id: 'a', value: 1 },
			{ id: 'b', value: 2 }
		] as const

		expect(keyBy(items, 'id')).toEqual({
			a: items[0],
			b: items[1]
		})
		expect(keyBy(items, (item) => item.value)).toEqual({
			1: items[0],
			2: items[1]
		})
	})

	test('partition splits items by predicate', () => {
		expect(partition([1, 2, 3, 4], (item) => item % 2 === 0)).toEqual([
			[2, 4],
			[1, 3]
		])
	})

	test('pickItemsInArray filters items by key values', () => {
		const items = [
			{ id: 1, name: 'one' },
			{ id: 2, name: 'two' },
			{ id: 3, name: 'three' }
		]

		expect(pickItemsInArray(items, 'id', [1, 3])).toEqual([
			items[0]!,
			items[2]!
		])
	})

	test('pickItemsInArray narrows discriminated unions by selected values', () => {
		type Item =
			| { type: 'user'; name: string }
			| { type: 'team'; members: number }
			| { type: 'org'; slug: string }

		const items: Item[] = [
			{ type: 'user', name: 'Ada' },
			{ type: 'team', members: 2 },
			{ type: 'org', slug: 'acme' }
		]

		const picked = pickItemsInArray(items, 'type', ['user', 'org'] as const)
		const narrowed: Array<
			{ type: 'user'; name: string } | { type: 'org'; slug: string }
		> = picked

		// @ts-expect-error `team` was excluded by the selected discriminants.
		const _teamOnly: Array<{ type: 'team'; members: number }> = picked

		expect(narrowed).toEqual([
			{ type: 'user', name: 'Ada' },
			{ type: 'org', slug: 'acme' }
		])
	})

	test('groupBy results are partial records', () => {
		const groups = groupBy([{ type: 'a' as 'a' | 'b' }], 'type')
		const missing: { type: 'a' | 'b' }[] | undefined = groups.b
		expect(missing).toBeUndefined()
	})

	test('keyBy results are partial records', () => {
		const keyed = keyBy([{ id: 'a' as 'a' | 'b' }], 'id')
		const missing: { id: 'a' | 'b' } | undefined = keyed.b
		expect(missing).toBeUndefined()

		const byFn = keyBy([1, 2], (value) => `n${value}`)
		// @ts-expect-error keyBy values may be missing
		const _required: number = byFn.n3
		expect(byFn.n3).toBeUndefined()
	})

	test('groupBy, countBy and keyBy only accept property-key-valued properties', () => {
		type Row = {
			id: number
			slug?: string | undefined
			meta: { tag: string }
			flag: boolean
		}
		const rows: Row[] = [
			{ id: 1, slug: 'a', meta: { tag: 'x' }, flag: true },
			{ id: 2, meta: { tag: 'y' }, flag: false }
		]

		const bySlug = groupBy(rows, 'slug')
		const slugGroup: Row[] | undefined = bySlug.a
		expect(slugGroup).toEqual([rows[0]!])
		const byId: Partial<Record<number, number>> = countBy(rows, 'id')
		expect(byId).toEqual({ 1: 1, 2: 1 })
		expect(keyBy(rows, 'id')[2]).toBe(rows[1]!)

		function _rejectsNonKeyProperties() {
			// @ts-expect-error objects cannot be record keys
			groupBy(rows, 'meta')
			// @ts-expect-error booleans cannot be record keys
			countBy(rows, 'flag')
			// @ts-expect-error objects cannot be record keys
			keyBy(rows, 'meta')
		}
	})

	test('compact infers NonNullable item types', () => {
		const values: (string | number | null | undefined)[] = ['a', null, 1]
		const compacted: (string | number)[] = compact(values)
		// @ts-expect-error null was removed
		const _withNull: null[] = compact(values)
		expect(compacted).toEqual(['a', 1])
	})

	test('groupByMap and countByMap keep key order, types and nullish keys', () => {
		type Row = { id: string; team: 'a' | 'b' | null; parent?: string }
		const rows: Row[] = [
			{ id: '10', team: 'a' },
			{ id: '2', team: null },
			{ id: 'constructor', team: 'a', parent: '10' }
		]

		const byTeam = groupByMap(rows, 'team')
		const teamKeys: ('a' | 'b' | null)[] = [...byTeam.keys()]
		expect(teamKeys).toEqual(['a', null])
		expect(byTeam.get(null)).toEqual([rows[1]!])

		const byParent = groupByMap(rows, 'parent')
		expect([...byParent.keys()]).toEqual([undefined, '10'])

		const byId = groupByMap(rows, (row) => row.id)
		expect([...byId.keys()]).toEqual(['10', '2', 'constructor'])
		expect(byId.get('toString')).toBeUndefined()
		for (const [, group] of byId) {
			const required: Row[] = group
			expect(required.length).toBe(1)
		}

		const counts = countByMap(rows, 'team')
		const count: number | undefined = counts.get('a')
		expect(count).toBe(2)
		expect(counts.get(null)).toBe(1)
		expect([...countByMap([3, 1, 3], (value) => value)]).toEqual([
			[3, 2],
			[1, 1]
		])
		expect(groupByMap([], 'length').size).toBe(0)

		function _keepsKeyTypes() {
			// @ts-expect-error 'c' is not a team
			byTeam.get('c')
			// @ts-expect-error not a property of Row
			groupByMap(rows, 'missing')
		}
	})

	test('countBy counts by property or callback', () => {
		const items = [{ type: 'a' }, { type: 'b' }, { type: 'a' }]
		expect(countBy(items, 'type')).toEqual({ a: 2, b: 1 })
		expect(countBy([1, 2, 3], (value) => (value % 2 ? 'odd' : 'even'))).toEqual(
			{ odd: 2, even: 1 }
		)
	})

	test('toArray normalizes single values and nullish input', () => {
		const source = [1, 2]
		expect(toArray(source)).toEqual([1, 2])
		expect(toArray(source)).not.toBe(source)
		expect(toArray(1)).toEqual([1])
		expect(toArray(null)).toEqual([])
		expect(toArray(undefined)).toEqual([])
	})

	test('sumBy sums a property or callback', () => {
		const items = [{ amount: 2 }, { amount: 3 }, { amount: undefined }]
		expect(sumBy(items, 'amount')).toBe(5)
		expect(sumBy([1, 2, 3], (value) => value * 2)).toBe(12)
		expect(sumBy([], (value: number) => value)).toBe(0)
	})

	test('sortBy sorts by multiple criteria without mutating', () => {
		const items = [
			{ name: 'b', age: 30 },
			{ name: 'a', age: null },
			{ name: 'c', age: 20 },
			{ name: 'a', age: 30 }
		]
		const original = [...items]

		expect(sortBy(items, 'age').map((item) => item.name)).toEqual([
			'c',
			'b',
			'a',
			'a'
		])
		expect(
			sortBy(items, { by: 'age', order: 'desc' }, (item) => item.name)
		).toEqual([items[3]!, items[0]!, items[2]!, items[1]!])
		expect(items).toEqual(original)
		expect(sortBy([3, 1, 2])).toEqual([1, 2, 3])
	})

	test('sortBy is stable', () => {
		const items = [
			{ group: 1, id: 'a' },
			{ group: 0, id: 'b' },
			{ group: 1, id: 'c' },
			{ group: 0, id: 'd' }
		]
		expect(sortBy(items, 'group').map((item) => item.id)).toEqual([
			'b',
			'd',
			'a',
			'c'
		])
	})

	test('range builds number sequences', () => {
		expect(range(4)).toEqual([0, 1, 2, 3])
		expect(range(1, 4)).toEqual([1, 2, 3])
		expect(range(0, 10, 3)).toEqual([0, 3, 6, 9])
		expect(range(3, 0)).toEqual([3, 2, 1])
		expect(range(0, 3, -1)).toEqual([])
		expect(() => range(0, 3, 0)).toThrow('zero')
	})

	test('range guards float overshoot and rejects non-finite arguments', () => {
		const asc = range(0.1, 0.4, 0.1)
		expect(asc).toHaveLength(3)
		expect(asc.every((n) => n < 0.4)).toBe(true)

		const desc = range(0.4, 0.1, -0.1)
		expect(desc).toHaveLength(3)
		expect(desc.every((n) => n > 0.1)).toBe(true)

		expect(() => range(Number.NaN)).toThrow('NaN')
		expect(() => range(Number.POSITIVE_INFINITY, 5)).toThrow('Infinity')
		expect(() => range(0, Number.POSITIVE_INFINITY)).toThrow('Infinity')
		expect(() => range(0, 5, Number.NaN)).toThrow('NaN')
		expect(() => range(0, 5, Number.POSITIVE_INFINITY)).toThrow('Infinity')
		expect(() => range(-1e308, 1e308, 1)).toThrow(RangeError)
	})

	test('groupBy, countBy and keyBy safely handle prototype property keys', () => {
		const items = [
			{ key: '__proto__', id: 1 },
			{ key: '__proto__', id: 2 },
			{ key: 'constructor', id: 3 },
			{ key: 'toString', id: 4 }
		]

		const grouped = groupBy(items, 'key')
		expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype)
		expect(Object.hasOwn(grouped, '__proto__')).toBe(true)
		expect(
			Object.getOwnPropertyDescriptor(grouped, '__proto__')?.value
		).toEqual([items[0]!, items[1]!])
		expect(
			Object.getOwnPropertyDescriptor(grouped, 'constructor')?.value
		).toEqual([items[2]!])
		expect(Object.getOwnPropertyDescriptor(grouped, 'toString')?.value).toEqual(
			[items[3]!]
		)

		const counted = countBy(items, 'key')
		expect(Object.getPrototypeOf(counted)).toBe(Object.prototype)
		expect(Object.hasOwn(counted, '__proto__')).toBe(true)
		expect(Object.getOwnPropertyDescriptor(counted, '__proto__')?.value).toBe(2)
		expect(Object.getOwnPropertyDescriptor(counted, 'constructor')?.value).toBe(
			1
		)
		expect(Object.getOwnPropertyDescriptor(counted, 'toString')?.value).toBe(1)

		const keyed = keyBy(items, 'key')
		expect(Object.getPrototypeOf(keyed)).toBe(Object.prototype)
		expect(Object.hasOwn(keyed, '__proto__')).toBe(true)
		expect(Object.getOwnPropertyDescriptor(keyed, '__proto__')?.value).toEqual(
			items[1]!
		)
		expect(
			Object.getOwnPropertyDescriptor(keyed, 'constructor')?.value
		).toEqual(items[2]!)
		expect(Object.getOwnPropertyDescriptor(keyed, 'toString')?.value).toEqual(
			items[3]!
		)
	})

	test('partition narrows matched and unmatched tuples with type predicates', () => {
		const mixed: (string | number | boolean)[] = [1, 'a', true, 2, 'b']
		const [strings, rest] = partition(
			mixed,
			(item): item is string => typeof item === 'string'
		)
		const _typedStrings: string[] = strings
		const _typedRest: (number | boolean)[] = rest
		const _typeCheck = () => {
			// @ts-expect-error strings does not contain numbers
			const _badMatched: number[] = strings
			// @ts-expect-error rest excludes string
			const _badUnmatched: string[] = rest
			void _badMatched
			void _badUnmatched
		}
		expect(_typeCheck).toBeInstanceOf(Function)
		expect(_typedStrings).toEqual(['a', 'b'])
		expect(_typedRest).toEqual([1, true, 2])
	})

	test('pickItemsInArray handles empty and large value lists and narrows multi-literal and wide unions', () => {
		const rows = [
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
			{ id: 6 }
		]
		expect(pickItemsInArray(rows, 'id', [])).toEqual([])
		expect(pickItemsInArray(rows, 'id', [1, 2, 3, 5, 6])).toEqual([
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
			{ id: 5 },
			{ id: 6 }
		])

		type Event =
			| { kind: 'click' | 'hover'; x: number }
			| { kind: 'keydown'; key: string }
		const events: Event[] = [
			{ kind: 'click', x: 10 },
			{ kind: 'keydown', key: 'Enter' }
		]
		const pointerEvents = pickItemsInArray(events, 'kind', ['click'])
		const _narrowPointer: { kind: 'click' | 'hover'; x: number }[] =
			pointerEvents
		expect(_narrowPointer).toEqual([{ kind: 'click', x: 10 }])

		type WideUnion =
			| { type: 'user'; name: string }
			| { type: string; data: unknown }
		const mixed: WideUnion[] = [
			{ type: 'user', name: 'Ada' },
			{ type: 'user', data: 42 }
		]
		const matched = pickItemsInArray(mixed, 'type', ['user'])
		const _typeCheck = () => {
			// @ts-expect-error keydown was excluded from pointerEvents
			const _badPointer: { kind: 'keydown'; key: string }[] = pointerEvents
			// @ts-expect-error wide `{ type: string }` member can match 'user' and must not be dropped
			const _unsoundNarrow: { type: 'user'; name: string }[] = matched
			void _badPointer
			void _unsoundNarrow
		}
		expect(_typeCheck).toBeInstanceOf(Function)
		expect(matched).toEqual(mixed)
	})

	test('sortBy evaluates keys lazily, fast-paths short arrays and puts NaN/Invalid Date last', () => {
		const single = [{ n: 1 }]
		let singleCalls = 0
		const singleCopy = sortBy(single, (item) => {
			singleCalls++
			return item.n
		})
		expect(singleCopy).toEqual(single)
		expect(singleCopy).not.toBe(single)
		expect(singleCalls).toBe(0)

		const items = [
			{ group: 2, tie: 'b' },
			{ group: 1, tie: 'a' },
			{ group: 3, tie: 'c' },
			{ group: 2, tie: 'a' }
		]
		let primaryCalls = 0
		let tieCalls = 0
		const sorted = sortBy(
			items,
			(item) => {
				primaryCalls++
				return item.group
			},
			(item) => {
				tieCalls++
				return item.tie
			}
		)
		expect(primaryCalls).toBe(items.length)
		// Only the two items in group 2 tie on the primary key.
		expect(tieCalls).toBe(2)
		expect(sorted).toEqual([items[1]!, items[3]!, items[0]!, items[2]!])

		expect(sortBy([Number.NaN, 3, null, 1, undefined, 2])).toEqual([
			1,
			2,
			3,
			Number.NaN,
			null,
			undefined
		])
		expect(
			sortBy([Number.NaN, 3, 1, 2], { by: (n) => n, order: 'desc' })
		).toEqual([3, 2, 1, Number.NaN])

		const badDate = new Date('invalid')
		const d1 = new Date(1000)
		const d2 = new Date(2000)
		expect(sortBy([badDate, d2, d1])).toEqual([d1, d2, badDate])
		expect(sortBy([badDate, d1, d2], { by: (d) => d, order: 'desc' })).toEqual([
			d2,
			d1,
			badDate
		])
	})
})

import { describe, expect, test } from 'bun:test'
import {
	deepFreeze,
	getAtPath,
	mapValues,
	omit,
	pick,
	recordFromKeys,
	setAtPath,
	typedEntries,
	typedFromEntries,
	typedKeys,
	typedKeysNonEmpty
} from '.'

describe('typed object helpers', () => {
	const user = { id: 1, name: 'Ada' }

	test('typedKeys and typedEntries keep key and value types', () => {
		const keys: ('id' | 'name')[] = typedKeys(user)
		expect(keys).toEqual(['id', 'name'])

		const entries: (['id', number] | ['name', string])[] = typedEntries(user)
		expect(entries).toEqual([
			['id', 1],
			['name', 'Ada']
		])
		// @ts-expect-error entries pair each key with its own value type
		const _wrong: ['id', string][] = typedEntries(user)

		const numeric = { 1: 'one', 2: true, label: 'x' } as const
		const numericKeys: ('1' | '2' | 'label')[] = typedKeys(numeric)
		const numericEntries: (['1', 'one'] | ['2', true] | ['label', 'x'])[] =
			typedEntries(numeric)
		expect(numericKeys).toEqual(['1', '2', 'label'])
		expect(numericEntries).toEqual([
			['1', 'one'],
			['2', true],
			['label', 'x']
		])

		type UserId = string & { readonly __brand: 'UserId' }
		const branded = { u1: 1 } as Record<UserId, number>
		const brandedKeys: UserId[] = typedKeys(branded)
		const brandedEntries: [UserId, number][] = typedEntries(branded)
		expect(brandedKeys).toEqual(['u1' as UserId])
		expect(brandedEntries).toEqual([['u1' as UserId, 1]])
	})

	test('typedKeysNonEmpty returns a non-empty tuple for objects with a required key', () => {
		const roles = { admin: 'Admin', member: 'Member' } as const
		const keys: ['admin' | 'member', ...('admin' | 'member')[]] =
			typedKeysNonEmpty(roles)
		expect(keys).toEqual(['admin', 'member'])
		const first: 'admin' | 'member' = keys[0]
		expect(first).toBe('admin')

		const mixed: { id: number; note?: string } = { id: 1 }
		const mixedKeys: ['id' | 'note', ...('id' | 'note')[]] =
			typedKeysNonEmpty(mixed)
		expect(mixedKeys).toEqual(['id'])

		// typedKeys keeps returning a plain array, so it can be reassigned to [].
		let plain = typedKeys(roles)
		plain = []
		expect(plain).toEqual([])

		expect(() =>
			typedKeysNonEmpty(Object.create({ inherited: 1 }) as { inherited: 1 })
		).toThrow('at least one own enumerable key')

		function _rejectsPossiblyEmptyObjects() {
			// @ts-expect-error a Record<string, …> may be empty
			typedKeysNonEmpty({} as Record<string, number>)
			// @ts-expect-error every key is optional
			typedKeysNonEmpty({} as { a?: number })
			// @ts-expect-error no keys
			typedKeysNonEmpty({})
		}
	})

	test('typedFromEntries and recordFromKeys build records', () => {
		const record: Record<'a' | 'b', number> = typedFromEntries([
			['a', 1],
			['b', 2]
		])
		expect(record).toEqual({ a: 1, b: 2 })

		const lengths = recordFromKeys(['en', 'da'], (key) => key.length)
		const _typed: Record<'en' | 'da', number> = lengths
		expect(lengths).toEqual({ en: 2, da: 2 })
	})

	test('mapValues maps each value with its key and guards __proto__', () => {
		const mapped: Record<'id' | 'name', string> = mapValues(
			user,
			(value, key) => `${key}=${value}`
		)
		expect(mapped).toEqual({ id: 'id=1', name: 'name=Ada' })

		const source = JSON.parse('{"__proto__":1,"a":2}') as Record<string, number>
		const withProto = mapValues(source, (value) => value * 10)
		expect(Object.getPrototypeOf(withProto)).toBe(Object.prototype)
		expect(Object.hasOwn(withProto, '__proto__')).toBe(true)
		expect(Object.getOwnPropertyDescriptor(withProto, '__proto__')?.value).toBe(
			10
		)
		expect(withProto.a).toBe(20)
	})

	test('mapValues keeps optional keys optional and stringifies numeric keys', () => {
		const config = { host: 'a' } as { host: string; readonly port?: number }
		const mapped = mapValues(config, String)
		const typed: { host: string; port?: string } = mapped
		mapped.port = '80'
		expect(typed).toEqual({ host: 'a', port: '80' })
		// @ts-expect-error host is still required
		const _noHost: { host: string } = mapValues({} as { host?: string }, String)

		const numeric = mapValues(
			{ 1: 'one', b: 2 },
			(value, key) => `${key}:${value}`
		)
		const numericTyped: { '1': string; b: string } = numeric
		const keyType = (_key: '1' | 'b') => {}
		mapValues({ 1: 'one', b: 2 }, (_value, key) => keyType(key))
		expect(numericTyped).toEqual({ 1: '1:one', b: 'b:2' })
	})

	test('pick and omit copy selected keys, guard prototypes and preserve unions', () => {
		const picked: { name: string } = pick(user, ['name'])
		expect(picked).toEqual({ name: 'Ada' })
		expect(pick({} as { a?: number }, ['a'])).toEqual({})

		// Inherited properties are not copied by pick.
		const proto = { inherited: 1 }
		const child = Object.assign(
			Object.create(proto) as { inherited?: number; own: number },
			{ own: 2 }
		)
		expect(pick(child, ['inherited', 'own'])).toEqual({ own: 2 })

		// Own __proto__ is defined as an own property without mutating prototype.
		const sourceWithProto = JSON.parse(
			'{"__proto__":{"polluted":true}}'
		) as Record<string, unknown>
		const pickedProto = pick(sourceWithProto, ['__proto__'])
		expect(Object.getPrototypeOf(pickedProto)).toBe(Object.prototype)
		expect(Object.hasOwn(pickedProto, '__proto__')).toBe(true)
		expect(
			Object.getOwnPropertyDescriptor(pickedProto, '__proto__')?.value
		).toEqual({ polluted: true })

		const omitted = omit(user, ['id'])
		const _typed: { name: string } = omitted
		// @ts-expect-error id was omitted
		omitted.id
		expect(omitted).toEqual({ name: 'Ada' })
		expect(user).toEqual({ id: 1, name: 'Ada' })

		// omit distributes over discriminated unions instead of collapsing variants.
		type Shape =
			| { kind: 'circle'; id: string; radius: number }
			| { kind: 'square'; id: string; side: number }
		const shape: Shape = { kind: 'circle', id: 's1', radius: 5 }
		const withoutId = omit(shape, ['id'])
		const _narrowedUnion:
			| { kind: 'circle'; radius: number }
			| { kind: 'square'; side: number } = withoutId
		expect(_narrowedUnion).toEqual({ kind: 'circle', radius: 5 })

		const _typeCheck = () => {
			// @ts-expect-error unknown keys are rejected
			pick(user, ['missing'])
			// @ts-expect-error id was omitted from every union variant
			void withoutId.id
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

describe('getAtPath', () => {
	const data = { a: { b: [{ c: 1 }] } }

	test('reads dot paths and segment arrays', () => {
		expect(getAtPath(data, 'a.b.0.c')).toBe(1)
		expect(getAtPath(data, ['a', 'b', 0, 'c'])).toBe(1)
		expect(getAtPath(data, '')).toBe(data)
	})

	test('returns undefined for missing paths', () => {
		expect(getAtPath(data, 'a.x.y')).toBeUndefined()
		expect(getAtPath(data, 'a.b.0.c.d')).toBeUndefined()
		expect(getAtPath(null, 'a')).toBeUndefined()
	})

	test('rejects unsafe path segments', () => {
		expect(() => getAtPath(data, '__proto__.polluted')).toThrow(
			'Unsafe path segment: __proto__'
		)
		expect(() => getAtPath(data, 'a.constructor.prototype')).toThrow(
			'Unsafe path segment: constructor'
		)
		expect(() => getAtPath(null, ['a', 'prototype'])).toThrow(
			'Unsafe path segment: prototype'
		)
	})
})

describe('setAtPath', () => {
	test('creates arrays for canonical array indices and objects otherwise', () => {
		const data: Record<string, unknown> = {}
		setAtPath(data, 'a.items.0.name', 'x')
		setAtPath(data, ['a', 'count'], 2)
		setAtPath(data, 'padded.01.value', 'zip')
		setAtPath(data, 'big.1000000000.value', 'id')
		expect(data).toEqual({
			a: { items: [{ name: 'x' }], count: 2 },
			padded: { '01': { value: 'zip' } },
			big: { '1000000000': { value: 'id' } }
		})
		expect(Array.isArray(getAtPath(data, 'a.items'))).toBe(true)
		expect(Array.isArray(getAtPath(data, 'padded'))).toBe(false)
		expect(Array.isArray(getAtPath(data, 'big'))).toBe(false)
	})

	test('does not mutate inherited object properties on prototypes', () => {
		const proto = { shared: { count: 1 } }
		const child = Object.create(proto) as Record<string, unknown>
		setAtPath(child, 'shared.count', 2)
		expect(proto.shared.count).toBe(1)
		expect(Object.hasOwn(child, 'shared')).toBe(true)
		expect(getAtPath(child, 'shared.count')).toBe(2)
	})

	test('replaces primitives in the way and overwrites values', () => {
		const data: Record<string, unknown> = { a: 'str', b: { c: 1 } }
		setAtPath(data, 'a.b', 1)
		setAtPath(data, 'b.c', 2)
		expect(data).toEqual({ a: { b: 1 }, b: { c: 2 } })
	})

	test('rejects prototype-polluting segments without partial writes', () => {
		const data: Record<string, unknown> = {}
		expect(() => setAtPath(data, 'x.__proto__.polluted', true)).toThrow(
			'Unsafe path segment: __proto__'
		)
		expect(() => setAtPath(data, ['constructor', 'prototype'], 1)).toThrow()
		expect(data).toEqual({})
		expect(({} as Record<string, unknown>).polluted).toBeUndefined()
	})

	test('rejects empty paths', () => {
		expect(() => setAtPath({}, '', 1)).toThrow('Path must not be empty')
	})
})

describe('deepFreeze', () => {
	test('recursively freezes nested plain objects, null-prototype objects, arrays, and symbol keys', () => {
		const sym = Symbol('nested')
		const nullProto = Object.assign(
			Object.create(null) as { inner: { x: number } },
			{
				inner: { x: 1 }
			}
		)
		const target = {
			nested: { count: 1 },
			items: [{ label: 'a' }],
			nullProto,
			[sym]: { secret: 'ok' }
		}

		const frozen = deepFreeze(target)

		expect(frozen).toBe(target)
		expect(Object.isFrozen(frozen)).toBe(true)
		expect(Object.isFrozen(frozen.nested)).toBe(true)
		expect(Object.isFrozen(frozen.items)).toBe(true)
		expect(Object.isFrozen(frozen.items[0])).toBe(true)
		expect(Object.isFrozen(frozen.nullProto)).toBe(true)
		expect(Object.isFrozen(frozen.nullProto.inner)).toBe(true)
		expect(Object.isFrozen(frozen[sym])).toBe(true)

		const _typeCheck = () => {
			// @ts-expect-error nested properties are readonly
			frozen.nested.count = 2
			// @ts-expect-error arrays are readonly
			frozen.items.push({ label: 'b' })
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('handles cyclic graphs without infinite recursion', () => {
		type Node = { name: string; self?: Node; list: Node[] }
		const node: Node = { name: 'root', list: [] }
		node.self = node
		node.list.push(node)

		const frozen = deepFreeze(node)

		expect(Object.isFrozen(frozen)).toBe(true)
		expect(Object.isFrozen(frozen.list)).toBe(true)
		expect(frozen.self).toBe(frozen)
	})

	test('skips non-plain prototypes, functions, typed arrays, and _zod leaves', () => {
		class Counter {
			value = 0
		}
		const counter = new Counter()
		const map = new Map<string, { n: number }>([['a', { n: 1 }]])
		const set = new Set<{ n: number }>([{ n: 2 }])
		const bytes = new Uint8Array([1, 2, 3])
		const date = new Date(0)
		const regex = /abc/
		const fn = Object.assign(() => 1, { meta: { mutable: true } })
		const zodLeaf = { _zod: { def: { type: 'string' } }, cache: { hits: 0 } }

		const container = deepFreeze({
			counter,
			map,
			set,
			bytes,
			date,
			regex,
			fn,
			zodLeaf
		})

		expect(Object.isFrozen(container)).toBe(true)
		expect(Object.isFrozen(counter)).toBe(false)
		expect(Object.isFrozen(map)).toBe(false)
		expect(Object.isFrozen(set)).toBe(false)
		expect(Object.isFrozen(bytes)).toBe(false)
		expect(Object.isFrozen(date)).toBe(false)
		expect(Object.isFrozen(regex)).toBe(false)
		expect(Object.isFrozen(fn)).toBe(false)
		expect(Object.isFrozen(fn.meta)).toBe(false)
		expect(Object.isFrozen(zodLeaf)).toBe(false)
		expect(Object.isFrozen(zodLeaf.cache)).toBe(false)

		// Non-plain prototypes and _zod leaves remain usable at runtime.
		counter.value = 1
		map.set('b', { n: 3 })
		set.add({ n: 4 })
		bytes[0] = 9
		zodLeaf.cache.hits = 1
		expect(counter.value).toBe(1)
		expect(map.size).toBe(2)
		expect(set.size).toBe(2)
		expect(bytes[0]).toBe(9)
		expect(zodLeaf.cache.hits).toBe(1)

		// Primitives pass through untouched.
		expect(deepFreeze(42)).toBe(42)
		expect(deepFreeze(null)).toBeNull()
	})

	test('still freezes unfrozen children inside an already-frozen parent', () => {
		const child = { value: 1 }
		const parent = Object.freeze({ child })
		deepFreeze(parent)
		expect(Object.isFrozen(child)).toBe(true)
	})
})

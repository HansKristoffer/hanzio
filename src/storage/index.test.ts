import { describe, expect, expectTypeOf, test } from 'bun:test'
import { z } from 'zod'
import {
	type AsyncStorageItem,
	type AsyncStorageLike,
	createAsyncStorageItem,
	createMemoryStorage,
	createStorageItem,
	rawStringCodec,
	type StorageItem,
	type SyncStorageLike
} from '.'

const Prefs = z.object({ open: z.boolean(), width: z.number() })
const fallback = { open: false, width: 320 }

const throwingStorage = (): SyncStorageLike => ({
	getItem: () => {
		throw new Error('SecurityError')
	},
	setItem: () => {
		throw new Error('QuotaExceededError')
	},
	removeItem: () => {
		throw new Error('SecurityError')
	}
})

describe('createStorageItem', () => {
	test('round-trips JSON and removes', () => {
		const storage = createMemoryStorage()
		const item = createStorageItem({ key: 'prefs', fallback, storage })
		expect(item.get()).toEqual(fallback)
		item.set({ open: true, width: 400 })
		expect(storage.getItem('prefs')).toBe('{"open":true,"width":400}')
		expect(item.get()).toEqual({ open: true, width: 400 })
		item.remove()
		expect(storage.getItem('prefs')).toBeNull()
		expect(item.get()).toEqual(fallback)
	})

	test('corrupt JSON and parse rejection fall back', () => {
		const storage = createMemoryStorage()
		const item = createStorageItem({
			key: 'prefs',
			fallback,
			storage,
			parse: Prefs.parse
		})
		storage.setItem('prefs', '{not json')
		expect(item.get()).toEqual(fallback)
		storage.setItem('prefs', '{"open":"yes"}')
		expect(item.get()).toEqual(fallback)
		storage.setItem('prefs', '{"open":true,"width":1}')
		expect(item.get()).toEqual({ open: true, width: 1 })
	})

	test('custom serialize/deserialize', () => {
		const storage = createMemoryStorage()
		const item = createStorageItem({
			key: 'send-on-enter',
			fallback: false,
			storage,
			serialize: String,
			deserialize: (raw) => raw === 'true'
		})
		item.set(true)
		expect(storage.getItem('send-on-enter')).toBe('true')
		expect(item.get()).toBe(true)
	})

	test('throwing storage falls back to an in-memory mirror', () => {
		const item = createStorageItem({
			key: 'visitor',
			fallback: '',
			storage: throwingStorage()
		})
		expect(item.get()).toBe('')
		item.set('abc')
		expect(item.get()).toBe('abc')
		item.remove()
		expect(item.get()).toBe('')
	})

	test('a failed write wins over the stale stored value', () => {
		const storage = createMemoryStorage()
		storage.setItem('n', '1')
		let full = true
		const item = createStorageItem({
			key: 'n',
			fallback: 0,
			storage: {
				...storage,
				setItem: (key, value) => {
					if (full) throw new Error('QuotaExceededError')
					storage.setItem(key, value)
				}
			}
		})
		item.set(2)
		expect(item.get()).toBe(2)
		full = false
		item.set(3)
		expect(storage.getItem('n')).toBe('3')
		expect(item.get()).toBe(3)
	})

	test('defaults to shared memory storage when localStorage is absent', () => {
		expect((globalThis as { localStorage?: unknown }).localStorage).toBe(
			undefined
		)
		createStorageItem({ key: 'shared', fallback: 0 }).set(5)
		expect(createStorageItem({ key: 'shared', fallback: 0 }).get()).toBe(5)
	})

	test('uses localStorage and survives a throwing getter', () => {
		const storage = createMemoryStorage()
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			get: () => storage
		})
		try {
			createStorageItem({ key: 'k', fallback: 0 }).set(1)
			expect(storage.getItem('k')).toBe('1')

			Object.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				get: () => {
					throw new Error('SecurityError')
				}
			})
			const item = createStorageItem({ key: 'k', fallback: 0 })
			expect(item.get()).toBe(0)
		} finally {
			delete (globalThis as { localStorage?: unknown }).localStorage
		}
	})

	test('subscribe fires on storage events for its key and area', () => {
		const storage = createMemoryStorage()
		const item = createStorageItem({ key: 'k', fallback: 0, storage })
		const seen: number[] = []
		const unsubscribe = item.subscribe((value) => seen.push(value))
		const fire = (key: string | null, storageArea: unknown) =>
			(globalThis as unknown as EventTarget).dispatchEvent(
				Object.assign(new Event('storage'), { key, storageArea })
			)

		storage.setItem('k', '7')
		fire('k', storage)
		fire('other', storage)
		fire('k', createMemoryStorage())
		fire(null, storage)
		unsubscribe()
		fire('k', storage)
		expect(seen).toEqual([7, 7])
	})

	test('ignores non-functional localStorage stubs (e.g. Node 25+)', () => {
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: {}
		})
		try {
			const item = createStorageItem({ key: 'stub-test', fallback: 'init' })
			expect(item.get()).toBe('init')
			item.set('saved')
			expect(item.get()).toBe('saved')
		} finally {
			delete (globalThis as { localStorage?: unknown }).localStorage
		}
	})

	test('resolves localStorage lazily on access rather than creation', () => {
		let getterCalls = 0
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			get: () => {
				getterCalls++
				return undefined
			}
		})
		try {
			const item = createStorageItem({ key: 'lazy-k', fallback: 0 })
			expect(getterCalls).toBe(0)

			const storage = createMemoryStorage()
			Object.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				get: () => storage
			})
			item.set(42)
			expect(storage.getItem('lazy-k')).toBe('42')
			expect(item.get()).toBe(42)

			const seen: number[] = []
			const stop = item.subscribe((v) => seen.push(v))
			storage.setItem('lazy-k', '99')
			;(globalThis as unknown as EventTarget).dispatchEvent(
				Object.assign(new Event('storage'), {
					key: 'lazy-k',
					storageArea: storage
				})
			)
			stop()
			expect(seen).toEqual([99])
		} finally {
			delete (globalThis as { localStorage?: unknown }).localStorage
		}
	})

	test('set(undefined) removes the key instead of writing "undefined"', () => {
		const storage = createMemoryStorage()
		const item = createStorageItem<string | undefined>({
			key: 'draft',
			fallback: undefined,
			storage
		})
		item.set('hello')
		expect(storage.getItem('draft')).toBe('"hello"')
		item.set(undefined)
		expect(storage.getItem('draft')).toBeNull()
		expect(item.get()).toBeUndefined()
	})
})

describe('createStorageItem storage option', () => {
	test('works with only getItem and setItem; remove stores the fallback', () => {
		const map = new Map<string, string>()
		const storage = {
			getItem: (key: string) => map.get(key) ?? null,
			setItem: (key: string, value: string) => {
				map.set(key, value)
			}
		}
		const item = createStorageItem({ key: 'ids', fallback: [0], storage })
		item.set([1, 2])
		expect(map.get('ids')).toBe('[1,2]')
		item.remove()
		expect(map.get('ids')).toBe('[0]')
		expect(item.get()).toEqual([0])

		// A value that serializes to nothing also stores the fallback.
		const draft = createStorageItem<string | undefined>({
			key: 'draft',
			fallback: undefined,
			storage
		})
		draft.set('x')
		draft.set(undefined)
		expect(draft.get()).toBeUndefined()
		expect(map.get('draft')).toBe('"x"')
	})

	test('storage: null keeps the value in memory for this item only', () => {
		const a = createStorageItem({ key: 'k', fallback: 0, storage: null })
		const b = createStorageItem({ key: 'k', fallback: 0, storage: null })
		a.set(5)
		expect(a.get()).toBe(5)
		expect(b.get()).toBe(0)
		a.remove()
		expect(a.get()).toBe(0)
		expect(a.subscribe(() => {})).toBeInstanceOf(Function)
	})

	test('a storage function is read on each access; throwing means no storage', () => {
		const storage = createMemoryStorage()
		let available = false
		let reads = 0
		const item = createStorageItem({
			key: 'k',
			fallback: 'none',
			storage: () => {
				reads += 1
				if (!available) throw new Error('SecurityError')
				return storage
			}
		})
		expect(reads).toBe(0)
		expect(item.get()).toBe('none')
		item.set('memory')
		expect(item.get()).toBe('memory')
		expect(storage.getItem('k')).toBeNull()

		available = true
		item.set('stored')
		expect(storage.getItem('k')).toBe('"stored"')
		expect(item.get()).toBe('stored')
		expect(reads).toBeGreaterThan(0)

		const missing = createStorageItem({
			key: 'k',
			fallback: 'none',
			// e.g. `() => sessionStorage` outside a browser: a ReferenceError.
			storage: () => null
		})
		missing.set('memory')
		expect(missing.get()).toBe('memory')
	})

	test('rawStringCodec stores strings as they are', () => {
		const storage = createMemoryStorage()
		storage.setItem('theme', 'dark')
		const theme = createStorageItem({
			key: 'theme',
			fallback: 'light',
			storage,
			...rawStringCodec,
			parse: (raw: unknown) => (raw === 'dark' ? 'dark' : 'light')
		})
		expectTypeOf(theme).toEqualTypeOf<StorageItem<'light' | 'dark'>>()
		expect(theme.get()).toBe('dark')
		theme.set('light')
		expect(storage.getItem('theme')).toBe('light')

		storage.setItem('locale', 'not json {')
		const locale = createStorageItem({
			key: 'locale',
			fallback: 'en',
			storage,
			...rawStringCodec
		})
		expect(locale.get()).toBe('not json {')

		const _typeCheck = () => {
			// @ts-expect-error rawStringCodec only serializes strings
			createStorageItem({ key: 'n', fallback: 1, ...rawStringCodec })
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

describe('createAsyncStorageItem', () => {
	const asyncMemory = (): AsyncStorageLike => {
		const storage = createMemoryStorage()
		return {
			getItem: async (key) => storage.getItem(key),
			setItem: async (key, value) => storage.setItem(key, value),
			removeItem: async (key) => storage.removeItem(key)
		}
	}

	test('round-trips, validates and falls back', async () => {
		const storage = asyncMemory()
		const item = createAsyncStorageItem({
			key: 'read-ids',
			fallback: [],
			storage,
			parse: z.array(z.string()).parse
		})
		expect(await item.get()).toEqual([])
		await item.set(['a', 'b'])
		expect(await item.get()).toEqual(['a', 'b'])
		await storage.setItem('read-ids', '[1]')
		expect(await item.get()).toEqual([])
		await item.remove()
		expect(await storage.getItem('read-ids')).toBeNull()
	})

	test('never rejects and mirrors failed writes', async () => {
		const failing: AsyncStorageLike = {
			getItem: () => Promise.reject(new Error('down')),
			setItem: () => Promise.reject(new Error('down')),
			removeItem: () => Promise.reject(new Error('down'))
		}
		const item = createAsyncStorageItem({
			key: 'k',
			fallback: 'none',
			storage: failing
		})
		expect(await item.get()).toBe('none')
		await item.set('x')
		expect(await item.get()).toBe('x')
		await item.remove()
		expect(await item.get()).toBe('none')
	})

	test('set(undefined) removes the key instead of writing "undefined"', async () => {
		const storage = asyncMemory()
		const item = createAsyncStorageItem<string | undefined>({
			key: 'draft',
			fallback: undefined,
			storage
		})
		await item.set('hello')
		expect(await storage.getItem('draft')).toBe('"hello"')
		await item.set(undefined)
		expect(await storage.getItem('draft')).toBeNull()
		expect(await item.get()).toBeUndefined()
	})

	test('out-of-order concurrent writes never corrupt mirror', async () => {
		const backing = createMemoryStorage()
		const pending: Array<() => void> = []
		let mode: 'defer-fail' | 'defer-ok' | 'ok' | 'fail' = 'defer-fail'

		const storage: AsyncStorageLike = {
			getItem: async (key) => backing.getItem(key),
			setItem: (key, value) => {
				if (mode === 'defer-fail') {
					return new Promise((_, reject) => {
						pending.push(() => reject(new Error('slow fail')))
					})
				}
				if (mode === 'defer-ok') {
					return new Promise((resolve) => {
						pending.push(() => {
							backing.setItem(key, value)
							resolve()
						})
					})
				}
				if (mode === 'fail') return Promise.reject(new Error('fast fail'))
				backing.setItem(key, value)
				return Promise.resolve()
			},
			removeItem: async (key) => backing.removeItem(key)
		}

		const item = createAsyncStorageItem({
			key: 'race',
			fallback: 'init',
			storage
		})

		// 1. Slow failing set('a') settles after fast succeeding set('b')
		mode = 'defer-fail'
		const slowFail = item.set('a')
		mode = 'ok'
		await item.set('b')
		pending.shift()?.()
		await slowFail
		expect(await item.get()).toBe('b')

		// 2. Slow succeeding set('c') settles after fast failing set('d')
		mode = 'defer-ok'
		const slowOk = item.set('c')
		mode = 'fail'
		await item.set('d')
		pending.shift()?.()
		await slowOk
		expect(await item.get()).toBe('d')

		// 3. Slow failing set('e') settles after fast remove()
		mode = 'defer-fail'
		const slowFail2 = item.set('e')
		await item.remove()
		pending.shift()?.()
		await slowFail2
		expect(await item.get()).toBe('init')
	})
})

describe('types', () => {
	test('infers T from parse without widening literal/empty/null fallbacks', () => {
		const storage = createMemoryStorage()
		const asyncStorage: AsyncStorageLike = {
			getItem: async (k) => storage.getItem(k),
			setItem: async (k, v) => storage.setItem(k, v),
			removeItem: async (k) => storage.removeItem(k)
		}

		const theme = createStorageItem({
			key: 'theme',
			fallback: 'light',
			parse: z.enum(['light', 'dark']).parse,
			storage
		})
		expectTypeOf(theme).toEqualTypeOf<StorageItem<'light' | 'dark'>>()

		const ids = createStorageItem({
			key: 'ids',
			fallback: [],
			parse: z.array(z.string()).parse,
			storage
		})
		expectTypeOf(ids).toEqualTypeOf<StorageItem<string[]>>()

		const token = createStorageItem({
			key: 'token',
			fallback: null,
			parse: z.string().nullable().parse,
			storage
		})
		expectTypeOf(token).toEqualTypeOf<StorageItem<string | null>>()

		const asyncTheme = createAsyncStorageItem({
			key: 'async-theme',
			fallback: 'dark',
			parse: z.enum(['light', 'dark']).parse,
			storage: asyncStorage
		})
		expectTypeOf(asyncTheme).toEqualTypeOf<AsyncStorageItem<'light' | 'dark'>>()

		// Explicit undefined optional properties compile under exactOptionalPropertyTypes
		const explicit = createStorageItem({
			key: 'explicit',
			fallback: 1,
			parse: undefined,
			serialize: undefined,
			deserialize: undefined,
			storage: undefined
		})
		expectTypeOf(explicit).toEqualTypeOf<StorageItem<number>>()

		const parse = z.enum(['light', 'dark']).parse
		const badSync = { key: 't', fallback: 'blue', parse } as const
		const badAsync = {
			key: 't',
			fallback: 'blue',
			parse,
			storage: asyncStorage
		} as const
		const _typeCheck = () => {
			// @ts-expect-error fallback must satisfy parsed union type
			createStorageItem(badSync)
			// @ts-expect-error fallback must satisfy parsed union type
			createAsyncStorageItem(badAsync)
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

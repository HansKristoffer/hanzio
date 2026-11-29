import { stableStringify } from '../string'

export interface ArrayDifference<TCurrent, TNext> {
	new: TNext[]
	/** Items present in both arrays (`update` + `unchanged`). */
	upsert: TNext[]
	delete: TCurrent[]
}

export interface ArrayDifferenceWithChanges<TCurrent, TNext>
	extends ArrayDifference<TCurrent, TNext> {
	/** Matched items where `isEqual` returned false. */
	update: TNext[]
	/** Matched items where `isEqual` returned true. */
	unchanged: TNext[]
}

// Keys of `T` whose (non-nullish) values can index a record: rejects object
// and boolean properties, keeps optional string/number/symbol ones.
type RecordableKey<T> = {
	[K in keyof T]-?: Exclude<T[K], null | undefined> extends PropertyKey
		? K
		: never
}[keyof T]
type RecordKeyOf<T, TKey extends keyof T> = Extract<T[TKey], PropertyKey>
type ItemsMatchingKeyValue<T, TKey extends keyof T, TValue> = T extends unknown
	? [Extract<T[TKey], TValue> | Extract<TValue, T[TKey]>] extends [never]
		? never
		: T
	: never

function setOwnProperty(
	target: object,
	key: PropertyKey,
	value: unknown
): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true
		})
	} else {
		;(target as Record<PropertyKey, unknown>)[key] = value
	}
}

export function chunkArray<T>(array: readonly T[], chunkSize: number): T[][] {
	if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
		throw new Error(`Chunk size must be a positive integer, got ${chunkSize}`)
	}

	const chunks: T[][] = []
	for (let index = 0; index < array.length; index += chunkSize) {
		chunks.push(array.slice(index, index + chunkSize))
	}

	return chunks
}

type DifferenceKey<TCurrent, TNext> =
	| (keyof TCurrent & keyof TNext)
	| ((item: TCurrent | TNext) => unknown)

/**
 * Splits `next` into items that are new or also in `current` (`upsert`), and
 * lists the `current` items missing from `next` (`delete`). Items match by a
 * shared key name or a key function; key values are compared as strings.
 * Pass `isEqual` to also split `upsert` into `update` and `unchanged`.
 */
export function findArrayDifferenceByKey<TCurrent, TNext>(
	current: readonly TCurrent[],
	next: readonly TNext[],
	key: DifferenceKey<TCurrent, TNext>,
	options: { isEqual: (current: TCurrent, next: TNext) => boolean }
): ArrayDifferenceWithChanges<TCurrent, TNext>
export function findArrayDifferenceByKey<TCurrent, TNext>(
	current: readonly TCurrent[],
	next: readonly TNext[],
	key: DifferenceKey<TCurrent, TNext>,
	options?: {
		isEqual?: ((current: TCurrent, next: TNext) => boolean) | undefined
	}
): ArrayDifference<TCurrent, TNext>
export function findArrayDifferenceByKey<TCurrent, TNext>(
	current: readonly TCurrent[],
	next: readonly TNext[],
	key: DifferenceKey<TCurrent, TNext>,
	options: {
		isEqual?: ((current: TCurrent, next: TNext) => boolean) | undefined
	} = {}
):
	| ArrayDifference<TCurrent, TNext>
	| ArrayDifferenceWithChanges<TCurrent, TNext> {
	const { isEqual } = options
	const getKey =
		typeof key === 'function'
			? (item: TCurrent | TNext) => String(key(item))
			: (item: TCurrent | TNext) => String(item[key])
	const currentByKey = new Map<string, TCurrent>()
	const currentKeys: string[] = new Array(current.length)
	for (let index = 0; index < current.length; index++) {
		const item = current[index]!
		const itemKey = getKey(item)
		currentByKey.set(itemKey, item)
		currentKeys[index] = itemKey
	}

	const matchedKeys = new Set<string>()
	const newItems: TNext[] = []
	const upsertItems: TNext[] = []
	const updateItems: TNext[] = []
	const unchangedItems: TNext[] = []

	for (const item of next) {
		const itemKey = getKey(item)
		if (!currentByKey.has(itemKey)) {
			newItems.push(item)
			continue
		}

		matchedKeys.add(itemKey)
		upsertItems.push(item)
		if (isEqual) {
			const target = isEqual(currentByKey.get(itemKey) as TCurrent, item)
				? unchangedItems
				: updateItems
			target.push(item)
		}
	}

	const deleteItems: TCurrent[] = []
	for (let index = 0; index < current.length; index++) {
		if (!matchedKeys.has(currentKeys[index]!)) {
			deleteItems.push(current[index]!)
		}
	}

	const difference = {
		new: newItems,
		upsert: upsertItems,
		delete: deleteItems
	}

	return isEqual
		? { ...difference, update: updateItems, unchanged: unchangedItems }
		: difference
}

/**
 * Keeps the first of each value. Primitives compare with `===` (`NaN` equals
 * itself); objects, arrays, Maps and Sets compare by value via
 * `stableStringify`, so key order and class are ignored but entry order of a
 * Map or Set is not.
 */
export function getUniqueValues<T>(array: readonly T[]): T[] {
	let seenPrimitives: Set<unknown> | undefined
	let seenObjects: Set<string> | undefined
	const result: T[] = []

	for (const element of array) {
		if (element === null || typeof element !== 'object') {
			seenPrimitives ??= new Set()
			if (seenPrimitives.has(element)) continue
			seenPrimitives.add(element)
			result.push(element)
		} else {
			seenObjects ??= new Set()
			const key = stableStringify(element)
			if (seenObjects.has(key)) continue
			seenObjects.add(key)
			result.push(element)
		}
	}

	return result
}

export function compact<T>(array: readonly T[]): NonNullable<T>[] {
	return array.filter((item): item is NonNullable<T> => item != null)
}

export function getUniqueValuesByKey<T>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => unknown)
): T[] {
	const seen = new Set<unknown>()
	const result: T[] = []

	for (const item of array) {
		const value = typeof keyOrFn === 'function' ? keyOrFn(item) : item[keyOrFn]
		if (seen.has(value)) continue
		seen.add(value)
		result.push(item)
	}

	return result
}

// Reads the grouping key from a property name or a key callback.
function keyOf<T, TKey>(item: T, keyOrFn: keyof T | ((item: T) => TKey)): TKey {
	return typeof keyOrFn === 'function' ? keyOrFn(item) : (item[keyOrFn] as TKey)
}

export function groupBy<T, TGroupKey extends PropertyKey>(
	array: readonly T[],
	keyFn: (item: T) => TGroupKey
): Partial<Record<TGroupKey, T[]>>
export function groupBy<T, TKey extends RecordableKey<T>>(
	array: readonly T[],
	key: TKey
): Partial<Record<RecordKeyOf<T, TKey>, T[]>>
export function groupBy<T, TGroupKey extends PropertyKey>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => TGroupKey)
): Partial<Record<TGroupKey, T[]>> {
	const result: Partial<Record<TGroupKey, T[]>> = {}

	for (const item of array) {
		const groupKey = keyOf(item, keyOrFn)
		let group: T[]
		if (Object.hasOwn(result, groupKey)) {
			group = result[groupKey]!
		} else {
			group = []
			setOwnProperty(result, groupKey, group)
		}
		group.push(item)
	}

	return result
}

export function countBy<T, TGroupKey extends PropertyKey>(
	array: readonly T[],
	keyFn: (item: T) => TGroupKey
): Partial<Record<TGroupKey, number>>
export function countBy<T, TKey extends RecordableKey<T>>(
	array: readonly T[],
	key: TKey
): Partial<Record<RecordKeyOf<T, TKey>, number>>
export function countBy<T, TGroupKey extends PropertyKey>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => TGroupKey)
): Partial<Record<TGroupKey, number>> {
	const result: Partial<Record<TGroupKey, number>> = {}

	for (const item of array) {
		const groupKey = keyOf(item, keyOrFn)
		const count = Object.hasOwn(result, groupKey) ? result[groupKey]! : 0
		setOwnProperty(result, groupKey, count + 1)
	}

	return result
}

/**
 * `groupBy` into a `Map`: groups keep first-seen order (integer-like keys
 * aren't moved first), keys may be any value including `null`/`undefined`,
 * and a name like `'constructor'` never reads an inherited property.
 */
export function groupByMap<T, TGroupKey>(
	array: readonly T[],
	keyFn: (item: T) => TGroupKey
): Map<TGroupKey, T[]>
export function groupByMap<T, TKey extends keyof T>(
	array: readonly T[],
	key: TKey
): Map<T[TKey], T[]>
export function groupByMap<T, TGroupKey>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => TGroupKey)
): Map<TGroupKey, T[]> {
	const result = new Map<TGroupKey, T[]>()

	for (const item of array) {
		const groupKey = keyOf(item, keyOrFn)
		const group = result.get(groupKey)
		if (group) group.push(item)
		else result.set(groupKey, [item])
	}

	return result
}

/** `countBy` into a `Map`, with the same key rules as `groupByMap`. */
export function countByMap<T, TGroupKey>(
	array: readonly T[],
	keyFn: (item: T) => TGroupKey
): Map<TGroupKey, number>
export function countByMap<T, TKey extends keyof T>(
	array: readonly T[],
	key: TKey
): Map<T[TKey], number>
export function countByMap<T, TGroupKey>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => TGroupKey)
): Map<TGroupKey, number> {
	const result = new Map<TGroupKey, number>()

	for (const item of array) {
		const groupKey = keyOf(item, keyOrFn)
		result.set(groupKey, (result.get(groupKey) ?? 0) + 1)
	}

	return result
}

/** Indexes items by a key; later items win. Missing keys read as `undefined`. */
export function keyBy<T, TRecordKey extends PropertyKey>(
	array: readonly T[],
	keyFn: (item: T) => TRecordKey
): Partial<Record<TRecordKey, T>>
export function keyBy<T, TKey extends RecordableKey<T>>(
	array: readonly T[],
	key: TKey
): Partial<Record<RecordKeyOf<T, TKey>, T>>
export function keyBy<T, TRecordKey extends PropertyKey>(
	array: readonly T[],
	keyOrFn: keyof T | ((item: T) => TRecordKey)
): Partial<Record<TRecordKey, T>> {
	const result: Partial<Record<TRecordKey, T>> = {}

	for (const item of array) {
		setOwnProperty(result, keyOf(item, keyOrFn), item)
	}

	return result
}

export function partition<T, S extends T>(
	array: readonly T[],
	predicate: (item: T, index: number) => item is S
): [matched: S[], unmatched: Exclude<T, S>[]]
export function partition<T>(
	array: readonly T[],
	predicate: (item: T, index: number) => boolean
): [matched: T[], unmatched: T[]]
export function partition<T>(
	array: readonly T[],
	predicate: (item: T, index: number) => boolean
): [matched: T[], unmatched: T[]] {
	const matched: T[] = []
	const unmatched: T[] = []

	for (let index = 0; index < array.length; index++) {
		const item = array[index]!
		if (predicate(item, index)) {
			matched.push(item)
		} else {
			unmatched.push(item)
		}
	}

	return [matched, unmatched]
}

export function pickItemsInArray<
	T,
	TKey extends keyof T,
	const TValue extends readonly T[TKey][]
>(
	array: readonly T[],
	key: TKey,
	values: TValue
): ItemsMatchingKeyValue<T, TKey, TValue[number]>[] {
	if (values.length === 0) return []
	if (values.length > 4) {
		const allowed = new Set<unknown>(values)
		return array.filter(
			(item): item is ItemsMatchingKeyValue<T, TKey, TValue[number]> =>
				allowed.has(item[key])
		)
	}
	return array.filter(
		(item): item is ItemsMatchingKeyValue<T, TKey, TValue[number]> =>
			values.includes(item[key])
	)
}

/** Wraps a single value in an array; `null`/`undefined` become `[]`. Arrays are copied. */
export function toArray<T>(value: T | readonly T[] | null | undefined): T[] {
	if (value == null) return []
	if (Array.isArray(value)) return [...(value as readonly T[])]
	return [value as T]
}

type NumericKey<T> = {
	[K in keyof T]: T[K] extends number | null | undefined ? K : never
}[keyof T]

/** Sums a numeric property or callback result; nullish values count as 0. */
export function sumBy<T>(
	array: readonly T[],
	fn: (item: T) => number | null | undefined
): number
export function sumBy<T>(array: readonly T[], key: NumericKey<T>): number
export function sumBy<T>(
	array: readonly T[],
	keyOrFn: NumericKey<T> | ((item: T) => number | null | undefined)
): number {
	let sum = 0
	for (const item of array) {
		const value =
			typeof keyOrFn === 'function'
				? keyOrFn(item)
				: (item[keyOrFn] as number | null | undefined)
		sum += value ?? 0
	}
	return sum
}

type SortSelector<T> = keyof T | ((item: T) => unknown)
export type SortCriterion<T> =
	| SortSelector<T>
	| { by: SortSelector<T>; order: 'asc' | 'desc' }

function isNullishSortValue(value: unknown): boolean {
	return (
		value == null ||
		(typeof value === 'number' && Number.isNaN(value)) ||
		(value instanceof Date && Number.isNaN(value.getTime()))
	)
}

function compareSortValues(a: unknown, b: unknown, direction: 1 | -1): number {
	const aNull = isNullishSortValue(a)
	const bNull = isNullishSortValue(b)
	if (aNull || bNull) return aNull ? (bNull ? 0 : 1) : -1
	return (a as number) < (b as number)
		? -direction
		: (a as number) > (b as number)
			? direction
			: 0
}

/**
 * Returns a sorted copy. Each criterion is a key, a callback, or
 * `{ by, order }`; later criteria break ties. The sort is stable, and
 * `null`/`undefined`/`NaN`/invalid `Date` values always go last. Without
 * criteria the items themselves are compared.
 */
export function sortBy<T>(
	array: readonly T[],
	...criteria: SortCriterion<T>[]
): T[] {
	if (array.length <= 1) return [...array]

	const rawCriteria: SortCriterion<T>[] = criteria.length
		? criteria
		: [(item: T) => item]
	const normalized = rawCriteria.map((criterion) => {
		const { by, order } =
			typeof criterion === 'object'
				? criterion
				: { by: criterion, order: 'asc' as const }
		const select: (item: T) => unknown =
			typeof by === 'function' ? by : (item: T) => item[by as keyof T]
		return {
			select,
			direction: (order === 'desc' ? -1 : 1) as 1 | -1
		}
	})

	const primary = normalized[0]!
	if (normalized.length === 1) {
		const decorated = array.map((item) => ({
			item,
			key: primary.select(item)
		}))
		decorated.sort((left, right) =>
			compareSortValues(left.key, right.key, primary.direction)
		)
		return decorated.map((entry) => entry.item)
	}

	const uncomputed = {}
	const extraCount = normalized.length - 1
	const decorated = array.map((item) => ({
		item,
		key: primary.select(item),
		extra: undefined as unknown[] | undefined
	}))

	const getExtraKey = (
		entry: (typeof decorated)[number],
		criterionIndex: number
	): unknown => {
		const slot = criterionIndex - 1
		let extra = entry.extra
		if (!extra) {
			extra = new Array<unknown>(extraCount).fill(uncomputed)
			entry.extra = extra
		}
		let value = extra[slot]
		if (value === uncomputed) {
			value = normalized[criterionIndex]!.select(entry.item)
			extra[slot] = value
		}
		return value
	}

	decorated.sort((left, right) => {
		const primaryResult = compareSortValues(
			left.key,
			right.key,
			primary.direction
		)
		if (primaryResult !== 0) return primaryResult
		for (let index = 1; index < normalized.length; index++) {
			const result = compareSortValues(
				getExtraKey(left, index),
				getExtraKey(right, index),
				normalized[index]!.direction
			)
			if (result !== 0) return result
		}
		return 0
	})

	return decorated.map((entry) => entry.item)
}

/**
 * Numbers from `start` up to (not including) `end`. With one argument it
 * counts from 0. `step` defaults to 1, or -1 when `end < start`.
 */
export function range(start: number, end?: number, step?: number): number[] {
	const from = end === undefined ? 0 : start
	const to = end ?? start
	if (!Number.isFinite(from)) {
		throw new Error(`Range start must be a finite number, got ${from}`)
	}
	if (!Number.isFinite(to)) {
		throw new Error(`Range end must be a finite number, got ${to}`)
	}
	const increment = step ?? (to < from ? -1 : 1)
	if (!Number.isFinite(increment) || increment === 0) {
		throw new Error(`Step must be a non-zero finite number, got ${increment}`)
	}

	const steps = (to - from) / increment
	if (steps === Number.POSITIVE_INFINITY) {
		throw new RangeError('Range length must be finite')
	}
	let length = Math.max(Math.ceil(steps), 0)
	// Guard float overshoot so exclusive `end` is never included (e.g. range(0.1, 0.4, 0.1)).
	while (
		length > 0 &&
		(increment > 0
			? from + (length - 1) * increment >= to
			: from + (length - 1) * increment <= to)
	) {
		length--
	}
	return Array.from({ length }, (_, index) => from + index * increment)
}

import { isSensitivePath } from './redaction'

export type InferZodSchemaOptions = {
	/** Indentation unit for nested objects (default: `'\t'`). */
	indent?: string
	/** Emit `.nullish()` instead of `.nullable().optional()` (default: `true`). */
	preferNullish?: boolean
	/**
	 * Append short `// …` hints to fields: repeated string values, ISO dates,
	 * numeric strings, uuids, emails, urls and null-only fields. Values of
	 * sensitive keys (`token`, `password`, …) are never printed (default: `false`).
	 */
	comments?: boolean
}

type PrimitiveKind = 'string' | 'number' | 'boolean' | 'bigint'

type StringFormat =
	| 'datetime'
	| 'date'
	| 'uuid'
	| 'email'
	| 'url'
	| 'numeric'
	| 'plain'

type StringStats = {
	count: number
	distinct: Set<string>
	overflow: boolean
	format: StringFormat | 'mixed'
	example: string
}

type InferredNode = {
	primitives: Set<PrimitiveKind>
	hasNull: boolean
	hasUndefined: boolean
	hasBlob: boolean
	hasArrayBuffer: boolean
	hasUnknown: boolean
	strings?: StringStats
	object?: {
		count: number
		fields: Map<string, { present: number; node: InferredNode }>
	}
	array?: {
		element: InferredNode
		sawItems: boolean
	}
}

// Enough distinct values to spot an enum, few enough to print in one comment.
const MAX_DISTINCT_STRINGS = 6
const MAX_ENUM_VALUE_LENGTH = 40

function emptyNode(): InferredNode {
	return {
		primitives: new Set(),
		hasNull: false,
		hasUndefined: false,
		hasBlob: false,
		hasArrayBuffer: false,
		hasUnknown: false
	}
}

export function isPlainObject(
	value: unknown
): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false
	}
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

const DATETIME_RE =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const URL_RE = /^https?:\/\/\S+$/
const NUMERIC_RE = /^-?\d+(\.\d+)?$/

function detectFormat(value: string): StringFormat {
	if (DATETIME_RE.test(value)) return 'datetime'
	if (DATE_RE.test(value)) return 'date'
	if (UUID_RE.test(value)) return 'uuid'
	if (EMAIL_RE.test(value)) return 'email'
	if (URL_RE.test(value)) return 'url'
	if (NUMERIC_RE.test(value)) return 'numeric'
	return 'plain'
}

function addDistinct(stats: StringStats, value: string): void {
	if (stats.overflow || stats.distinct.has(value)) return
	if (stats.distinct.size < MAX_DISTINCT_STRINGS) stats.distinct.add(value)
	else stats.overflow = true
}

function observeString(node: InferredNode, value: string): void {
	const format = detectFormat(value)
	if (!node.strings) {
		node.strings = {
			count: 0,
			distinct: new Set(),
			overflow: false,
			format,
			example: value
		}
	} else if (node.strings.format !== format) {
		node.strings.format = 'mixed'
	}
	node.strings.count++
	addDistinct(node.strings, value)
}

function observeValue(
	node: InferredNode,
	value: unknown,
	seen: WeakSet<object>
): void {
	if (value === null) {
		node.hasNull = true
		return
	}
	if (value === undefined) {
		node.hasUndefined = true
		return
	}
	if (typeof value === 'string') {
		node.primitives.add('string')
		observeString(node, value)
		return
	}
	if (
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint'
	) {
		node.primitives.add(typeof value as PrimitiveKind)
		return
	}
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		node.hasBlob = true
		return
	}
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		node.hasArrayBuffer = true
		return
	}
	if (Array.isArray(value)) {
		if (seen.has(value)) {
			node.hasUnknown = true
			return
		}
		node.array ??= { element: emptyNode(), sawItems: false }
		seen.add(value)
		for (const item of value) {
			node.array.sawItems = true
			observeValue(node.array.element, item, seen)
		}
		seen.delete(value)
		return
	}
	if (isPlainObject(value)) {
		if (seen.has(value)) {
			node.hasUnknown = true
			return
		}
		node.object ??= { count: 0, fields: new Map() }
		node.object.count++
		seen.add(value)
		for (const [key, fieldValue] of Object.entries(value)) {
			let entry = node.object.fields.get(key)
			if (!entry) {
				entry = { present: 0, node: emptyNode() }
				node.object.fields.set(key, entry)
			}
			if (fieldValue !== undefined) {
				entry.present++
				observeValue(entry.node, fieldValue, seen)
			}
		}
		seen.delete(value)
		return
	}
	node.hasUnknown = true
}

function mergeNode(into: InferredNode, from: InferredNode): void {
	for (const kind of from.primitives) into.primitives.add(kind)
	into.hasNull ||= from.hasNull
	into.hasUndefined ||= from.hasUndefined
	into.hasBlob ||= from.hasBlob
	into.hasArrayBuffer ||= from.hasArrayBuffer
	into.hasUnknown ||= from.hasUnknown
	if (from.strings) {
		if (!into.strings) {
			into.strings = {
				...from.strings,
				distinct: new Set(from.strings.distinct)
			}
		} else {
			if (into.strings.format !== from.strings.format) {
				into.strings.format = 'mixed'
			}
			into.strings.count += from.strings.count
			into.strings.overflow ||= from.strings.overflow
			for (const value of from.strings.distinct)
				addDistinct(into.strings, value)
		}
	}
	if (from.object) {
		into.object ??= { count: 0, fields: new Map() }
		into.object.count += from.object.count
		for (const [key, field] of from.object.fields) {
			let entry = into.object.fields.get(key)
			if (!entry) {
				entry = { present: 0, node: emptyNode() }
				into.object.fields.set(key, entry)
			}
			entry.present += field.present
			mergeNode(entry.node, field.node)
		}
	}
	if (from.array) {
		into.array ??= { element: emptyNode(), sawItems: false }
		into.array.sawItems ||= from.array.sawItems
		mergeNode(into.array.element, from.array.element)
	}
}

// Keys that are data rather than field names: ids, dates and numbers.
const DYNAMIC_KEY_RES = [
	/^\d+$/,
	/^\d{4}-\d{2}(-\d{2})?/,
	UUID_RE,
	/^[0-9a-f]{16,}$/i,
	/^[A-Za-z]{2,12}_(?=[A-Za-z]*\d)[A-Za-z0-9]{6,}$/
]

function isDynamicKey(key: string): boolean {
	return DYNAMIC_KEY_RES.some((re) => re.test(key))
}

// `{ "2026-01-01": {...}, "2026-01-02": {...} }` is a map, not a fixed shape.
function dictionaryValue(object: NonNullable<InferredNode['object']>) {
	if (object.fields.size < 2) return undefined
	for (const key of object.fields.keys()) {
		if (!isDynamicKey(key)) return undefined
	}
	const value = emptyNode()
	for (const field of object.fields.values()) mergeNode(value, field.node)
	return value
}

const PRIMITIVE_ORDER: readonly PrimitiveKind[] = [
	'string',
	'number',
	'boolean',
	'bigint'
]

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code < 0x20 || code === 0x7f) return true
	}
	return false
}

export function formatStringLiteral(value: string): string {
	// Keep single quotes for normal strings; fall back to JSON.stringify for control chars.
	if (hasControlChar(value)) return JSON.stringify(value)
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function formatObjectKey(key: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(key) ? key : formatStringLiteral(key)
}

function wrapMultiline(
	call: string,
	inner: string,
	depth: number,
	indent: string
): string {
	if (!inner.includes('\n')) return `${call}${inner})`
	const pad = indent.repeat(depth)
	const innerPad = indent.repeat(depth + 1)
	return `${call}\n${innerPad}${inner}\n${pad})`
}

const FORMAT_HINTS: Record<
	Exclude<StringFormat, 'plain'>,
	{ label: string; example: boolean }
> = {
	datetime: { label: 'ISO datetime', example: true },
	date: { label: 'ISO date', example: true },
	numeric: { label: 'numeric string', example: true },
	uuid: { label: 'uuid', example: false },
	email: { label: 'email', example: false },
	url: { label: 'url', example: false }
}

function stringHint(stats: StringStats): string | undefined {
	if (stats.format !== 'plain' && stats.format !== 'mixed') {
		const hint = FORMAT_HINTS[stats.format]
		return hint.example
			? `${hint.label}, e.g. ${JSON.stringify(stats.example)}`
			: hint.label
	}
	const values = [...stats.distinct]
	const looksLikeEnum =
		!stats.overflow &&
		stats.count > values.length &&
		values.every((value) => value.length <= MAX_ENUM_VALUE_LENGTH)
	if (!looksLikeEnum) return undefined
	return `values: ${values.map((value) => JSON.stringify(value)).join(', ')}`
}

function fieldComment(node: InferredNode, key: string): string | undefined {
	if (isSensitivePath([key])) return undefined
	const target =
		node.array?.sawItems && node.primitives.size === 0 && !node.object
			? node.array.element
			: node
	if (target.strings && target.primitives.size === 1) {
		const hint = stringHint(target.strings)
		return hint && `// ${hint}`
	}
	const onlyNull =
		node.hasNull &&
		node.primitives.size === 0 &&
		!node.object &&
		!node.array &&
		!node.hasBlob &&
		!node.hasArrayBuffer &&
		!node.hasUnknown
	if (onlyNull) return '// only null observed'
	if (node.array && !node.array.sawItems) return '// only empty arrays observed'
	return undefined
}

function renderObject(
	object: NonNullable<InferredNode['object']>,
	depth: number,
	options: Required<InferZodSchemaOptions>
): string {
	if (object.fields.size === 0) return 'z.object({})'
	const record = dictionaryValue(object)
	if (record) {
		// Rendered at this depth so a multi-line value closes in line with the record.
		return `z.record(z.string(), ${renderNode(record, depth, false, options)})`
	}
	const pad = options.indent.repeat(depth)
	const innerPad = options.indent.repeat(depth + 1)
	const entries = [...object.fields]
	const lines = entries.map(([key, field], index) => {
		const optional = field.present < object.count
		const expr = renderNode(field.node, depth + 1, optional, options)
		const comma = index < entries.length - 1 ? ',' : ''
		const comment =
			options.comments && !expr.includes('\n')
				? fieldComment(field.node, key)
				: undefined
		return `${innerPad}${formatObjectKey(key)}: ${expr}${comma}${comment ? ` ${comment}` : ''}`
	})
	return `z.object({\n${lines.join('\n')}\n${pad}})`
}

function renderNode(
	node: InferredNode,
	depth: number,
	isOptional: boolean,
	options: Required<InferZodSchemaOptions>
): string {
	const { preferNullish } = options
	const variants: string[] = []

	for (const kind of PRIMITIVE_ORDER) {
		if (node.primitives.has(kind)) variants.push(`z.${kind}()`)
	}
	if (node.hasBlob) variants.push('z.instanceof(Blob)')
	if (node.hasArrayBuffer) variants.push('z.instanceof(ArrayBuffer)')

	if (node.array) {
		if (!node.array.sawItems) {
			variants.push('z.array(z.unknown())')
		} else {
			const elem = renderNode(node.array.element, depth + 1, false, options)
			variants.push(wrapMultiline('z.array(', elem, depth, options.indent))
		}
	}

	if (node.object) variants.push(renderObject(node.object, depth, options))

	if (node.hasUnknown) variants.push('z.unknown()')

	const nullable = node.hasNull
	const optional = isOptional || node.hasUndefined

	if (variants.length === 0) {
		if (nullable && optional) {
			return preferNullish
				? 'z.unknown().nullish()'
				: 'z.unknown().nullable().optional()'
		}
		if (nullable) return 'z.unknown().nullable()'
		if (optional) return 'z.undefined()'
		return 'z.unknown()'
	}

	const base =
		variants.length === 1 ? variants[0]! : `z.union([${variants.join(', ')}])`

	if (nullable && optional) {
		return preferNullish ? `${base}.nullish()` : `${base}.nullable().optional()`
	}
	if (nullable) return `${base}.nullable()`
	if (optional) return `${base}.optional()`
	return base
}

/**
 * Generates a Zod schema expression from a single JSON/response payload.
 * Objects inside arrays are merged automatically so missing or null fields
 * become `.optional()`, `.nullable()` or `.nullish()`, and objects keyed by
 * ids or dates become `z.record(...)`.
 *
 * @example
 * inferZodSchema([{ id: 1, note: null }, { id: 2, note: 'hi', extra: true }])
 * // z.array(z.object({ id: z.number(), note: z.string().nullable(), extra: z.boolean().optional() }))
 */
export function inferZodSchema(
	sample: unknown,
	options: InferZodSchemaOptions = {}
): string {
	return inferZodSchemaFromSamples([sample], options)
}

/**
 * Generates a single merged Zod schema expression from multiple independent
 * samples of the same endpoint (e.g. responses for several different IDs).
 */
export function inferZodSchemaFromSamples(
	samples: readonly unknown[],
	options: InferZodSchemaOptions = {}
): string {
	if (samples.length === 0) return 'z.unknown()'
	const resolved: Required<InferZodSchemaOptions> = {
		indent: options.indent ?? '\t',
		preferNullish: options.preferNullish ?? true,
		comments: options.comments ?? false
	}
	const root = emptyNode()
	for (const sample of samples) {
		observeValue(root, sample, new WeakSet())
	}
	return renderNode(root, 0, false, resolved)
}

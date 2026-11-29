import type { z } from 'zod'
import { isRecord } from '../guard'

export type Schema = z.core.$ZodType
export type Def = z.core.$ZodTypes['_zod']['def']

export function walk<T>(
	schema: Schema,
	visiting: Set<Schema>,
	onCycle: T,
	fn: (def: Def) => T
): T {
	if (visiting.has(schema)) return onCycle
	visiting.add(schema)
	try {
		return fn(defOf(schema))
	} finally {
		visiting.delete(schema)
	}
}

export function defOf(schema: Schema): Def {
	return (schema as z.core.$ZodTypes)._zod.def
}

export function lazyInner(schema: Schema): Schema {
	return (schema as z.core.$ZodLazy)._zod.innerType
}

/** Filter TypeScript numeric enum reverse-mapping keys, matching Zod v4's `util.getEnumValues`. */
export function enumValues(entries: z.core.util.EnumLike): (string | number)[] {
	const numeric = new Set<number>()
	for (const value of Object.values(entries)) {
		if (typeof value === 'number') numeric.add(value)
	}
	if (numeric.size === 0) return Object.values(entries)
	return Object.entries(entries)
		.filter(([key]) => !numeric.has(+key))
		.map(([, value]) => value)
}

// Pipes are described by their output, except transforms, whose output can't be inspected
function pipeTarget(def: z.core.$ZodPipeDef): Schema {
	return defOf(def.out).type === 'transform' ? def.in : def.out
}

function literal(value: unknown): string {
	if (typeof value === 'string') return JSON.stringify(value)
	return typeof value === 'bigint' ? `${value}n` : String(value)
}

const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function formatKey(key: string): string {
	return IDENTIFIER_KEY.test(key) ? key : JSON.stringify(key)
}

function isSchemaPart(part: unknown): part is Schema {
	return typeof part === 'object' && part !== null && '_zod' in part
}

function escapeTemplateLiteral(text: string): string {
	return text
		.replace(/\\|`|\$\{/g, '\\$&')
		.replace(/\r/g, '\\r')
		.replace(/\n/g, '\\n')
}

// Parenthesize only top-level union/intersection forms where precedence would bind wrongly (e.g. `(a | b)[]`).
function needsParens(schema: Schema, visiting: Set<Schema>): boolean {
	let current = schema
	let seen: Set<Schema> | undefined
	for (;;) {
		if (visiting.has(current)) return false
		const def = defOf(current)
		switch (def.type) {
			case 'union':
				return def.options.length > 1
			case 'intersection':
			case 'optional':
			case 'nullable':
				return true
			case 'enum':
				return enumValues(def.entries).length > 1
			case 'literal':
				return def.values.length > 1
			case 'default':
			case 'prefault':
			case 'catch':
			case 'readonly':
				current = def.innerType
				break
			case 'nonoptional': {
				const innerDef = defOf(def.innerType)
				current =
					innerDef.type === 'optional' ? innerDef.innerType : def.innerType
				break
			}
			case 'lazy':
				seen ??= new Set()
				if (seen.has(current)) return false
				seen.add(current)
				current = lazyInner(current)
				break
			case 'pipe':
				seen ??= new Set()
				if (seen.has(current)) return false
				seen.add(current)
				current = pipeTarget(def)
				break
			default:
				return false
		}
	}
}

/**
 * Convert a Zod schema to a human-readable TypeScript-like interface string
 */
export function zodToTypeString(schema: Schema, indent = 0): string {
	return toTypeString(schema, indent, new Set())
}

function toTypeString(
	schema: Schema,
	indent: number,
	visiting: Set<Schema>
): string {
	return walk(schema, visiting, 'unknown', (def) => {
		const pad = '  '.repeat(indent)
		const innerPad = '  '.repeat(indent + 1)
		const render = (inner: Schema) => toTypeString(inner, indent, visiting)
		const wrap = (inner: Schema) => {
			const text = render(inner)
			return needsParens(inner, visiting) ? `(${text})` : text
		}

		switch (def.type) {
			case 'object': {
				const entries = Object.entries(def.shape)
				if (entries.length === 0) return '{}'

				const fields = entries.map(([key, value]) => {
					const valueDef = defOf(value)
					const isOptional = valueDef.type === 'optional'
					const typeStr = toTypeString(
						isOptional ? valueDef.innerType : value,
						indent + 1,
						visiting
					)
					return `${innerPad}${formatKey(key)}${isOptional ? '?' : ''}: ${typeStr}`
				})

				return `{\n${fields.join('\n')}\n${pad}}`
			}

			case 'array':
				return `${wrap(def.element)}[]`

			case 'tuple': {
				const items = def.items.map(render)
				if (def.rest) items.push(`...${wrap(def.rest)}[]`)
				return `[${items.join(', ')}]`
			}

			case 'string':
			case 'number':
			case 'bigint':
			case 'boolean':
			case 'symbol':
			case 'null':
			case 'undefined':
			case 'void':
			case 'never':
			case 'any':
			case 'unknown':
				return def.type

			case 'nan':
				return 'number'

			case 'success':
				return 'boolean'

			case 'file':
				return 'File'

			case 'date':
				return 'Date'

			case 'template_literal': {
				const body = def.parts
					.map((part) =>
						isSchemaPart(part)
							? `\${${render(part)}}`
							: escapeTemplateLiteral(String(part))
					)
					.join('')
				return `\`${body}\``
			}

			case 'record':
				return `Record<${render(def.keyType)}, ${render(def.valueType)}>`

			case 'map':
				return `Map<${render(def.keyType)}, ${render(def.valueType)}>`

			case 'set':
				return `Set<${render(def.valueType)}>`

			case 'promise':
				return `Promise<${render(def.innerType)}>`

			case 'enum':
				return enumValues(def.entries).map(literal).join(' | ')

			case 'literal':
				return def.values.map(literal).join(' | ')

			case 'union':
				return def.options.map(render).join(' | ')

			case 'intersection':
				return `${wrap(def.left)} & ${wrap(def.right)}`

			case 'optional':
				return `${render(def.innerType)} | undefined`

			case 'nullable':
				return `${render(def.innerType)} | null`

			case 'nonoptional': {
				const innerDef = defOf(def.innerType)
				return render(
					innerDef.type === 'optional' ? innerDef.innerType : def.innerType
				)
			}

			case 'default':
			case 'prefault':
			case 'catch':
			case 'readonly':
				return render(def.innerType)

			case 'lazy':
				return render(lazyInner(schema))

			case 'pipe':
				return render(pipeTarget(def))

			default:
				return 'unknown'
		}
	})
}

/**
 * Generate example JSON from a Zod schema. Values are JSON-safe: dates become ISO
 * strings, bigints numbers, sets arrays and maps/records empty objects.
 */
export function zodToExample(schema: Schema): unknown {
	return toExample(schema, new Set())
}

function toExample(schema: Schema, visiting: Set<Schema>): unknown {
	return walk(schema, visiting, null, (def): unknown => {
		switch (def.type) {
			case 'object': {
				const result: Record<string, unknown> = {}
				for (const [key, value] of Object.entries(def.shape)) {
					if (defOf(value).type !== 'optional') {
						result[key] = toExample(value, visiting)
					}
				}
				return result
			}

			// One element is enough to show the item shape.
			case 'array':
				return [toExample(def.element, visiting)]

			case 'set':
				return [toExample(def.valueType, visiting)]

			case 'tuple':
				return def.items.map((item) => toExample(item, visiting))

			case 'string':
				return ''

			case 'number':
			case 'bigint':
				return 0

			case 'boolean':
			case 'success':
				return false

			case 'date':
				return new Date(0).toISOString()

			case 'template_literal':
				return def.parts
					.map((part) => {
						if (!isSchemaPart(part)) return String(part)
						if (defOf(part).type === 'undefined') return 'undefined'
						return String(toExample(part, visiting))
					})
					.join('')

			case 'enum':
				return enumValues(def.entries)[0]

			case 'literal': {
				const value = def.values[0]
				if (typeof value === 'bigint') return Number(value)
				return value === undefined ? null : value
			}

			case 'union':
				return def.options[0] ? toExample(def.options[0], visiting) : null

			case 'intersection': {
				const left = toExample(def.left, visiting)
				const right = toExample(def.right, visiting)
				return isRecord(left) && isRecord(right) ? { ...left, ...right } : left
			}

			case 'optional':
			case 'nullable':
			case 'nonoptional':
			case 'default':
			case 'prefault':
			case 'catch':
			case 'readonly':
			case 'promise':
				return toExample(def.innerType, visiting)

			case 'lazy':
				return toExample(lazyInner(schema), visiting)

			case 'pipe':
				return toExample(pipeTarget(def), visiting)

			case 'record':
			case 'map':
				return {}

			default:
				return null
		}
	})
}

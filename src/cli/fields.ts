import type { z } from 'zod'
import { unwrapOnce } from '../zod/introspect'
import { type Def, defOf, type Schema } from '../zod/zodToTypeString'

// No runtime `zod` import: a CLI made only of raw commands loads without it.

type DefaultDef = Extract<Def, { type: 'default' | 'prefault' }>

/** Thrown for bad argv; `cli.run()` turns it into a `CliUsageError`. */
export class UsageError extends Error {
	constructor(
		message: string,
		readonly kind:
			| 'missing-command'
			| 'unknown-command'
			| 'invalid-arguments' = 'invalid-arguments',
		readonly help?: string | undefined
	) {
		super(message)
	}
}

/** One key of an input or globals object, read as a flag or a positional. */
export type Field = {
	key: string
	flag: string
	kind: 'string' | 'number' | 'boolean'
	multiple: boolean
	positional: boolean
	optional: boolean
	hasDefault: boolean
	defaultValue: unknown
	defaultDef?: DefaultDef | undefined
	description?: string | undefined
	/** Primary one-letter short flag. */
	alias?: string | undefined
	/** Extra one-letter short flags beyond `alias`. */
	shortAliases: string[]
	/** Extra long flag names, from multi-character aliases. */
	aliases: string[]
	env: string[]
	/** `--name` alone is `true`, `--name=value` is the value. */
	optionalValue: boolean
	choices?: string[] | undefined
}

/**
 * The `parseArgs` option name. A `no-*` flag gets an internal prefix so
 * `allowNegative` treats it as its own flag, never `--x` negated.
 */
export const optionName = (field: Field) =>
	field.flag.startsWith('no-') ? `\0${field.flag}` : field.flag

const strings = (value: unknown, what: string, key: string): string[] => {
	const list = value === undefined ? [] : Array.isArray(value) ? value : [value]
	if (list.some((item) => typeof item !== 'string' || !item))
		throw new Error(
			`hanzio/cli: ${what} ${JSON.stringify(value)} of "${key}" must be a string or string[]`
		)
	return list
}

function enumValues(
	entries: Record<string, string | number>
): (string | number)[] {
	const result: (string | number)[] = []
	for (const [key, value] of Object.entries(entries)) {
		// TypeScript numeric enums add reverse-mapping entries (`{ "0": "A", A: 0 }`).
		if (
			typeof value === 'string' &&
			Object.hasOwn(entries, value) &&
			typeof entries[value] === 'number' &&
			String(entries[value]) === key
		)
			continue
		result.push(value)
	}
	return result
}

function kindOf(def: Def): Field['kind'] {
	if (def.type === 'boolean') return 'boolean'
	if (def.type === 'number') return 'number'
	if (def.type === 'enum') {
		const values = enumValues(def.entries)
		if (values.length > 0 && values.every((v) => typeof v === 'number'))
			return 'number'
	}
	if (def.type === 'literal') {
		if (def.values.length > 0 && def.values.every((v) => typeof v === 'number'))
			return 'number'
	}
	return 'string'
}

function choicesOf(def: Def): string[] | undefined {
	if (def.type === 'enum') return enumValues(def.entries).map(String)
	if (def.type === 'literal') return def.values.map(String)
	return undefined
}

function unwrapDef(schema: Schema): Def {
	const visited = new Set<Schema>()
	let current = schema
	for (;;) {
		if (visited.has(current)) break
		visited.add(current)
		const inner = unwrapOnce(defOf(current))
		if (!inner) break
		current = inner
	}
	return defOf(current)
}

const isBoolLiteral = (d: Def) =>
	d.type === 'literal' &&
	d.values.length > 0 &&
	d.values.every((v) => typeof v === 'boolean')

// `z.union([z.boolean(), z.string()])` (or `z.number()` / `z.literal(true)`): an optional value.
function optionalValueOf(def: Def): Def | undefined {
	if (def.type !== 'union' || def.options.length !== 2) return undefined
	const [a, b] = def.options.map(unwrapDef) as [Def, Def]
	const isFlag = (d: Def) =>
		d.type === 'boolean' || (d.type === 'literal' && d.values.includes(true))
	const isValue = (d: Def) => {
		const kind = kindOf(d)
		return (kind === 'string' || kind === 'number') && !isBoolLiteral(d)
	}
	if (isFlag(a) && isValue(b)) return b
	if (isFlag(b) && isValue(a)) return a
	return undefined
}

// `dryRun` → `dry-run`, `apiURL` → `api-url`, `Region` → `region`.
const kebab = (key: string) =>
	key
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
		.toLowerCase()

export function fieldsOf(schema: z.ZodObject | undefined): Field[] {
	if (!schema) return []
	return Object.entries(schema.shape).map(([key, child]) => toField(key, child))
}

function toField(key: string, schema: Schema): Field {
	// Metadata can sit on any wrapper; the outermost `.meta()`/`.describe()` wins.
	const metas: Record<string, unknown>[] = []
	const visited = new Set<Schema>()
	let optional = false
	let hasDefault = false
	let defaultValue: unknown
	let defaultDef: DefaultDef | undefined
	let current = schema
	for (;;) {
		if (visited.has(current)) break
		visited.add(current)
		// `.meta()` with no argument reads Zod's global registry.
		const meta = (
			current as { meta?: () => Record<string, unknown> | undefined }
		).meta?.()
		if (meta) metas.unshift(meta)
		const def = defOf(current)
		if (def.type === 'optional') optional = true
		if ((def.type === 'default' || def.type === 'prefault') && !hasDefault) {
			hasDefault = true
			// Zod v4 exposes `.default()` / `.prefault()` via a getter that invokes
			// factory functions; defer reading it until help actually formats it.
			const descriptor = Object.getOwnPropertyDescriptor(def, 'defaultValue')
			if (descriptor && !descriptor.get) {
				defaultValue = descriptor.value
			} else {
				defaultDef = def
			}
		}
		const inner = unwrapOnce(def)
		if (!inner) break
		current = inner
	}
	const meta: Record<string, unknown> = Object.assign({}, ...metas)

	let def = defOf(current)
	const multiple = def.type === 'array'
	if (def.type === 'array') {
		// Wrappers on the element, such as `.optional()`, do not change the flag's kind.
		def = unwrapDef(def.element)
	}

	const valueDef = multiple ? undefined : optionalValueOf(def)
	const names = strings(meta.alias, 'alias', key)
	const shorts: string[] = []
	const longs: string[] = []
	for (const name of names) {
		if (name.startsWith('-'))
			throw new Error(
				`hanzio/cli: alias "${name}" of "${key}" must not start with a dash; write it without one`
			)
		if (name.length === 1) {
			if (!shorts.includes(name)) shorts.push(name)
		} else {
			const flagName = kebab(name)
			if (!longs.includes(flagName)) longs.push(flagName)
		}
	}

	return {
		key,
		flag: kebab(key),
		kind: kindOf(valueDef ?? def),
		multiple,
		positional: meta.positional === true,
		optional,
		hasDefault,
		defaultValue,
		defaultDef,
		description:
			typeof meta.description === 'string' ? meta.description : undefined,
		alias: shorts[0],
		shortAliases: shorts.slice(1),
		aliases: longs,
		env: strings(meta.env, 'env', key),
		optionalValue: valueDef !== undefined,
		choices: choicesOf(valueDef ?? def)
	}
}

function readDefaultValue(field: Field): unknown {
	if (!field.hasDefault) return undefined
	if (field.defaultDef) {
		field.defaultValue = field.defaultDef.defaultValue
		field.defaultDef = undefined
	}
	return field.defaultValue
}

function coerce(field: Field, value: string | boolean): unknown {
	if (typeof value !== 'string') return value
	if (field.kind === 'number' && value.trim() !== '') {
		const number = Number(value)
		return Number.isNaN(number) ? value : number
	}
	if (field.kind === 'boolean') {
		const normalized = value.trim().toLowerCase()
		if (normalized === 'true' || normalized === '1') return true
		if (normalized === 'false' || normalized === '0' || normalized === '')
			return false
	}
	return value
}

/**
 * Builds the raw object Zod validates: flag values and positionals by key,
 * numbers coerced, `.meta({ env })` as fallback (blank variables count as
 * unset), and a missing required boolean or array read as `false` or `[]`.
 * Extra positionals are a usage error unless `strict` is false.
 */
export function readFields(
	fields: Field[],
	values: Record<string, string | boolean | (string | boolean)[] | undefined>,
	positionals: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
	strict = true
): Record<string, unknown> {
	const result: Record<string, unknown> = {}
	let posIndex = 0
	for (const field of fields) {
		let raw: string | boolean | (string | boolean)[] | undefined
		if (!field.positional) {
			raw = values[optionName(field)]
		} else if (!field.multiple) {
			raw = posIndex < positionals.length ? positionals[posIndex++] : undefined
		} else if (posIndex < positionals.length) {
			raw = positionals.slice(posIndex)
			posIndex = positionals.length
		}
		if (field.optionalValue && raw === '') raw = true

		// A blank environment variable counts as unset, so the next name is tried.
		if (raw === undefined && field.env.length > 0) {
			for (const name of field.env) {
				const value = env[name]
				if (value?.trim()) {
					raw = field.multiple ? [value] : value
					break
				}
			}
		}
		if (raw === undefined) {
			if (field.optional || field.hasDefault) continue
			if (field.multiple) raw = []
			else if (field.kind === 'boolean') raw = false
			else continue
		}
		result[field.key] = Array.isArray(raw)
			? raw.map((item) => coerce(field, item))
			: coerce(field, raw)
	}
	if (strict && posIndex < positionals.length)
		throw new UsageError(`Unexpected argument "${positionals[posIndex]}"`)
	return result
}

export function fieldLabel(field: Field): string {
	if (field.positional) {
		const suffix = field.multiple ? '...' : ''
		return field.optional || field.hasDefault
			? `[${field.flag}${suffix}]`
			: `<${field.flag}${suffix}>`
	}

	// A boolean that defaults to true also takes `--no-`, so the help shows both forms.
	const takesNegation =
		field.kind === 'boolean' &&
		!field.flag.startsWith('no-') &&
		readDefaultValue(field) === true
	const name = takesNegation ? `--[no-]${field.flag}` : `--${field.flag}`

	const type = `<${field.choices?.join('|') ?? field.kind}>`
	let value = ` ${type}${field.multiple ? '...' : ''}`
	if (field.kind === 'boolean') value = ''
	else if (field.optionalValue) value = `[=${type}]`
	const shorts = field.alias
		? [field.alias, ...field.shortAliases]
				.map((alias) => `-${alias}, `)
				.join('')
		: ''
	const aliases = field.aliases.map((alias) => `, --${alias}`).join('')
	return `${shorts}${name}${aliases}${value}`
}

function formatDefault(value: unknown): string {
	return typeof value === 'bigint' ? `${value}n` : JSON.stringify(value)
}

export function fieldHelp(field: Field): string {
	const defaultValue = field.hasDefault ? readDefaultValue(field) : undefined
	const showDefault =
		field.hasDefault &&
		defaultValue !== undefined &&
		!(field.kind === 'boolean' && defaultValue === false)
	return [
		field.description,
		showDefault && `(default: ${formatDefault(defaultValue)})`,
		field.env.length > 0 && `[env: ${field.env.join(', ')}]`
	]
		.filter(Boolean)
		.join(' ')
}

/** Closest candidate within a few edits, for "Did you mean ...?" hints. */
export function closest(
	input: string,
	candidates: readonly string[]
): string | undefined {
	if (!input) return undefined
	let best: string | undefined
	let bestDistance = Math.max(2, Math.floor(input.length / 3)) + 1
	const prev: number[] = []
	const curr: number[] = []
	for (const candidate of candidates) {
		if (candidate === input) return candidate
		// A prefix counts as one edit, so a half-typed name finds its full command.
		const distance =
			input.length >= 2 && candidate.startsWith(input)
				? 1
				: levenshtein(input, candidate, bestDistance - 1, prev, curr)
		if (distance < bestDistance) {
			best = candidate
			bestDistance = distance
		}
	}
	return best
}

function levenshtein(
	a: string,
	b: string,
	limit: number,
	prev: number[],
	curr: number[]
): number {
	if (Math.abs(a.length - b.length) > limit) return limit + 1
	for (let j = 0; j <= b.length; j++) prev[j] = j
	for (let i = 1; i <= a.length; i++) {
		curr[0] = i
		let rowMin = i
		const ai = a.charCodeAt(i - 1)
		for (let j = 1; j <= b.length; j++) {
			const cost = ai === b.charCodeAt(j - 1) ? 0 : 1
			const value = Math.min(
				(prev[j] as number) + 1,
				(curr[j - 1] as number) + 1,
				(prev[j - 1] as number) + cost
			)
			curr[j] = value
			if (value < rowMin) rowMin = value
		}
		if (rowMin > limit) return limit + 1
		const swap = prev
		prev = curr
		curr = swap
	}
	return prev[b.length] as number
}

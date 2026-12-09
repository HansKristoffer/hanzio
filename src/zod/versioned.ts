import { z } from 'zod'
import { err, ok, type Result } from '../promise'
import { defOf, lazyInner, type Schema, walk } from './zodToTypeString'

export type SchemaFallbackFinding = {
	readonly path: string
	readonly kind: 'default' | 'prefault' | 'catch'
}

function joinPath(base: string, segment: string): string {
	return base === '' ? segment : `${base}.${segment}`
}

function isSchemaPart(value: unknown): value is Schema {
	return typeof value === 'object' && value !== null && '_zod' in value
}

function collectFallbacks(
	schema: Schema,
	path: string,
	visiting: Set<Schema>,
	findings: SchemaFallbackFinding[]
): void {
	walk(schema, visiting, undefined, (def) => {
		switch (def.type) {
			case 'default':
			case 'prefault':
			case 'catch':
				findings.push({ path, kind: def.type })
				collectFallbacks(def.innerType, path, visiting, findings)
				return

			case 'object':
				for (const [key, child] of Object.entries(def.shape)) {
					collectFallbacks(child, joinPath(path, key), visiting, findings)
				}
				if (def.catchall) {
					collectFallbacks(def.catchall, `${path}[*]`, visiting, findings)
				}
				return

			case 'array':
				collectFallbacks(def.element, `${path}[]`, visiting, findings)
				return

			case 'tuple':
				for (let index = 0; index < def.items.length; index++) {
					collectFallbacks(
						def.items[index]!,
						`${path}[${index}]`,
						visiting,
						findings
					)
				}
				if (def.rest) {
					collectFallbacks(def.rest, `${path}[...]`, visiting, findings)
				}
				return

			case 'record':
			case 'map':
				collectFallbacks(
					def.keyType,
					joinPath(path, '<key>'),
					visiting,
					findings
				)
				collectFallbacks(
					def.valueType,
					joinPath(path, '<value>'),
					visiting,
					findings
				)
				return

			case 'set':
				collectFallbacks(def.valueType, `${path}[]`, visiting, findings)
				return

			case 'union':
				for (let index = 0; index < def.options.length; index++) {
					collectFallbacks(
						def.options[index]!,
						joinPath(path, `<union:${index}>`),
						visiting,
						findings
					)
				}
				return

			case 'intersection':
				collectFallbacks(def.left, path, visiting, findings)
				collectFallbacks(def.right, path, visiting, findings)
				return

			case 'pipe':
				collectFallbacks(def.in, path, visiting, findings)
				collectFallbacks(def.out, path, visiting, findings)
				return

			case 'promise':
			case 'optional':
			case 'nullable':
			case 'readonly':
			case 'nonoptional':
			case 'success':
				collectFallbacks(def.innerType, path, visiting, findings)
				return

			case 'lazy':
				collectFallbacks(lazyInner(schema), path, visiting, findings)
				return

			case 'template_literal':
				for (const part of def.parts) {
					if (isSchemaPart(part)) {
						collectFallbacks(part, path, visiting, findings)
					}
				}
				return

			default: {
				const maybeInner = (def as { readonly innerType?: unknown }).innerType
				if (isSchemaPart(maybeInner)) {
					collectFallbacks(maybeInner, path, visiting, findings)
				}
			}
		}
	})
}

/**
 * Recursively walks a Zod 4 schema (cycle-safe via `Set`) across `object`, `array`, `tuple`,
 * `record`, `map`, `set`, `union`, `intersection`, `pipe` (both `in` and `out`), `promise`,
 * `optional`, `nullable`, `readonly`, `nonoptional`, and `lazy`, returning every nested
 * `.default()`, `.prefault()`, or `.catch()` with its path. Works across composed/imported
 * schemas that single-file AST checks cannot see.
 */
export function findSchemaFallbacks(
	schema: z.core.$ZodType
): SchemaFallbackFinding[] {
	const findings: SchemaFallbackFinding[] = []
	collectFallbacks(schema, '', new Set(), findings)
	return findings
}

function extractBranchVersions(
	schema: Schema,
	versionKey: string,
	branchIndex: number,
	visiting: Set<Schema>
): Set<string | number> {
	return walk(schema, visiting, new Set<string | number>(), (def) => {
		if (def.type === 'object') {
			const field = def.shape[versionKey]
			if (!field) {
				throw new Error(
					`zVersioned: branch ${branchIndex} is missing literal version key "${versionKey}"`
				)
			}
			const fieldDef = defOf(field)
			if (fieldDef.type !== 'literal' || fieldDef.values.length !== 1) {
				throw new Error(
					`zVersioned: branch ${branchIndex} key "${versionKey}" must be a single string or number literal (got "${fieldDef.type}")`
				)
			}
			const value = fieldDef.values[0]
			if (typeof value !== 'string' && typeof value !== 'number') {
				throw new Error(
					`zVersioned: branch ${branchIndex} key "${versionKey}" literal must be a string or number (got ${typeof value})`
				)
			}
			return new Set<string | number>([value])
		}

		if (def.type === 'union') {
			if (def.options.length === 0) {
				throw new Error(
					`zVersioned: branch ${branchIndex} union has no options for version key "${versionKey}"`
				)
			}
			const versions = new Set<string | number>()
			for (const option of def.options) {
				for (const version of extractBranchVersions(
					option,
					versionKey,
					branchIndex,
					visiting
				)) {
					versions.add(version)
				}
			}
			return versions
		}

		throw new Error(
			`zVersioned: branch ${branchIndex} must be an object or discriminated union carrying literal key "${versionKey}" (got "${def.type}")`
		)
	})
}

type VersionedBranch<Key extends string> =
	| z.ZodObject<
			{ readonly [K in Key]: z.ZodLiteral<number | string> } & z.ZodRawShape
	  >
	| z.ZodDiscriminatedUnion<
			readonly z.ZodType<{ readonly [K in Key]: number | string }>[],
			string
	  >

/**
 * Throws at construction time if any branch lacks a literal version key, duplicates a version,
 * or has any finding from `findSchemaFallbacks(branch)`.
 *
 * Accepts both plain `z.object`/`z.strictObject` branches and nested `zRegistryUnion` branches
 * carrying a literal version field.
 * Without `upcast`: returns a plain `z.discriminatedUnion(versionKey, versions)` (JSON-Schema-safe).
 * With `upcast`: returns `{ schema, latest, parse, parseResult }` so raw `schema` stays
 * transform-free while `parse`/`parseResult` upcast any stored version to `Latest`.
 */
export function zVersioned<
	const Versions extends readonly [
		z.core.$ZodTypeDiscriminable,
		...z.core.$ZodTypeDiscriminable[]
	],
	Latest,
	const Key extends string
>(
	versions: Versions,
	options: {
		readonly versionKey: Key
		readonly upcast: (parsed: z.output<Versions[number]>) => Latest
	} & (Versions extends readonly [
		VersionedBranch<Key>,
		...VersionedBranch<Key>[]
	]
		? unknown
		: {
				readonly 'zVersioned requires every branch to carry a literal version key': VersionedBranch<Key>
			})
): {
	readonly schema: z.ZodDiscriminatedUnion<Versions, Key>
	readonly latest: Versions extends readonly [...unknown[], infer Last]
		? Last
		: never
	readonly parse: (input: unknown) => Latest
	readonly parseResult: (input: unknown) => Result<Latest, z.ZodError>
}
export function zVersioned<
	const Versions extends readonly [
		VersionedBranch<'version'>,
		...VersionedBranch<'version'>[]
	],
	Latest
>(
	versions: Versions,
	options: {
		readonly upcast: (parsed: z.output<Versions[number]>) => Latest
	}
): {
	readonly schema: z.ZodDiscriminatedUnion<Versions, 'version'>
	readonly latest: Versions extends readonly [...unknown[], infer Last]
		? Last
		: never
	readonly parse: (input: unknown) => Latest
	readonly parseResult: (input: unknown) => Result<Latest, z.ZodError>
}
export function zVersioned<
	const Versions extends readonly [
		VersionedBranch<Key>,
		...VersionedBranch<Key>[]
	],
	const Key extends string = 'version'
>(
	versions: Versions,
	options?: { readonly versionKey?: Key }
): z.ZodDiscriminatedUnion<Versions, Key>
export function zVersioned(
	versions: readonly z.ZodType[],
	options?: {
		readonly versionKey?: string
		readonly upcast?: (parsed: unknown) => unknown
	}
): unknown {
	if (versions.length === 0) {
		throw new Error('zVersioned requires at least one version branch')
	}

	const versionKey = options?.versionKey ?? 'version'
	const seenVersions = new Set<string | number>()

	for (let index = 0; index < versions.length; index++) {
		const branch = versions[index]!
		const fallbacks = findSchemaFallbacks(branch)
		if (fallbacks.length > 0) {
			const summary = fallbacks
				.map((f) => `${f.path || '<root>'} (${f.kind})`)
				.join(', ')
			throw new Error(
				`zVersioned: branch ${index} contains forbidden fallback(s): ${summary}`
			)
		}

		const branchVersions = extractBranchVersions(
			branch,
			versionKey,
			index,
			new Set()
		)
		for (const version of branchVersions) {
			if (seenVersions.has(version)) {
				throw new Error(
					`zVersioned: duplicate version ${JSON.stringify(version)} for key "${versionKey}"`
				)
			}
			seenVersions.add(version)
		}
	}

	const [first, ...rest] = versions
	const schema = z.discriminatedUnion(versionKey, [
		first as z.core.$ZodTypeDiscriminable,
		...(rest as z.core.$ZodTypeDiscriminable[])
	])

	const upcast = options?.upcast
	if (!upcast) {
		return schema
	}

	const latest = versions[versions.length - 1]
	return {
		schema,
		latest,
		parse: (input: unknown) => upcast(schema.parse(input)),
		parseResult: (input: unknown): Result<unknown, z.ZodError> => {
			const parsed = schema.safeParse(input)
			return parsed.success ? ok(upcast(parsed.data)) : err(parsed.error)
		}
	}
}

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { zJsonObject } from './index'
import { zRegistryUnion } from './registry'
import { findSchemaFallbacks, zVersioned } from './versioned'

describe('findSchemaFallbacks', () => {
	test('returns empty array for clean schemas including cyclic z.lazy', () => {
		type Tree = { label: string; children: Tree[] }
		const tree: z.ZodType<Tree> = z.lazy(() =>
			z.object({
				label: z.string(),
				children: z.array(tree)
			})
		)

		expect(
			findSchemaFallbacks(
				z.strictObject({
					id: z.string(),
					tags: z.array(z.string()),
					meta: zJsonObject,
					tree
				})
			)
		).toEqual([])
	})

	test('detects default, prefault, and catch across all Zod 4 container and wrapper node types', () => {
		const sharedDefault = z.string().default('shared')
		type Cyclic = { bad: string; next?: Cyclic | undefined }
		const cyclic: z.ZodType<Cyclic> = z.lazy(() =>
			z.object({
				bad: z.string().catch('fallback'),
				next: cyclic.optional()
			})
		)

		const schema = z
			.object({
				directDefault: z.string().default('a'),
				directPrefault: z.string().prefault('b'),
				directCatch: z.number().catch(0),
				nestedStack: z.string().catch('inner').default('outer'),
				arr: z.array(z.string().default('x')),
				tup: z.tuple(
					[z.string(), z.number().prefault(1)],
					z.boolean().catch(false)
				),
				rec: z.record(z.string().default('k'), z.number().catch(2)),
				map: z.map(z.string().prefault('mk'), z.boolean().default(true)),
				set: z.set(z.string().catch('s')),
				uni: z.union([z.number(), z.string().default('u')]),
				inter: z.intersection(
					z.object({ left: z.string().default('l') }),
					z.object({ right: z.string().prefault('r') })
				),
				pipeIn: z.string().default('in').pipe(z.string()),
				pipeOut: z.string().optional().pipe(z.string().default('out')),
				transformPipe: z.string().default('1').transform(Number),
				prom: z.promise(z.string().catch('p')),
				wrapped: z
					.string()
					.default('w')
					.optional()
					.nullable()
					.readonly()
					.nonoptional(),
				cyclic,
				dagA: sharedDefault,
				dagB: sharedDefault
			})
			.catchall(z.string().default('extra'))

		const findings = findSchemaFallbacks(schema)

		expect(findings).toContainEqual({ path: 'directDefault', kind: 'default' })
		expect(findings).toContainEqual({
			path: 'directPrefault',
			kind: 'prefault'
		})
		expect(findings).toContainEqual({ path: 'directCatch', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'nestedStack', kind: 'default' })
		expect(findings).toContainEqual({ path: 'nestedStack', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'arr[]', kind: 'default' })
		expect(findings).toContainEqual({ path: 'tup[1]', kind: 'prefault' })
		expect(findings).toContainEqual({ path: 'tup[...]', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'rec.<key>', kind: 'default' })
		expect(findings).toContainEqual({ path: 'rec.<value>', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'map.<key>', kind: 'prefault' })
		expect(findings).toContainEqual({ path: 'map.<value>', kind: 'default' })
		expect(findings).toContainEqual({ path: 'set[]', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'uni.<union:1>', kind: 'default' })
		expect(findings).toContainEqual({ path: 'inter.left', kind: 'default' })
		expect(findings).toContainEqual({ path: 'inter.right', kind: 'prefault' })
		expect(findings).toContainEqual({ path: 'pipeIn', kind: 'default' })
		expect(findings).toContainEqual({ path: 'pipeOut', kind: 'default' })
		expect(findings).toContainEqual({ path: 'transformPipe', kind: 'default' })
		expect(findings).toContainEqual({ path: 'prom', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'wrapped', kind: 'default' })
		expect(findings).toContainEqual({ path: 'cyclic.bad', kind: 'catch' })
		expect(findings).toContainEqual({ path: 'dagA', kind: 'default' })
		expect(findings).toContainEqual({ path: 'dagB', kind: 'default' })
		expect(findings).toContainEqual({ path: '[*]', kind: 'default' })
	})

	test('detects fallbacks inside composed registry union sub-schemas', () => {
		const importedLikeSubSchema = z.strictObject({
			currency: z.string().default('DKK')
		})
		const union = zRegistryUnion(
			{
				card: importedLikeSubSchema,
				cash: z.strictObject({ amount: z.number() })
			},
			{ discriminator: 'kind', as: 'details', extra: { version: z.literal(1) } }
		)

		const findings = findSchemaFallbacks(union)
		expect(findings).toEqual([
			{ path: '<union:0>.details.currency', kind: 'default' }
		])
	})
})

describe('zVersioned', () => {
	test('plain union mode accepts objects and nested zRegistryUnion branches', () => {
		const v1 = zRegistryUnion(
			{
				card: z.strictObject({ last4: z.string() }),
				cash: z.strictObject({ amount: z.number() })
			},
			{
				discriminator: 'kind',
				as: 'data',
				extra: { version: z.literal(1) }
			}
		)
		const v2 = z.strictObject({
			version: z.literal(2),
			kind: z.enum(['card', 'cash']),
			amountMinor: z.number().int()
		})

		const persisted = zVersioned([v1, v2])

		expect(
			persisted.parse({ version: 1, kind: 'card', data: { last4: '4242' } })
		).toEqual({ version: 1, kind: 'card', data: { last4: '4242' } })
		expect(
			persisted.parse({ version: 2, kind: 'cash', amountMinor: 500 })
		).toEqual({ version: 2, kind: 'cash', amountMinor: 500 })
		expect(persisted.safeParse({ version: 3 }).success).toBe(false)

		expect(persisted.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(persisted.toJSONSchema({ io: 'output' })).toBeDefined()
	})

	test('upcast mode keeps raw schema transform-free and exposes latest, parse, and parseResult', () => {
		const v1 = z.strictObject({
			schemaVersion: z.literal('v1'),
			name: z.string()
		})
		const v2 = z.strictObject({
			schemaVersion: z.literal('v2'),
			firstName: z.string(),
			lastName: z.string()
		})

		const versioned = zVersioned([v1, v2], {
			versionKey: 'schemaVersion',
			upcast: (parsed) => {
				if (parsed.schemaVersion === 'v2') return parsed
				const [firstName = '', ...rest] = parsed.name.split(' ')
				return {
					schemaVersion: 'v2' as const,
					firstName,
					lastName: rest.join(' ')
				}
			}
		})

		expect(versioned.latest).toBe(v2)
		expect(versioned.schema.toJSONSchema({ io: 'input' })).toBeDefined()
		expect(versioned.schema.toJSONSchema({ io: 'output' })).toBeDefined()

		const upgraded = versioned.parse({
			schemaVersion: 'v1',
			name: 'Ada Lovelace'
		})
		expect(upgraded).toEqual({
			schemaVersion: 'v2',
			firstName: 'Ada',
			lastName: 'Lovelace'
		})

		const okRes = versioned.parseResult({
			schemaVersion: 'v2',
			firstName: 'Grace',
			lastName: 'Hopper'
		})
		expect(okRes.ok).toBe(true)
		if (okRes.ok) {
			expect(okRes.data.firstName).toBe('Grace')
		}

		const errRes = versioned.parseResult({ schemaVersion: 'v99' })
		expect(errRes.ok).toBe(false)
		if (!errRes.ok) {
			expect(errRes.error).toBeInstanceOf(z.ZodError)
		}

		// Also verify default 'version' key with upcast infers `parsed`.
		const d1 = z.strictObject({ version: z.literal(1), raw: z.string() })
		const d2 = z.strictObject({ version: z.literal(2), normalized: z.string() })
		const defaultUpcast = zVersioned([d1, d2], {
			upcast: (parsed) =>
				parsed.version === 2
					? parsed
					: { version: 2 as const, normalized: parsed.raw.trim() }
		})
		expect(defaultUpcast.latest).toBe(d2)
		expect(defaultUpcast.parse({ version: 1, raw: '  hi  ' })).toEqual({
			version: 2,
			normalized: 'hi'
		})
	})

	test('rejects missing/non-literal/duplicate versions and fallbacks at construction time', () => {
		const v1 = z.strictObject({ version: z.literal(1), a: z.string() })
		const v1Dup = z.strictObject({ version: z.literal(1), b: z.number() })
		const v2WithDefault = z.strictObject({
			version: z.literal(2),
			a: z.string().default('oops')
		})
		const v2RegistryWithFallback = zRegistryUnion(
			{ card: z.strictObject({ fee: z.number().catch(0) }) },
			{ discriminator: 'kind', as: 'data', extra: { version: z.literal(2) } }
		)
		const missingVersion = z.strictObject({ a: z.string() })
		const nonLiteralVersion = z.strictObject({
			version: z.number(),
			a: z.string()
		})
		const emptyRegistry = zRegistryUnion(
			{},
			{ discriminator: 'kind', as: 'data', extra: { version: z.literal(1) } }
		)
		const plainUnion = z.union([
			z.strictObject({ version: z.literal(1), a: z.string() }),
			z.strictObject({ version: z.literal(1), b: z.number() })
		])

		expect(() => zVersioned([v1, v1Dup])).toThrow('duplicate version 1')
		expect(() => zVersioned([v1, v2WithDefault])).toThrow(
			'contains forbidden fallback(s): a (default)'
		)
		expect(() => zVersioned([v1, v2RegistryWithFallback])).toThrow(
			'contains forbidden fallback(s): <union:0>.data.fee (catch)'
		)
		expect(() =>
			zVersioned([missingVersion] as unknown as readonly [typeof v1])
		).toThrow('missing literal version key "version"')
		expect(() =>
			zVersioned([nonLiteralVersion] as unknown as readonly [typeof v1])
		).toThrow('must be a single string or number literal')
		expect(() =>
			zVersioned([emptyRegistry] as unknown as readonly [typeof v1])
		).toThrow('must be an object or discriminated union')
		expect(() =>
			zVersioned([plainUnion] as unknown as readonly [typeof v1])
		).toThrow('must be an object or discriminated union')
		expect(() => zVersioned([] as unknown as readonly [typeof v1])).toThrow(
			'at least one version branch'
		)

		// Compile-time missing-version diagnostic.
		const _typeCheck = () => {
			// @ts-expect-error branch is missing the required literal 'version' key
			zVersioned([missingVersion])
			// @ts-expect-error branch has non-literal number for 'version'
			zVersioned([nonLiteralVersion])
			// @ts-expect-error upcast overload rejects branch missing default 'version' key
			zVersioned([missingVersion], { upcast: (parsed) => parsed })
			// @ts-expect-error custom versionKey upcast overload rejects branch missing 'schemaVersion'
			zVersioned([v1], {
				versionKey: 'schemaVersion',
				upcast: (parsed) => parsed
			})
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

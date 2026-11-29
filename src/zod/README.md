---
description: Branded IDs, JSON and E.164 schemas, min/max range filters, schema introspection, type strings and example generation on top of Zod v4.
---

# hanzio/zod

Helpers on top of `zod` v4 (optional peer dependency, `>=4.3.6`).

```ts
import {
	createIdHelpers,
	parseJson,
	zodDefaults,
	zodToTypeString
} from 'hanzio/zod'
```

## Branded IDs

`Id<'User'>` (alias of `GenericId<'User'>`) is a branded `string`: `Id<'User'>` is not assignable to `Id<'Organization'>`, and plain strings must be parsed or branded first.

```ts
import { createIdHelpers, createZId, parseId, safeParseId, asId } from 'hanzio/zod'

const UserId = createZId('User', { prefix: 'usr_' })
const userId = UserId.parse('usr_123') // Id<'User'>

// One-off validation (non-empty string)
parseId('User', input) // throws ZodError
safeParseId('User', input) // Result<Id<'User'>, z.ZodError>
asId<'User'>('usr_123') // brands a trusted string without parsing

// Bind once to your project's entity names
export const { zId, asId: brandId, parseId: parseEntityId, safeParseId: safeParseEntityId } =
	createIdHelpers<'User' | 'Organization'>()
```

## JSON and E.164

```ts
import { E164_REGEX, parseJson, zJsonObject, zJsonValue, zOptionalE164 } from 'hanzio/zod'

// Typed as z.ZodType<JsonValue, JsonValue>, so z.input is JsonValue too
zJsonValue.parse({ a: [1, 'two', null, true] })
zJsonObject.parse({ key: 'value' })

// JSON.parse + schema.safeParse as a Result (never throws)
const result = parseJson('{"n":"2"}', z.object({ n: z.coerce.number() }))

// Optional E.164 phone for forms: '' and null both parse to null
zOptionalE164.parse('+4512345678') // '+4512345678'
zOptionalE164.parse('') // null
```

## Min/max range filters

```ts
import {
	createMinMaxFilter,
	toGteLteFilter,
	toGtLtFilter,
	zodMinMaxFilter
} from 'hanzio/zod'

const dateFilter = createMinMaxFilter(z.coerce.date()).parse({ min: '2026-01-01' })
toGteLteFilter(dateFilter) // { gte: Date('2026-01-01') }
toGtLtFilter({ min: 1, max: 10 }) // { gt: 1, lt: 10 }
toGteLteFilter({}) // undefined

// Prebuilt number range schema: { min?: number; max?: number }
zodMinMaxFilter.parse({ max: 100 })
```

## Introspection and defaults

All introspection helpers work with both `zod` and `zod/mini`, and handle wrapped schemas (`optional`, `nullable`, `default`, `prefault`, `nonoptional`, `catch`, `readonly`, `lazy`, and pipes from their input side).

```ts
import {
	getEnumValues,
	getObjectShape,
	unwrapSchema,
	zodDefaults
} from 'hanzio/zod'

unwrapSchema(z.string().optional().default('x')) // inner z.string()
getEnumValues(z.enum(['admin', 'member']).optional()) // ['admin', 'member']
getObjectShape(z.object({ name: z.string() }).nullable()) // { name: ZodString }

// Initial form state (typed as z.output<S>, not validated)
zodDefaults(z.object({ name: z.string(), role: z.enum(['admin', 'member']) }))
// { name: '', role: 'admin' }
```

## Type strings and JSON examples

```ts
import { zodToExample, zodToTypeString } from 'hanzio/zod'

const User = z.object({
	id: z.number(),
	role: z.enum(['admin', 'member']),
	nickname: z.string().optional()
})

zodToTypeString(User)
// {\n  id: number\n  role: "admin" | "member"\n  nickname?: string\n}

zodToExample(User)
// { id: 0, role: 'admin' } (JSON-safe: dates -> ISO, bigints -> numbers, sets -> arrays)
```

## Mapping and single-or-array

```ts
import { jsonToZodSchemaMapper, zSingleOrArray } from 'hanzio/zod'

const Order = z.object({
	id: z.string(),
	items: z.array(z.object({ sku: z.string(), qty: z.number() }))
})

jsonToZodSchemaMapper(
	{ order_id: '1', items: [{ code: 'A', qty: 2 }] },
	Order,
	{
		id: (raw) => raw.order_id,
		items: { sku: (item) => item.code }
	}
) // { id: '1', items: [{ sku: 'A', qty: 2 }] }
```

Each config function returns the field's schema input, and the result is the parsed output. A `z.coerce.number()` field can return the raw string, a `.transform()` field returns what the transform takes, and a `.default()` field may return `undefined`.

```ts
// Accepts either a single value or an array of values
zSingleOrArray(z.string()).parse('one') // 'one'
```

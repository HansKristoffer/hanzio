import { z } from 'zod'
import { isRecord } from '../guard'
import { unwrapSchema } from './introspect'
import { defOf, type Schema } from './zodToTypeString'

type ObjectInput<Raw> =
	NonNullable<Raw> extends readonly unknown[]
		? Record<string, unknown>
		: NonNullable<Raw> extends object
			? NonNullable<Raw>
			: Record<string, unknown>

type NestedInput<U, K extends PropertyKey> = K extends keyof U
	? NonNullable<U[K]> extends readonly (infer E)[]
		? ObjectInput<E>
		: ObjectInput<U[K]>
	: Record<string, unknown>

type ObjectConfig<V, U> =
	V extends Record<string, unknown> ? PropertyConfig<V, U> : never

// Nested objects (and arrays of objects) take a config for the nested JSON value
type NestedConfig<V, U> = V extends readonly (infer E)[]
	? ObjectConfig<NonNullable<E>, U>
	: ObjectConfig<V, U>

type PropertyConfig<T, U> = {
	[K in keyof T]?:
		| ((jsonObject: U) => T[K])
		| NestedConfig<NonNullable<T[K]>, NestedInput<U, K>>
		| undefined
}

export function jsonToZodSchemaMapper<T extends Schema, U extends object>(
	jsonObject: U,
	zodSchema: T,
	config: PropertyConfig<NonNullable<z.input<T>>, U>
): z.output<T> {
	return z.parse(
		zodSchema,
		mapObject(
			jsonObject as Record<string, unknown>,
			zodSchema,
			config as Record<string, unknown>
		)
	)
}

function mapObject(
	jsonObject: Record<string, unknown>,
	schema: Schema,
	config: Record<string, unknown>
): Record<string, unknown> {
	const unwrapped = defOf(unwrapSchema(schema))
	const shape = unwrapped.type === 'object' ? unwrapped.shape : {}
	const result: Record<string, unknown> = {}

	for (const [key, fieldSchema] of Object.entries(shape)) {
		const fieldConfig = config[key]
		if (typeof fieldConfig === 'function') {
			result[key] = fieldConfig(jsonObject)
			continue
		}

		const nested = (fieldConfig ?? {}) as Record<string, unknown>
		const value = jsonObject[key]
		const inner = unwrapSchema(fieldSchema)
		const innerDef = defOf(inner)
		const element =
			innerDef.type === 'array' ? unwrapSchema(innerDef.element) : undefined

		if (innerDef.type === 'object' && isRecord(value)) {
			result[key] = mapObject(value, inner, nested)
		} else if (
			element &&
			defOf(element).type === 'object' &&
			Array.isArray(value)
		) {
			result[key] = value.map((item) =>
				isRecord(item) ? mapObject(item, element, nested) : item
			)
		} else {
			result[key] = value
		}
	}

	return result
}

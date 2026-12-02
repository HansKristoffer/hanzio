import type { SecretEnvironment } from './environment'
import { SecretLoadError } from './errors'
import {
	DEFAULT_INFISICAL_SITE_URL,
	type InfisicalAuthMode,
	type InfisicalProjectOptions,
	validateInfisicalAuthMode,
	validateInfisicalLocation
} from './infisical-config'

const DESCRIPTOR_TAG = Symbol.for('hanzio.secrets.descriptor.v1')
const SPEC_TAG = Symbol.for('hanzio.secrets.spec.v1')

declare const descriptorBrand: unique symbol
declare const specBrand: unique symbol

type Prettify<T> = { [K in keyof T]: T[K] } & {}

/** Duck-typed value schema (for example any Zod schema). Keeps zod optional. */
export type SecretValueSchema<Output = unknown> = {
	parseAsync: (value: string) => Promise<Output>
}

export type SecretInfisicalScope = boolean | readonly SecretEnvironment[]

export type SecretDescriptor<
	out Value = unknown,
	out CanBeUndefined extends boolean = boolean
> = {
	readonly [descriptorBrand]: {
		readonly value: Value
		readonly canBeUndefined: CanBeUndefined
	}
	readonly kind: 'required' | 'optional' | 'requiredIn'
	readonly requiredIn?: readonly SecretEnvironment[] | undefined
	readonly default?: string | undefined
	readonly infisical: SecretInfisicalScope
	readonly schema?: SecretValueSchema<Value> | undefined
}

export type SecretShape = Readonly<
	Record<string, SecretDescriptor<unknown, boolean>>
>

export type SecretKeysInput = readonly string[] | SecretShape

export type NormalizeSecretShape<Input extends SecretKeysInput> =
	Input extends readonly string[]
		? { readonly [K in Input[number]]: SecretDescriptor<string, false> }
		: Input extends SecretShape
			? Input
			: never

export type InferSecretShape<Input> =
	Input extends SecretSpec<infer Shape, boolean>
		? Shape
		: Input extends SecretKeysInput
			? NormalizeSecretShape<Input>
			: never

export type SecretDescriptorValue<D> =
	D extends SecretDescriptor<infer Value, infer CanBeUndefined>
		? [CanBeUndefined] extends [false]
			? Value
			: Value | undefined
		: never

export type SecretDescriptorRequiredValue<D> =
	D extends SecretDescriptor<infer Value, boolean>
		? Exclude<Value, undefined>
		: never

export type SecretSetValues<Shape extends SecretShape> = Prettify<{
	[K in keyof Shape & string]: SecretDescriptorValue<Shape[K]>
}>

type IsAlwaysPresent<D> =
	D extends SecretDescriptor<unknown, infer CanBeUndefined>
		? [CanBeUndefined] extends [false]
			? true
			: false
		: false

export type SecretSetSources<Shape extends SecretShape> = Prettify<
	{
		[K in keyof Shape & string as IsAlwaysPresent<Shape[K]> extends true
			? K
			: never]: string
	} & {
		[K in keyof Shape & string as IsAlwaysPresent<Shape[K]> extends true
			? never
			: K]?: string
	}
>

export type SecretSpecInfisicalOptions = InfisicalProjectOptions & {
	readonly auth?: InfisicalAuthMode | undefined
	readonly clientIdEnvKey?: string | undefined
	readonly clientSecretEnvKey?: string | undefined
}

export type SecretSpecInfisical = {
	readonly organizationId: string
	readonly projectId: string
	readonly siteUrl: string
	readonly secretPath: string
	readonly auth?: InfisicalAuthMode | undefined
	readonly clientIdEnvKey?: string | undefined
	readonly clientSecretEnvKey?: string | undefined
}

export type SecretSpec<
	Shape extends SecretShape = SecretShape,
	HasInfisical extends boolean = boolean
> = {
	readonly [specBrand]: true
	readonly name?: string | undefined
	readonly keys: Shape
	readonly infisical: [HasInfisical] extends [true]
		? SecretSpecInfisical
		: [HasInfisical] extends [false]
			? undefined
			: SecretSpecInfisical | undefined
}

export function normalizeSecretEnvironments(
	environments: unknown,
	field: string,
	allowEmpty = false
): readonly SecretEnvironment[] {
	if (!Array.isArray(environments)) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`${field} must be an array of environments (dev, staging, prod), got ${JSON.stringify(environments)}.`
		)
	}

	if (!allowEmpty && environments.length === 0) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`${field} must include at least one environment (dev, staging, prod).`
		)
	}

	const unique: SecretEnvironment[] = []

	for (const env of environments) {
		if (env !== 'dev' && env !== 'staging' && env !== 'prod') {
			throw new SecretLoadError(
				'CONFIGURATION',
				`Invalid environment ${JSON.stringify(env)} in ${field}. Use dev, staging, or prod.`
			)
		}

		if (!unique.includes(env)) unique.push(env)
	}

	return Object.freeze(unique)
}

function buildDescriptor<Value, CanBeUndefined extends boolean>(
	kind: 'required' | 'optional' | 'requiredIn',
	opts: {
		readonly requiredIn?: readonly SecretEnvironment[] | undefined
		readonly default?: string | undefined
		readonly infisical?: SecretInfisicalScope | undefined
		readonly schema?: SecretValueSchema | undefined
	} = {}
): SecretDescriptor<Value, CanBeUndefined> {
	if (
		opts.schema !== undefined &&
		(typeof opts.schema !== 'object' ||
			opts.schema === null ||
			typeof opts.schema.parseAsync !== 'function')
	) {
		throw new SecretLoadError(
			'CONFIGURATION',
			'Secret schema must implement parseAsync(value).'
		)
	}

	const infisical =
		opts.infisical === undefined || opts.infisical === true
			? true
			: opts.infisical === false
				? false
				: normalizeSecretEnvironments(opts.infisical, 'infisical', true)

	return Object.freeze({
		[DESCRIPTOR_TAG]: true,
		kind,
		infisical,
		...(opts.requiredIn !== undefined && { requiredIn: opts.requiredIn }),
		...(opts.default !== undefined && { default: opts.default }),
		...(opts.schema !== undefined && { schema: opts.schema })
	}) as unknown as SecretDescriptor<Value, CanBeUndefined>
}

type SchemaOutput<S> =
	S extends SecretValueSchema<infer Output> ? Output : string

/** Per-key secret descriptor builders. */
export const secret = /* @__PURE__ */ Object.freeze({
	required<S extends SecretValueSchema | undefined = undefined>(options?: {
		readonly infisical?: SecretInfisicalScope | undefined
		readonly schema?: S
	}): SecretDescriptor<SchemaOutput<S>, false> {
		return buildDescriptor('required', options)
	},
	optional<
		S extends SecretValueSchema | undefined = undefined,
		Default extends string | undefined = undefined
	>(options?: {
		readonly default?: Default
		readonly infisical?: SecretInfisicalScope | undefined
		readonly schema?: S
	}): SecretDescriptor<
		SchemaOutput<S>,
		[Default] extends [string] ? false : true
	> {
		if (
			options?.default !== undefined &&
			(typeof options.default !== 'string' || options.default.trim() === '')
		) {
			throw new SecretLoadError(
				'CONFIGURATION',
				`Secret default must be a nonempty string, got ${JSON.stringify(options.default)}.`
			)
		}

		return buildDescriptor('optional', options)
	},
	requiredIn<S extends SecretValueSchema | undefined = undefined>(
		environments: readonly SecretEnvironment[],
		options?: {
			readonly infisical?: SecretInfisicalScope | undefined
			readonly schema?: S
		}
	): SecretDescriptor<SchemaOutput<S>, true> {
		return buildDescriptor('requiredIn', {
			...options,
			requiredIn: normalizeSecretEnvironments(environments, 'requiredIn')
		})
	}
})

function isSecretDescriptor(
	value: unknown
): value is SecretDescriptor<unknown, boolean> {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as Record<PropertyKey, unknown>)[DESCRIPTOR_TAG] === true
	)
}

export function isSecretSpec(
	value: unknown
): value is SecretSpec<SecretShape, boolean> {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as Record<PropertyKey, unknown>)[SPEC_TAG] === true
	)
}

export function normalizeSecretShape<const Input extends SecretKeysInput>(
	input: Input
): NormalizeSecretShape<Input> {
	const shape = Object.create(null) as Record<
		string,
		SecretDescriptor<unknown, boolean>
	>

	if (Array.isArray(input)) {
		for (const key of input) {
			if (typeof key !== 'string' || key === '') {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Secret key names must be nonempty strings, got ${JSON.stringify(key)}.`
				)
			}

			shape[key] ??= secret.required()
		}
	} else if (typeof input === 'object' && input !== null) {
		for (const [key, descriptor] of Object.entries(input)) {
			if (key === '') {
				throw new SecretLoadError(
					'CONFIGURATION',
					'Secret key names must be nonempty strings.'
				)
			}

			if (!isSecretDescriptor(descriptor)) {
				throw new SecretLoadError(
					'CONFIGURATION',
					`Invalid secret descriptor for key ${JSON.stringify(key)}. Use secret.required(), secret.optional(), or secret.requiredIn().`
				)
			}

			shape[key] = descriptor
		}
	} else {
		throw new SecretLoadError(
			'CONFIGURATION',
			'Secret declarations must be an array of key names, a shape object, or a SecretSpec.'
		)
	}

	return Object.freeze(shape) as NormalizeSecretShape<Input>
}

export type PartialInfisicalOptions = {
	readonly [K in keyof SecretSpecInfisicalOptions]?:
		| SecretSpecInfisicalOptions[K]
		| undefined
}

export function buildInfisicalSpec(
	options: PartialInfisicalOptions,
	validate: boolean
): SecretSpecInfisical | undefined {
	const hasAny =
		options.organizationId !== undefined ||
		options.projectId !== undefined ||
		options.siteUrl !== undefined ||
		options.secretPath !== undefined ||
		options.auth !== undefined ||
		options.clientIdEnvKey !== undefined ||
		options.clientSecretEnvKey !== undefined

	if (!hasAny) return undefined

	if (validate) {
		// The ids wait for load() or a check, so they can come from a deploy's
		// environment and still be empty in a local checkout.
		validateInfisicalLocation(options)
		validateInfisicalAuthMode(options.auth)
	} else if (
		typeof options.organizationId !== 'string' ||
		!options.organizationId.trim() ||
		typeof options.projectId !== 'string' ||
		!options.projectId.trim()
	) {
		return undefined
	}

	return Object.freeze({
		organizationId: options.organizationId ?? '',
		projectId: options.projectId ?? '',
		siteUrl: options.siteUrl ?? DEFAULT_INFISICAL_SITE_URL,
		secretPath: options.secretPath ?? '/',
		...(options.auth !== undefined && { auth: options.auth }),
		...(options.clientIdEnvKey !== undefined && {
			clientIdEnvKey: options.clientIdEnvKey
		}),
		...(options.clientSecretEnvKey !== undefined && {
			clientSecretEnvKey: options.clientSecretEnvKey
		})
	})
}

export function createSpecObject<
	Shape extends SecretShape,
	HasInfisical extends boolean
>(
	keys: Shape,
	infisical: SecretSpecInfisical | undefined,
	name?: string | undefined
): SecretSpec<Shape, HasInfisical> {
	return Object.freeze({
		[SPEC_TAG]: true,
		keys,
		infisical,
		...(name !== undefined && { name })
	}) as unknown as SecretSpec<Shape, HasInfisical>
}

/**
 * Declare an import-safe secret spec (zero I/O, pure metadata) for reuse
 * across `createSecretSet`, `defineSecretSet`, and `checkSecretSets`.
 * `organizationId` and `projectId` are checked when a set loads from
 * Infisical or `checkSecretSets` runs, not here.
 */
export function defineSecretSpec<const Input extends SecretKeysInput>(
	keys: Input,
	options: SecretSpecInfisicalOptions & { readonly name?: string | undefined }
): SecretSpec<NormalizeSecretShape<Input>, true>
export function defineSecretSpec<const Input extends SecretKeysInput>(
	keys: Input,
	options?: { readonly name?: string | undefined }
): SecretSpec<NormalizeSecretShape<Input>, false>
export function defineSecretSpec<const Input extends SecretKeysInput>(
	keys: Input,
	options?: PartialInfisicalOptions & { readonly name?: string | undefined }
): SecretSpec<NormalizeSecretShape<Input>, boolean> {
	return createSpecObject(
		normalizeSecretShape(keys),
		options ? buildInfisicalSpec(options, true) : undefined,
		options?.name
	)
}

export function isKeyRequiredInEnvironment(
	descriptor: SecretDescriptor<unknown, boolean>,
	environment: string
): boolean {
	return (
		descriptor.kind === 'required' ||
		(descriptor.kind === 'requiredIn' &&
			(descriptor.requiredIn?.includes(environment as SecretEnvironment) ??
				false))
	)
}

export function isKeyInInfisicalForEnvironment(
	descriptor: SecretDescriptor<unknown, boolean>,
	environment: string
): boolean {
	return descriptor.infisical === true
		? true
		: descriptor.infisical === false
			? false
			: descriptor.infisical.includes(environment as SecretEnvironment)
}

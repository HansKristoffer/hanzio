import type { z } from 'zod'
import { type RegistryBranches, zRegistryUnion } from './registry'

type ErrorDetailSchemas<S> = { readonly [K in keyof S]: z.ZodType }

export type CatalogError<S extends ErrorDetailSchemas<S>> = {
	[K in keyof S & string]: {
		readonly code: K
		readonly details: z.output<S[K]>
	}
}[keyof S & string]

export type CatalogErrorOf<
	S extends ErrorDetailSchemas<S>,
	K extends keyof S & string
> = {
	readonly code: K
	readonly details: z.output<S[K]>
}

/**
 * Structural correlated error catalog (`code -> details` schema). Encapsulates the single
 * internal correlated cast once and derives the wire Zod union via `zRegistryUnion`.
 * Messages, i18n keys, and extra fields compose on top per engine.
 */
export function defineErrorCatalog<const S extends ErrorDetailSchemas<S>>(
	detailSchemas: S
): {
	readonly detailSchemas: Readonly<S>
	readonly codes: readonly (keyof S & string)[]
	readonly schema: z.ZodDiscriminatedUnion<
		readonly RegistryBranches<
			S,
			'code',
			'details',
			undefined,
			Record<never, never>
		>[],
		'code'
	>
	readonly make: <K extends keyof S & string>(
		code: K,
		details: z.output<S[K]>
	) => CatalogErrorOf<S, K>
} {
	const frozenSchemas = Object.freeze({ ...detailSchemas }) as Readonly<S>
	const codes = Object.freeze(Object.keys(frozenSchemas)) as readonly (keyof S &
		string)[]
	const schema = zRegistryUnion(frozenSchemas, {
		discriminator: 'code',
		as: 'details'
	}) as z.ZodDiscriminatedUnion<
		readonly RegistryBranches<
			S,
			'code',
			'details',
			undefined,
			Record<never, never>
		>[],
		'code'
	>

	const make = <K extends keyof S & string>(
		code: K,
		details: z.output<S[K]>
	): CatalogErrorOf<S, K> => {
		if (!Object.hasOwn(frozenSchemas, code)) {
			throw new Error(`Unknown error catalog code: "${String(code)}"`)
		}
		return { code, details }
	}

	return {
		detailSchemas: frozenSchemas,
		codes,
		schema,
		make
	}
}

export type SafeZodIssue = {
	readonly path: readonly PropertyKey[]
	readonly pathString: string
	readonly code: z.core.$ZodIssue['code']
}

function formatSafePath(path: readonly PropertyKey[]): string {
	return path
		.map((segment) =>
			typeof segment === 'symbol' ? segment.toString() : String(segment)
		)
		.join('.')
}

/** Extracts issue paths (stringifying symbols in `pathString`) and Zod codes without reading `input` or raw message text. */
export function safeZodIssues(error: z.ZodError): SafeZodIssue[] {
	return error.issues.map((issue) => ({
		path: [...issue.path],
		pathString: formatSafePath(issue.path),
		code: issue.code
	}))
}

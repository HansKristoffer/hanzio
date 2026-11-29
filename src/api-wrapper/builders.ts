import { type z, ZodError } from 'zod'
import { buildQueryString } from '../url'
import {
	type ConfigError,
	RequestValidationError,
	type RequestValidationTarget
} from './errors'
import { normalizeHeaders } from './headers'
import type {
	ApiErrorContext,
	BaseApiUrl,
	PathParams,
	QueryParams
} from './shared'
import type { ApiEndpoint } from './types'

type ErrorContextFactory = (over?: Partial<ApiErrorContext>) => ApiErrorContext
type MaybePromise<T> = T | Promise<T>

function isPromiseLike<T>(value: MaybePromise<T>): value is Promise<T> {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as PromiseLike<T>).then === 'function'
	)
}

function isZodAsyncError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.constructor?.name === '$ZodAsyncError' ||
			error.message.includes('parseAsync'))
	)
}

export type BuildUrlOptions = {
	endpoint: ApiEndpoint
	params: PathParams | undefined
	queryParams: QueryParams
	baseApiUrls: Record<string, BaseApiUrl>
	defaultBaseApiUrl: string | undefined
	url: string | undefined
	doNotEncodeQueryParams?: boolean
	configError: (msg: string) => ConfigError
}

export function buildUrl(options: BuildUrlOptions) {
	const {
		endpoint,
		params,
		queryParams,
		baseApiUrls,
		defaultBaseApiUrl,
		url,
		doNotEncodeQueryParams,
		configError
	} = options

	let finalUrl: string
	if (url) {
		finalUrl = replaceUrlPathParams(url, params, configError)
	} else {
		const defaultBaseUrl = defaultBaseApiUrl ?? Object.keys(baseApiUrls)[0]
		if (!defaultBaseUrl) {
			throw configError('At least one base API URL is required')
		}

		const baseUrlKey = endpoint.baseApiUrl ?? defaultBaseUrl
		const configBaseUrl = baseApiUrls[baseUrlKey]
		if (!configBaseUrl) {
			throw configError(`Unknown base API URL: ${baseUrlKey}`)
		}

		const baseUrl =
			typeof configBaseUrl === 'function' ? configBaseUrl() : configBaseUrl
		const path =
			typeof endpoint.path === 'function'
				? endpoint.path(baseUrl)
				: endpoint.path
		// Substitute endpoint parameters without interpreting a port or IPv6 host as one.
		finalUrl = joinUrlPath(
			baseUrl,
			replacePathParams(path, params, configError)
		)
	}

	const queryString = buildQueryString(queryParams, {
		encode: !doNotEncodeQueryParams
	})
	const sep = finalUrl.includes('?') ? '&' : '?'
	return {
		finalUrl,
		fullUrl: queryString ? `${finalUrl}${sep}${queryString}` : finalUrl
	}
}

/**
 * Parses one part of a request synchronously on the fast path, falling back to
 * `parseAsync` only when the schema uses async refinements/transforms. A Zod
 * failure becomes a RequestValidationError naming the part.
 */
function parseRequestPart<T>(
	schema: z.ZodType,
	value: unknown,
	target: RequestValidationTarget,
	ctx: ErrorContextFactory
): MaybePromise<T> {
	try {
		return schema.parse(value) as T
	} catch (error) {
		if (isZodAsyncError(error)) {
			return schema.parseAsync(value).then(
				(data) => data as T,
				(asyncError: unknown) => {
					if (asyncError instanceof ZodError) {
						throw new RequestValidationError(asyncError, target, value, ctx())
					}
					throw asyncError
				}
			)
		}
		if (error instanceof ZodError) {
			throw new RequestValidationError(error, target, value, ctx())
		}
		throw error
	}
}

/**
 * Parses an object-shaped request part (`query` / `headers`) that may be
 * omitted when all its fields are optional or defaulted: tries `undefined`
 * first (for `.optional()` outer schemas), then `{}` so `.default()` runs.
 */
function parseOptionalObjectPart<T extends Record<string, unknown>>(
	schema: z.ZodType,
	value: unknown,
	target: RequestValidationTarget,
	ctx: ErrorContextFactory
): MaybePromise<T> {
	if (value !== undefined) {
		return parseRequestPart<T>(schema, value, target, ctx)
	}
	try {
		const undefResult = schema.safeParse(undefined)
		if (undefResult.success) {
			return (undefResult.data ?? {}) as T
		}
		const emptyResult = schema.safeParse({})
		if (emptyResult.success) {
			return (emptyResult.data ?? {}) as T
		}
		throw new RequestValidationError(emptyResult.error, target, {}, ctx())
	} catch (error) {
		if (!isZodAsyncError(error)) throw error
		return (async () => {
			const undefResult = await schema.safeParseAsync(undefined)
			if (undefResult.success) {
				return (undefResult.data ?? {}) as T
			}
			const emptyResult = await schema.safeParseAsync({})
			if (emptyResult.success) {
				return (emptyResult.data ?? {}) as T
			}
			throw new RequestValidationError(emptyResult.error, target, {}, ctx())
		})()
	}
}

export function buildPathParams(
	endpoint: ApiEndpoint,
	params: PathParams | undefined,
	ctx: ErrorContextFactory
): MaybePromise<PathParams | undefined> {
	if (!endpoint.reqParamsSchema) return params

	return parseRequestPart<PathParams>(
		endpoint.reqParamsSchema,
		params,
		'params',
		ctx
	)
}

export function buildQueryParams(
	endpoint: ApiEndpoint,
	query: QueryParams | undefined,
	ctx: ErrorContextFactory
): MaybePromise<QueryParams> {
	const defaultParams = endpoint.reqDefaultQueryParams ?? {}
	if (!endpoint.reqQuerySchema) {
		return { ...defaultParams, ...(query ?? {}) }
	}
	const parsed = parseOptionalObjectPart<QueryParams>(
		endpoint.reqQuerySchema,
		query,
		'query',
		ctx
	)
	if (isPromiseLike(parsed)) {
		return parsed.then((q) => ({ ...defaultParams, ...q }))
	}
	return { ...defaultParams, ...parsed }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false
	}
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function formatParsedBody(endpoint: ApiEndpoint, parsedBody: unknown): unknown {
	if (parsedBody === undefined || parsedBody === null) return parsedBody

	if (endpoint.reqBodyFormat === 'form-data') {
		if (parsedBody instanceof FormData) return parsedBody
		if (!isPlainRecord(parsedBody)) return parsedBody
		const formData = new FormData()
		for (const [key, value] of Object.entries(parsedBody)) {
			if (value == null) continue
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item == null) continue
					formData.append(key, item instanceof Blob ? item : String(item))
				}
			} else {
				formData.set(key, value instanceof Blob ? value : String(value))
			}
		}
		return formData
	}

	if (endpoint.reqBodyFormat === 'urlencoded') {
		if (parsedBody instanceof URLSearchParams) return parsedBody
		if (!isPlainRecord(parsedBody)) return parsedBody
		const params = new URLSearchParams()
		for (const [key, value] of Object.entries(parsedBody)) {
			if (value == null) continue
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item == null) continue
					params.append(key, String(item))
				}
			} else {
				params.append(key, String(value))
			}
		}
		return params
	}

	return parsedBody
}

export function buildRequestBody(
	endpoint: ApiEndpoint,
	body: unknown,
	ctx: ErrorContextFactory
): MaybePromise<unknown> {
	if (!endpoint.reqBodySchema) {
		return formatParsedBody(endpoint, body)
	}
	const parsed = parseRequestPart<unknown>(
		endpoint.reqBodySchema,
		body,
		'body',
		ctx
	)
	if (isPromiseLike(parsed)) {
		return parsed.then((data) => formatParsedBody(endpoint, data))
	}
	return formatParsedBody(endpoint, parsed)
}

export function buildHeaders(
	endpoint: ApiEndpoint,
	headers: Record<string, string> | undefined,
	defaultHeaders: Record<string, string>,
	ctx: ErrorContextFactory
): MaybePromise<Record<string, string>> {
	const contentType =
		endpoint.reqBodyFormat === 'json'
			? 'application/json'
			: endpoint.reqBodyFormat === 'urlencoded'
				? 'application/x-www-form-urlencoded'
				: undefined

	const merge = (parsedHeaders: Record<string, string>) =>
		normalizeHeaders({
			...defaultHeaders,
			...(contentType && { 'Content-Type': contentType }),
			...endpoint.defaultHeaders,
			...parsedHeaders
		})

	if (!endpoint.reqHeadersSchema) {
		return merge(headers ?? {})
	}

	const parsed = parseOptionalObjectPart<Record<string, string>>(
		endpoint.reqHeadersSchema,
		headers,
		'headers',
		ctx
	)
	if (isPromiseLike(parsed)) {
		return parsed.then(merge)
	}
	return merge(parsed)
}

/** Joins with exactly one `/`; empty paths and query-only paths are appended as-is. */
function joinUrlPath(base: string, path: string): string {
	if (!path || path.startsWith('?')) return `${base}${path}`
	return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

/** Substitutes `:params` in the path of a full URL only, so ports are left alone. */
function replaceUrlPathParams(
	url: string,
	params: PathParams | undefined,
	configError: (msg: string) => ConfigError
): string {
	const origin = url.match(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i)?.[0] ?? ''
	const rest = url.slice(origin.length)
	const suffixIndex = rest.search(/[?#]/)
	const path = suffixIndex === -1 ? rest : rest.slice(0, suffixIndex)
	return `${origin}${replacePathParams(path, params, configError)}${rest.slice(path.length)}`
}

function replacePathParams(
	path: string,
	params: PathParams | undefined,
	configError: (msg: string) => ConfigError
): string {
	return path.replace(/:([A-Za-z_]\w*)/g, (_, key: string) => {
		const value = params?.[key]
		if (value === undefined) {
			throw configError(`Missing required path parameter: ${key}`)
		}
		return encodeURIComponent(String(value))
	})
}

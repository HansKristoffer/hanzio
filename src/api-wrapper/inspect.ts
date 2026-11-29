import { ApiError, HttpResponseError, ResponseValidationError } from './errors'
import { getHeader } from './headers'
import {
	formatStringLiteral,
	type InferZodSchemaOptions,
	inferZodSchemaFromSamples,
	isPlainObject
} from './infer-schema'
import { redactHeaders, redactUrl, redactValue } from './redaction'
import {
	buildReport,
	formatErrorHint,
	type ReportEntry,
	trimFixture
} from './report'
import type {
	ApiMiddleware,
	ApiMiddlewareContext,
	HttpMethod,
	RequestBodyFormat,
	ResponseFormat
} from './types'
import { tryParseJson } from './zod-issues'

export type InspectRecord = {
	client?: string
	endpoint: string
	method: HttpMethod
	/** Redacted URL (sensitive query params scrubbed). */
	url: string
	status?: number
	contentType?: string
	elapsedMs: number
	retryCount?: number
	/** Redacted curl command reproducing the request when `curl: true`. */
	curl?: string
	/** Raw parsed/unwrapped response before `resSchema` stripped unknown keys. */
	rawResponse?: unknown
	/** Redacted response headers (lowercase keys), when a response arrived. */
	responseHeaders?: Record<string, string>
	/** Keys present in the raw response that were stripped by `resSchema`. */
	unmodeledKeys: string[]
	error?: unknown
}

export type InspectMiddlewareOptions = {
	/**
	 * Called after each request with a summary line and the structured record.
	 * Defaults to `console.debug`; pass `false` to disable console output.
	 */
	log?: ((message: string, record: InspectRecord) => void) | false
	/** Include a redacted `curl` command on each record and log line (default: `false`). */
	curl?: boolean
	/** Maximum raw response samples kept per endpoint for `suggestSchema` (default: `20`). */
	maxSamplesPerEndpoint?: number
	/** Include stripped/unmodeled keys in the log summary (default: `true`). */
	warnUnmodeledKeys?: boolean
}

export type ApiInspector = ApiMiddleware & {
	/** Every observed request in order. */
	readonly records: readonly InspectRecord[]
	/** Recorded raw response payloads for an endpoint (including validation failures). */
	samples(endpoint: string): unknown[]
	/** Merged Zod schema source code for one endpoint's recorded responses. */
	suggestSchema(endpoint: string, options?: InferZodSchemaOptions): string
	/** Merged Zod schema source code for every endpoint with recorded responses. */
	suggestAllSchemas(options?: InferZodSchemaOptions): Record<string, string>
	/**
	 * Paste-ready `defineEndpoint({ ... })` stub built from the observed method,
	 * path, query params, request body, format, and response payloads.
	 */
	suggestEndpoint(endpoint: string, options?: InferZodSchemaOptions): string
	/**
	 * A compact, redacted summary per endpoint for pasting into an agent's
	 * context: statuses, notable response headers, envelope and pagination
	 * hints, failures, and a `defineEndpoint` stub with field hints.
	 */
	report(endpoint?: string): string
	/**
	 * The first recorded response with secrets redacted and arrays trimmed to
	 * two items, for `jsonResponse(...)` test fixtures. Other personal data is
	 * kept, so anonymize it before committing.
	 */
	suggestFixture(endpoint: string): unknown
	/** Clear all recorded calls and samples. */
	clear(): void
}

const MAX_ARRAY_DIFF_ITEMS = 25

function findUnmodeledKeys(raw: unknown, parsed: unknown): string[] {
	if (raw === parsed) return []
	const found = new Set<string>()
	collectUnmodeledKeys(raw, parsed, '', found, new WeakSet())
	return [...found].sort()
}

function collectUnmodeledKeys(
	raw: unknown,
	parsed: unknown,
	prefix: string,
	found: Set<string>,
	seen: WeakSet<object>
): void {
	if (raw === parsed || raw === null || parsed === null) return
	if (typeof raw !== 'object' || typeof parsed !== 'object') return
	if (seen.has(raw)) return
	seen.add(raw)

	if (Array.isArray(raw) && Array.isArray(parsed)) {
		const count = Math.min(raw.length, parsed.length, MAX_ARRAY_DIFF_ITEMS)
		const arrayPrefix = prefix ? `${prefix}[]` : '[]'
		for (let i = 0; i < count; i++) {
			collectUnmodeledKeys(raw[i], parsed[i], arrayPrefix, found, seen)
		}
		return
	}

	if (!isPlainObject(raw) || !isPlainObject(parsed)) return

	for (const [key, rawValue] of Object.entries(raw)) {
		const path = prefix ? `${prefix}.${key}` : key
		if (!Object.hasOwn(parsed, key)) {
			found.add(path)
		} else {
			collectUnmodeledKeys(rawValue, parsed[key], path, found, seen)
		}
	}
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`
}

function buildRedactedCurl(context: ApiMiddlewareContext): string {
	const parts: string[] = ['curl']
	if (context.method !== 'GET') {
		parts.push('-X', context.method)
	}
	const headers = redactHeaders(context.headers) ?? {}
	for (const [key, value] of Object.entries(headers)) {
		parts.push('-H', shellQuote(`${key}: ${value}`))
	}
	if (context.body !== undefined && context.body !== null) {
		const safeBody = redactValue(context.body)
		if (safeBody instanceof URLSearchParams) {
			parts.push('-d', shellQuote(safeBody.toString()))
		} else if (
			typeof FormData !== 'undefined' &&
			safeBody instanceof FormData
		) {
			safeBody.forEach((val, key) => {
				const rendered = val instanceof Blob ? '<blob>' : String(val)
				parts.push('-F', shellQuote(`${key}=${rendered}`))
			})
		} else if (typeof safeBody === 'string') {
			parts.push('-d', shellQuote(safeBody))
		} else {
			try {
				const json = JSON.stringify(safeBody)
				if (json !== undefined) parts.push('-d', shellQuote(json))
			} catch {
				// Non-serializable body (e.g. binary stream) omitted from curl output.
			}
		}
	}
	parts.push(shellQuote(redactUrl(context.url)))
	return parts.join(' ')
}

type QueryValue = string | number | boolean

// The URL only holds strings; read back what the caller most likely passed,
// since the wrapper serializes numbers and booleans itself. Leading zeros stay strings.
function queryValue(value: string): QueryValue {
	if (value === 'true') return true
	if (value === 'false') return false
	if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(value)) return Number(value)
	return value
}

function parseQuerySample(
	url: string
): Record<string, QueryValue | QueryValue[]> | undefined {
	try {
		const params = new URL(url).searchParams
		const out: Record<string, QueryValue | QueryValue[]> = {}
		let hasAny = false
		for (const [key, raw] of params.entries()) {
			hasAny = true
			const value = queryValue(raw)
			const existing = out[key]
			if (existing === undefined) {
				out[key] = value
			} else if (Array.isArray(existing)) {
				existing.push(value)
			} else {
				out[key] = [existing, value]
			}
		}
		return hasAny ? out : undefined
	} catch {
		return undefined
	}
}

function extractBodySample(body: unknown):
	| {
			sample: unknown
			format?: RequestBodyFormat
	  }
	| undefined {
	if (body === undefined || body === null) return undefined
	const safe = redactValue(body)
	if (safe instanceof URLSearchParams) {
		const out: Record<string, string | string[]> = {}
		for (const [k, v] of safe.entries()) {
			const existing = out[k]
			if (existing === undefined) out[k] = v
			else if (Array.isArray(existing)) existing.push(v)
			else out[k] = [existing, v]
		}
		return { sample: out, format: 'urlencoded' }
	}
	if (typeof FormData !== 'undefined' && safe instanceof FormData) {
		const out: Record<string, unknown> = {}
		safe.forEach((v, k) => {
			out[k] = v
		})
		return { sample: out, format: 'form-data' }
	}
	return { sample: safe }
}

function indentBlock(code: string, prefix: string): string {
	return code
		.split('\n')
		.map((line, idx) => (idx === 0 ? line : `${prefix}${line}`))
		.join('\n')
}

function fallbackPathFromUrl(url: string): string {
	try {
		return new URL(url).pathname
	} catch {
		return '/'
	}
}

type EndpointObservation = {
	method: HttpMethod
	path: string
	querySamples: Record<string, QueryValue | QueryValue[]>[]
	bodySamples: unknown[]
	reqBodyFormat?: RequestBodyFormat
	responseFormat?: ResponseFormat
	sawNoContent: boolean
}

/**
 * Development middleware for exploring and building wrappers around poorly
 * documented APIs. Records redacted requests and raw responses, flags extra
 * keys stripped by `resSchema`, and generates merged Zod schemas or
 * `defineEndpoint` stubs from live responses.
 *
 * @example
 * const inspector = inspectMiddleware({ curl: true })
 * const api = createApiClient({ baseUrl: 'https://api.example.com', use: [inspector], endpoints })
 * await api.ordersList()
 * console.log(inspector.suggestEndpoint('ordersList'))
 */
export function inspectMiddleware(
	options: InspectMiddlewareOptions = {}
): ApiInspector {
	const {
		log = (message: string) => console.debug(message),
		curl = false,
		maxSamplesPerEndpoint = 20,
		warnUnmodeledKeys = true
	} = options

	const records: InspectRecord[] = []
	const samplesByEndpoint = new Map<string, unknown[]>()
	const observations = new Map<string, EndpointObservation>()

	const recordSample = (endpoint: string, value: unknown) => {
		if (value === undefined) return
		let list = samplesByEndpoint.get(endpoint)
		if (!list) {
			list = []
			samplesByEndpoint.set(endpoint, list)
		}
		if (list.length < maxSamplesPerEndpoint) {
			list.push(value)
		}
	}

	const observeRequest = (
		context: ApiMiddlewareContext,
		safeUrl: string
	): EndpointObservation => {
		let obs = observations.get(context.endpoint)
		if (!obs) {
			obs = {
				method: context.method,
				path: context.path ?? fallbackPathFromUrl(safeUrl),
				querySamples: [],
				bodySamples: [],
				sawNoContent: false
			}
			observations.set(context.endpoint, obs)
		}
		const querySample = parseQuerySample(safeUrl)
		if (querySample && obs.querySamples.length < maxSamplesPerEndpoint) {
			obs.querySamples.push(querySample)
		}
		const bodyInfo = extractBodySample(context.body)
		if (bodyInfo) {
			if (bodyInfo.format) obs.reqBodyFormat = bodyInfo.format
			if (obs.bodySamples.length < maxSamplesPerEndpoint) {
				obs.bodySamples.push(bodyInfo.sample)
			}
		}
		return obs
	}

	const labelOf = (context: ApiMiddlewareContext) =>
		context.client ? `${context.client}.${context.endpoint}` : context.endpoint

	const routeOf = (endpoint: string) => {
		const obs = observations.get(endpoint)
		return obs && `${obs.method} ${obs.path}`
	}

	const suggestEndpoint = (
		endpoint: string,
		opts?: InferZodSchemaOptions
	): string => {
		const indent = opts?.indent ?? '\t'
		const obs = observations.get(endpoint)
		const resSamples = samplesByEndpoint.get(endpoint) ?? []
		const method = obs?.method ?? 'GET'
		const path = obs?.path ?? '/'

		const lines: string[] = [
			`${indent}method: ${formatStringLiteral(method)},`,
			`${indent}path: ${formatStringLiteral(path)},`
		]
		if (obs?.reqBodyFormat) {
			lines.push(
				`${indent}reqBodyFormat: ${formatStringLiteral(obs.reqBodyFormat)},`
			)
		}
		if (obs && obs.querySamples.length > 0) {
			const querySchema = inferZodSchemaFromSamples(obs.querySamples, opts)
			lines.push(
				`${indent}reqQuerySchema: ${indentBlock(querySchema, indent)},`
			)
		}
		if (
			obs &&
			obs.bodySamples.length > 0 &&
			method !== 'GET' &&
			method !== 'HEAD'
		) {
			const bodySchema = inferZodSchemaFromSamples(obs.bodySamples, opts)
			lines.push(`${indent}reqBodySchema: ${indentBlock(bodySchema, indent)},`)
		}
		if (obs?.responseFormat) {
			lines.push(
				`${indent}responseFormat: ${formatStringLiteral(obs.responseFormat)},`
			)
		}
		const resSchema =
			resSamples.length === 0 && obs?.sawNoContent
				? 'z.undefined()'
				: inferZodSchemaFromSamples(resSamples, opts)
		lines.push(`${indent}resSchema: ${indentBlock(resSchema, indent)}`)

		const varName = /^[A-Za-z_$][\w$]*$/.test(endpoint) ? endpoint : 'endpoint'
		return `export const ${varName} = defineEndpoint({\n${lines.join('\n')}\n})`
	}

	const middleware: ApiMiddleware = async (context, next) => {
		const startedAt = Date.now()
		const safeUrl = redactUrl(context.url)

		try {
			const result = await next()
			const obs = observeRequest(context, safeUrl)
			const curlCmd = curl ? buildRedactedCurl(context) : undefined
			const rawResponse =
				'rawResponse' in context ? context.rawResponse : result.data

			if (result.httpStatus === 204 || result.httpStatus === 205) {
				obs.sawNoContent = true
			}
			if (typeof Blob !== 'undefined' && rawResponse instanceof Blob) {
				obs.responseFormat = 'blob'
			} else if (
				rawResponse instanceof ArrayBuffer ||
				ArrayBuffer.isView(rawResponse)
			) {
				obs.responseFormat = 'arrayBuffer'
			}
			recordSample(context.endpoint, rawResponse)

			const unmodeledKeys = findUnmodeledKeys(rawResponse, result.data)
			const contentType = getHeader(result.headers, 'content-type')

			const record: InspectRecord = {
				client: context.client,
				endpoint: context.endpoint,
				method: context.method,
				url: safeUrl,
				status: result.httpStatus,
				contentType,
				elapsedMs: Date.now() - startedAt,
				retryCount: result.retryCount,
				curl: curlCmd,
				rawResponse,
				responseHeaders: redactHeaders(result.headers),
				unmodeledKeys
			}
			records.push(record)

			if (log) {
				const extra =
					warnUnmodeledKeys && unmodeledKeys.length > 0
						? ` · unmodeled keys: ${unmodeledKeys.join(', ')}`
						: ''
				const curlLine = curlCmd ? `\n  ${curlCmd}` : ''
				log(
					`[inspect] ${labelOf(context)} ${result.httpStatus} ${context.method} ${safeUrl} (${record.elapsedMs}ms)${extra}${curlLine}`,
					record
				)
			}

			return result
		} catch (error) {
			const obs = observeRequest(context, safeUrl)
			const curlCmd = curl ? buildRedactedCurl(context) : undefined
			let rawResponse: unknown
			let status: number | undefined
			let contentType: string | undefined
			let responseHeaders: Record<string, string> | undefined

			if (error instanceof ResponseValidationError) {
				rawResponse = error.rawResponse
				status = error.status
				contentType = error.contentType
				responseHeaders = error.responseHeaders
				if (!error.invalidJson) {
					if (typeof rawResponse === 'string') {
						const parsed = tryParseJson(rawResponse.trim())
						if (parsed !== undefined) {
							obs.responseFormat = 'json'
							recordSample(context.endpoint, parsed)
						} else {
							recordSample(context.endpoint, rawResponse)
						}
					} else {
						recordSample(context.endpoint, rawResponse)
					}
				}
			} else if (error instanceof HttpResponseError) {
				status = error.status
				contentType = error.contentType
				responseHeaders = error.responseHeaders
			}

			const record: InspectRecord = {
				client: context.client,
				endpoint: context.endpoint,
				method: context.method,
				url: safeUrl,
				status,
				contentType,
				elapsedMs: Date.now() - startedAt,
				curl: curlCmd,
				rawResponse,
				responseHeaders: redactHeaders(responseHeaders),
				unmodeledKeys: [],
				error
			}
			records.push(record)

			if (log) {
				const tag =
					error instanceof ApiError
						? status !== undefined
							? `${error.category} / HTTP ${status}`
							: error.category
						: 'error'
				const hint = formatErrorHint(error)
				const curlLine = curlCmd ? `\n  ${curlCmd}` : ''
				log(
					`[inspect] ${labelOf(context)} FAILED (${tag}) ${context.method} ${safeUrl} (${record.elapsedMs}ms)${hint}${curlLine}`,
					record
				)
			}

			throw error
		}
	}

	return Object.assign(middleware, {
		records,
		samples(endpoint: string): unknown[] {
			return [...(samplesByEndpoint.get(endpoint) ?? [])]
		},
		suggestSchema(endpoint: string, opts?: InferZodSchemaOptions): string {
			return inferZodSchemaFromSamples(
				samplesByEndpoint.get(endpoint) ?? [],
				opts
			)
		},
		suggestAllSchemas(opts?: InferZodSchemaOptions): Record<string, string> {
			const out: Record<string, string> = {}
			for (const [endpoint, samples] of samplesByEndpoint) {
				out[endpoint] = inferZodSchemaFromSamples(samples, opts)
			}
			return out
		},
		suggestEndpoint,
		report(endpoint?: string): string {
			const names = endpoint ? [endpoint] : [...observations.keys()]
			const entries: ReportEntry[] = names.map((name) => ({
				endpoint: name,
				route: routeOf(name),
				records: records.filter((record) => record.endpoint === name),
				samples: samplesByEndpoint.get(name) ?? [],
				stub: suggestEndpoint(name, { comments: true })
			}))
			return buildReport(entries)
		},
		suggestFixture(endpoint: string): unknown {
			const first = samplesByEndpoint.get(endpoint)?.[0]
			return first === undefined ? undefined : trimFixture(redactValue(first))
		},
		clear(): void {
			records.length = 0
			samplesByEndpoint.clear()
			observations.clear()
		}
	})
}

import { z } from 'zod'
import { createApiClient } from './create-client'
import { ApiError } from './errors'
import {
	type ApiInspector,
	type InspectMiddlewareOptions,
	inspectMiddleware
} from './inspect'
import type { HttpMethod, PathParams, QueryParams } from './shared'
import type {
	ApiEndpoint,
	ApiWrapperResponse,
	DefaultHeaders,
	FetchLike,
	ResponseFormat
} from './types'

export type ApiProbeOptions = {
	baseUrl: string
	/** Sent with every request, e.g. `{ Authorization: 'Bearer …' }`. */
	headers?: DefaultHeaders
	/**
	 * Allow `POST`, `PUT`, `PATCH` and `DELETE`. Off by default so exploring a
	 * live API cannot change its data.
	 */
	allowMutations?: boolean
	fetch?: FetchLike
	timeoutMs?: number
	responseFormat?: ResponseFormat
	/** Per-request log line; see `inspectMiddleware` (default: `console.debug`). */
	log?: InspectMiddlewareOptions['log']
	/** Add a redacted curl command to each log line (default: `false`). */
	curl?: boolean
}

export type ProbeRequestOptions = {
	/** Values for `:params` in the path template. */
	params?: PathParams
	query?: QueryParams
	body?: unknown
	headers?: Record<string, string>
	/** Endpoint name used in the report and stub (default: derived, e.g. `ordersList`). */
	name?: string
}

export type ProbeResult =
	| {
			ok: true
			endpoint: string
			status: number
			headers: Record<string, string>
			data: unknown
	  }
	| { ok: false; endpoint: string; status?: number; error: ApiError }

export type ApiProbe = {
	get(path: string, options?: ProbeRequestOptions): Promise<ProbeResult>
	request(
		method: HttpMethod,
		path: string,
		options?: ProbeRequestOptions
	): Promise<ProbeResult>
	/** Redacted summary and `defineEndpoint` stub per probed route. */
	report(endpoint?: string): string
	/** Recorded calls, samples, stubs and fixtures. */
	readonly inspector: ApiInspector
}

const READ_METHODS: ReadonlySet<HttpMethod> = new Set([
	'GET',
	'HEAD',
	'OPTIONS'
])

const VERB_SUFFIX: Record<HttpMethod, string> = {
	GET: 'List',
	HEAD: 'Head',
	OPTIONS: 'Options',
	POST: 'Create',
	PUT: 'Update',
	PATCH: 'Update',
	DELETE: 'Delete'
}

/** `GET /v1/line-items/:id` → `lineItemsGet`, following the endpoint file naming. */
export function endpointNameFor(method: HttpMethod, path: string): string {
	const segments = path.split('/').filter(Boolean)
	const words = segments
		.filter(
			(segment) =>
				!segment.startsWith(':') &&
				!/^v\d+$/i.test(segment) &&
				segment.toLowerCase() !== 'api'
		)
		.flatMap((segment) => segment.split(/[^A-Za-z0-9]+/).filter(Boolean))
	const base =
		words
			.map((word, index) =>
				index === 0
					? word[0]!.toLowerCase() + word.slice(1)
					: word[0]!.toUpperCase() + word.slice(1)
			)
			.join('') || 'root'
	const suffix =
		method === 'GET' && segments.at(-1)?.startsWith(':')
			? 'Get'
			: VERB_SUFFIX[method]
	const name = `${base}${suffix}`
	return /^[A-Za-z_$]/.test(name) ? name : `_${name}`
}

function splitInlineQuery(path: string): {
	path: string
	query: Record<string, string>
} {
	const index = path.indexOf('?')
	if (index === -1) return { path, query: {} }
	return {
		path: path.slice(0, index),
		query: Object.fromEntries(new URLSearchParams(path.slice(index + 1)))
	}
}

type ProbeCall = (input: {
	reqParams?: PathParams
	reqQuery?: QueryParams
	reqBody?: unknown
	reqHeaders?: Record<string, string>
}) => Promise<ApiWrapperResponse<unknown>>

/**
 * Read-only explorer for undocumented APIs: call routes by path without
 * writing endpoints first, then print `probe.report()` for paste-ready
 * `defineEndpoint` stubs. Refuses writes unless `allowMutations: true`.
 *
 * @example
 * const probe = createApiProbe({ baseUrl: 'https://api.vendor.example', headers: { Authorization: `Bearer ${token}` } })
 * await probe.get('/orders', { query: { limit: 5 } })
 * await probe.get('/orders/:id', { params: { id: 'ord_123' } })
 * console.log(probe.report())
 */
export function createApiProbe(options: ApiProbeOptions): ApiProbe {
	const inspector = inspectMiddleware({ log: options.log, curl: options.curl })
	const routes = new Map<string, { name: string; call: ProbeCall }>()
	const names = new Set<string>()

	const routeFor = (method: HttpMethod, path: string, name?: string) => {
		const key = `${method} ${path}`
		const existing = routes.get(key)
		if (existing) return existing

		let endpointName = name ?? endpointNameFor(method, path)
		if (name !== undefined && names.has(name)) {
			throw new Error(
				`createApiProbe: name "${name}" is already used by another route`
			)
		}
		for (let n = 2; names.has(endpointName); n++) {
			endpointName = `${endpointNameFor(method, path)}${n}`
		}

		const endpoint: ApiEndpoint = { method, path, resSchema: z.unknown() }
		const client = createApiClient({
			baseUrl: options.baseUrl,
			defaultHeaders: options.headers,
			fetch: options.fetch,
			timeoutMs: options.timeoutMs,
			responseFormat: options.responseFormat,
			retries: 0,
			use: [inspector],
			endpoints: { [endpointName]: endpoint }
		})
		const call = client[endpointName] as unknown as ProbeCall
		const route = { name: endpointName, call }
		routes.set(key, route)
		names.add(endpointName)
		return route
	}

	const request = async (
		method: HttpMethod,
		rawPath: string,
		requestOptions: ProbeRequestOptions = {}
	): Promise<ProbeResult> => {
		if (!READ_METHODS.has(method) && !options.allowMutations) {
			throw new Error(
				`createApiProbe refused ${method} ${rawPath}: probes are read-only. Pass allowMutations: true to send writes to the live API.`
			)
		}
		if (READ_METHODS.has(method) && requestOptions.body !== undefined) {
			throw new Error(`createApiProbe: ${method} ${rawPath} cannot send a body`)
		}
		const { path, query } = splitInlineQuery(rawPath)
		const route = routeFor(method, path, requestOptions.name)
		const reqQuery = { ...query, ...requestOptions.query }
		try {
			const result = await route.call({
				reqParams: requestOptions.params,
				reqQuery: Object.keys(reqQuery).length > 0 ? reqQuery : undefined,
				reqBody: requestOptions.body,
				reqHeaders: requestOptions.headers
			})
			return {
				ok: true,
				endpoint: route.name,
				status: result.httpStatus,
				headers: result.headers,
				data: result.data
			}
		} catch (error) {
			if (!(error instanceof ApiError)) throw error
			const status =
				'status' in error && typeof error.status === 'number'
					? error.status
					: undefined
			return { ok: false, endpoint: route.name, status, error }
		}
	}

	return {
		inspector,
		request,
		get: (path, requestOptions) => request('GET', path, requestOptions),
		report: (endpoint) => inspector.report(endpoint)
	}
}

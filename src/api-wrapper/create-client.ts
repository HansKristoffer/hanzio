import type { z } from 'zod'
import { anySignal, err, exponentialBackoff, ok, raceAbort } from '../promise'
import { createActionCache, makeDefineAction } from './actions-impl'
import {
	buildHeaders,
	buildPathParams,
	buildQueryParams,
	buildRequestBody,
	buildUrl
} from './builders'
import { redactApiError, reportApiError } from './error-reporting'
import {
	ActionError,
	type ApiClientError,
	ApiError,
	ApiResponseError,
	ConfigError,
	RequestAbortedError,
	RequestTimeoutError,
	RequestValidationError
} from './errors'
import { normalizeHeaders } from './headers'
import type {
	ApiErrorContext,
	BaseApiUrl,
	PathParams,
	QueryParams,
	RequestMeta
} from './shared'
import { calculateSizeInMb } from './size'
import {
	defaultShouldRetry,
	makeRequestWithRetry,
	type RequestConfig,
	type RequestDeadline,
	validateAndTransformResponse
} from './transport'
import type {
	ActionCache,
	ActionInvokeOptions,
	ActionsFactoryHelpers,
	ApiAction,
	ApiClient,
	ApiClientConfig,
	ApiClientConfigNoActions,
	ApiClientConfigWithActions,
	ApiEndpoint,
	ApiMiddlewareContext,
	ApiWrapperResponse,
	ClientOverrides,
	DefaultHeaders,
	ErrorSchemas,
	RequestInput
} from './types'

type AnyApiAction = ApiAction<unknown, unknown>

// The actions overload comes first: TypeScript fixes a context-sensitive
// `actions` factory's parameter types on the first overload it tries.
export interface CreateApiClientFn {
	<
		const T extends Record<string, ApiEndpoint>,
		A extends Record<string, ApiAction>,
		const TBaseUrls extends Record<string, BaseApiUrl> = Record<
			'default',
			BaseApiUrl
		>,
		const TErrorSchemas extends ErrorSchemas | undefined = undefined,
		TErrorSchema extends z.ZodType | undefined = undefined
	>(
		apiConfig: ApiClientConfigWithActions<
			T,
			A,
			TBaseUrls,
			TErrorSchemas,
			TErrorSchema
		>
	): ApiClient<T, A, TErrorSchemas, TErrorSchema>
	<
		const T extends Record<string, ApiEndpoint>,
		const TBaseUrls extends Record<string, BaseApiUrl> = Record<
			'default',
			BaseApiUrl
		>,
		const TErrorSchemas extends ErrorSchemas | undefined = undefined,
		TErrorSchema extends z.ZodType | undefined = undefined
	>(
		apiConfig: ApiClientConfigNoActions<
			T,
			TBaseUrls,
			TErrorSchemas,
			TErrorSchema
		>
	): ApiClient<T, Record<never, never>, TErrorSchemas, TErrorSchema>
}

// Errors raised before any endpoint runs have no request to describe.
function unscopedContext(endpoint: string): ApiErrorContext {
	return {
		endpoint,
		method: 'GET',
		url: '',
		attempt: 0,
		maxRetries: 0,
		elapsedMs: 0
	}
}

function isDomAbortError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'name' in error &&
		error.name === 'AbortError'
	)
}

function mergeSignals(
	...signals: (AbortSignal | undefined)[]
): AbortSignal | undefined {
	const defined = signals.filter(
		(signal): signal is AbortSignal => signal !== undefined
	)
	if (defined.length === 0) return undefined
	if (defined.length === 1) return defined[0]
	return anySignal(...defined)
}

function mergeMeta(
	base: Partial<RequestMeta> | undefined,
	extra: Partial<RequestMeta> | undefined
): RequestMeta | undefined {
	if (!base && !extra) return undefined
	return { ...base, ...extra } as RequestMeta
}

function composeDefaultHeaders(
	parent: DefaultHeaders | undefined,
	child: DefaultHeaders | undefined
): DefaultHeaders | undefined {
	if (!child) return parent
	if (!parent) return child
	if (typeof parent !== 'function' && typeof child !== 'function') {
		return normalizeHeaders({ ...parent, ...child })
	}
	return async (context) => {
		const parentRaw = typeof parent === 'function' ? parent(context) : parent
		const parentHeaders =
			parentRaw instanceof Promise ? await parentRaw : parentRaw
		const childRaw = typeof child === 'function' ? child(context) : child
		const childHeaders = childRaw instanceof Promise ? await childRaw : childRaw
		return normalizeHeaders({ ...parentHeaders, ...childHeaders })
	}
}

function resolveBaseApiUrls(
	apiConfig: ApiClientConfig<
		Record<string, ApiEndpoint>,
		Record<string, ApiAction>,
		Record<string, BaseApiUrl>,
		ErrorSchemas | undefined,
		z.ZodType | undefined
	>
): { baseApiUrls: Record<string, BaseApiUrl>; defaultBaseApiUrl?: string } {
	if ('baseUrl' in apiConfig && apiConfig.baseUrl !== undefined) {
		return {
			baseApiUrls: { default: apiConfig.baseUrl },
			defaultBaseApiUrl: 'default'
		}
	}
	return {
		baseApiUrls: apiConfig.baseApiUrls ?? {},
		defaultBaseApiUrl: apiConfig.defaultBaseApiUrl
	}
}

function assertValidNumericOption(
	name: string,
	value: number | undefined,
	rule: 'non-negative-int-or-inf' | 'positive-finite' | 'non-negative',
	scope: string
): void {
	if (value === undefined) return
	const invalid =
		rule === 'positive-finite'
			? !Number.isFinite(value) || value <= 0
			: rule === 'non-negative'
				? Number.isNaN(value) || value < 0
				: Number.isNaN(value) ||
					value < 0 ||
					(Number.isFinite(value) && !Number.isInteger(value))
	if (!invalid) return
	const expected =
		rule === 'positive-finite'
			? 'a positive finite number'
			: rule === 'non-negative'
				? 'a non-negative number'
				: 'a non-negative integer or Infinity'
	throw new ConfigError(
		`Invalid ${name}: ${value} (expected ${expected})`,
		unscopedContext(scope)
	)
}

function validateNumericOptions(
	options: {
		retries?: number
		timeoutMs?: number
		totalTimeoutMs?: number
		maxRetryDelayMs?: number
		retryDelayMs?: number | ((attempt: number, context: never) => number)
	},
	scope: string
): void {
	assertValidNumericOption(
		'retries',
		options.retries,
		'non-negative-int-or-inf',
		scope
	)
	assertValidNumericOption(
		'timeoutMs',
		options.timeoutMs,
		'positive-finite',
		scope
	)
	assertValidNumericOption(
		'totalTimeoutMs',
		options.totalTimeoutMs,
		'positive-finite',
		scope
	)
	assertValidNumericOption(
		'maxRetryDelayMs',
		options.maxRetryDelayMs,
		'non-negative',
		scope
	)
	if (typeof options.retryDelayMs === 'number') {
		assertValidNumericOption(
			'retryDelayMs',
			options.retryDelayMs,
			'non-negative',
			scope
		)
	}
}

type AnyClientConfig = ApiClientConfig<
	Record<string, ApiEndpoint>,
	Record<string, ApiAction>,
	Record<string, BaseApiUrl>,
	ErrorSchemas | undefined,
	z.ZodType | undefined
>

function validateClientConfig(
	apiConfig: AnyClientConfig,
	baseApiUrls: Record<string, BaseApiUrl>,
	defaultBaseApiUrl: string | undefined
): void {
	const clientScope = apiConfig.name ?? 'createApiClient'
	const availableKeys = Object.keys(baseApiUrls)
	if (availableKeys.length === 0) {
		throw new ConfigError(
			'At least one base API URL is required (set baseUrl or baseApiUrls)',
			unscopedContext(clientScope)
		)
	}
	if (defaultBaseApiUrl !== undefined && !(defaultBaseApiUrl in baseApiUrls)) {
		throw new ConfigError(
			`Unknown defaultBaseApiUrl "${defaultBaseApiUrl}" (available: ${availableKeys.join(', ')})`,
			unscopedContext(clientScope)
		)
	}

	validateNumericOptions(apiConfig, clientScope)

	for (const [key, endpoint] of Object.entries(apiConfig.endpoints)) {
		const endpointScope = apiConfig.name ? `${apiConfig.name}.${key}` : key
		if (endpoint.baseApiUrl && !(endpoint.baseApiUrl in baseApiUrls)) {
			throw new ConfigError(
				`Endpoint "${key}" references unknown baseApiUrl "${endpoint.baseApiUrl}" (available: ${availableKeys.join(', ')})`,
				unscopedContext(endpointScope)
			)
		}
		if (
			(endpoint.method === 'GET' || endpoint.method === 'HEAD') &&
			endpoint.reqBodySchema
		) {
			throw new ConfigError(
				`Endpoint "${key}" uses ${endpoint.method} and cannot define reqBodySchema`,
				unscopedContext(endpointScope)
			)
		}
		assertValidNumericOption(
			`endpoints.${key}.retries`,
			endpoint.retries,
			'non-negative-int-or-inf',
			endpointScope
		)
		assertValidNumericOption(
			`endpoints.${key}.timeoutMs`,
			endpoint.timeoutMs,
			'positive-finite',
			endpointScope
		)
		assertValidNumericOption(
			`endpoints.${key}.totalTimeoutMs`,
			endpoint.totalTimeoutMs,
			'positive-finite',
			endpointScope
		)
	}
}

function isActionInvokeOptionsOnly(
	value: unknown
): value is ActionInvokeOptions {
	if (value === null || value === undefined) return false
	if (typeof value !== 'object' || Array.isArray(value)) return false
	return Object.keys(value as object).every(
		(k) => k === 'signal' || k === 'meta'
	)
}

function resolveActionInvocation(
	action: AnyApiAction,
	actionName: string,
	first: unknown,
	second?: ActionInvokeOptions
): { input: unknown; options: ActionInvokeOptions } {
	if (!action.noRuntimeInput) {
		return { input: first, options: second ?? {} }
	}

	if (first === undefined || first === null) {
		return { input: undefined, options: second ?? {} }
	}
	if (second !== undefined) {
		return { input: undefined, options: second }
	}
	if (isActionInvokeOptionsOnly(first)) {
		return { input: undefined, options: first }
	}

	throw new ConfigError(
		`Action "${actionName}" does not accept input; pass only optional { signal, meta }`,
		unscopedContext(actionName)
	)
}

type ClientRuntimeState = {
	apiConfig: AnyClientConfig
	baseApiUrls: Record<string, BaseApiUrl>
	defaultBaseApiUrl?: string
	cache: ActionCache
	signal?: AbortSignal
	meta?: Partial<RequestMeta>
	getActions: () => Record<string, AnyApiAction>
}

const RESERVED_KEYS = new Set(['request', 'cache', 'safe', 'with'])

function buildClientInstance<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction>,
	TErrorSchemas extends ErrorSchemas | undefined,
	TErrorSchema extends z.ZodType | undefined
>(state: ClientRuntimeState): ApiClient<T, A, TErrorSchemas, TErrorSchema> {
	const { apiConfig, baseApiUrls, defaultBaseApiUrl, cache } = state

	const invokeEndpoint = async <K extends keyof T>(
		endpointKey: K,
		input: RequestInput<T[K]> = {} as RequestInput<T[K]>
	): Promise<ApiWrapperResponse<z.infer<T[K]['resSchema']>>> => {
		const endpoint = apiConfig.endpoints[String(endpointKey)]
		const rawInput = input as RequestInput<T[K]> & {
			reqBody?: unknown
			reqParams?: PathParams
			reqQuery?: QueryParams
			reqHeaders?: Record<string, string>
		}
		const endpointName = apiConfig.name
			? `${apiConfig.name}.${String(endpointKey)}`
			: String(endpointKey)
		const startedAt = Date.now()
		const maxRetries =
			input.retries ?? endpoint?.retries ?? apiConfig.retries ?? 3
		const effectiveUserSignal = mergeSignals(state.signal, input.signal)
		const effectiveMeta = mergeMeta(state.meta, input.meta)

		const baseContext: ApiErrorContext = {
			endpoint: endpointName,
			method: endpoint?.method ?? 'GET',
			url: '',
			attempt: 0,
			maxRetries,
			elapsedMs: 0,
			meta: effectiveMeta
		}

		const elapsed = () => Date.now() - startedAt
		const ctx = (over: Partial<ApiErrorContext> = {}): ApiErrorContext => ({
			...baseContext,
			elapsedMs: elapsed(),
			...over
		})

		if (!endpoint) {
			throw await reportApiError(
				new ConfigError(`Unknown API endpoint: ${String(endpointKey)}`, ctx()),
				apiConfig
			)
		}

		baseContext.method = endpoint.method
		// Until the full URL is built, errors (e.g. input validation) show the path template.
		if (typeof endpoint.path === 'string') baseContext.url = endpoint.path

		try {
			assertValidNumericOption(
				'retries',
				input.retries,
				'non-negative-int-or-inf',
				endpointName
			)
			assertValidNumericOption(
				'timeoutMs',
				input.timeoutMs,
				'positive-finite',
				endpointName
			)
			assertValidNumericOption(
				'totalTimeoutMs',
				input.totalTimeoutMs,
				'positive-finite',
				endpointName
			)
		} catch (e) {
			if (e instanceof ApiError) throw await reportApiError(e, apiConfig)
			throw e
		}

		const totalTimeoutMs =
			input.totalTimeoutMs ??
			endpoint.totalTimeoutMs ??
			apiConfig.totalTimeoutMs
		const deadlineController =
			totalTimeoutMs !== undefined ? new AbortController() : undefined
		const deadlineTimer =
			deadlineController && totalTimeoutMs !== undefined
				? setTimeout(() => deadlineController.abort(), totalTimeoutMs)
				: undefined
		const deadline: RequestDeadline | undefined =
			deadlineController && totalTimeoutMs !== undefined
				? {
						timeoutMs: totalTimeoutMs,
						deadlineAt: startedAt + totalTimeoutMs,
						signal: deadlineController.signal
					}
				: undefined
		const effectiveSignal = mergeSignals(deadline?.signal, effectiveUserSignal)

		const mapAbortError = (error: unknown): unknown => {
			if (error instanceof ApiError) return error
			if (
				effectiveUserSignal?.aborted &&
				(isDomAbortError(error) || error === effectiveUserSignal.reason)
			) {
				return new RequestAbortedError(ctx(), error)
			}
			if (
				deadline?.signal.aborted &&
				!effectiveUserSignal?.aborted &&
				(isDomAbortError(error) ||
					error === deadline.signal.reason ||
					error === effectiveSignal?.reason)
			) {
				return new RequestTimeoutError(deadline.timeoutMs, ctx())
			}
			return error
		}

		try {
			let pathParams: PathParams | undefined
			let queryParams: QueryParams
			let body: unknown
			let headers: Record<string, string>
			try {
				const maybePathParams = buildPathParams(
					endpoint,
					rawInput.reqParams,
					ctx
				)
				pathParams =
					maybePathParams instanceof Promise
						? await maybePathParams
						: maybePathParams
				const maybeQueryParams = buildQueryParams(
					endpoint,
					rawInput.reqQuery,
					ctx
				)
				queryParams =
					maybeQueryParams instanceof Promise
						? await maybeQueryParams
						: maybeQueryParams
				const maybeBody = buildRequestBody(endpoint, rawInput.reqBody, ctx)
				body = maybeBody instanceof Promise ? await maybeBody : maybeBody
				const rawDefaultHeaders =
					typeof apiConfig.defaultHeaders === 'function'
						? apiConfig.defaultHeaders({
								signal: effectiveSignal,
								meta: effectiveMeta
							})
						: apiConfig.defaultHeaders
				const defaultHeaders =
					rawDefaultHeaders instanceof Promise
						? await raceAbort(rawDefaultHeaders, effectiveSignal)
						: rawDefaultHeaders
				const maybeHeaders = buildHeaders(
					endpoint,
					rawInput.reqHeaders,
					defaultHeaders ?? {},
					ctx
				)
				headers =
					maybeHeaders instanceof Promise ? await maybeHeaders : maybeHeaders
			} catch (e) {
				const mapped = mapAbortError(e)
				if (mapped instanceof ApiError) {
					throw await reportApiError(mapped, apiConfig)
				}
				throw mapped
			}

			let fullUrl: string
			try {
				const built = buildUrl({
					endpoint,
					params: pathParams,
					queryParams,
					baseApiUrls,
					defaultBaseApiUrl,
					url: input.url,
					doNotEncodeQueryParams: endpoint.doNotEncodeQueryParams,
					configError: (msg) => new ConfigError(msg, ctx())
				})
				fullUrl = built.fullUrl
			} catch (e) {
				if (e instanceof ApiError) throw await reportApiError(e, apiConfig)
				throw e
			}

			baseContext.url = fullUrl
			baseContext.requestHeaders = headers
			baseContext.requestBody = body

			const middleware = apiConfig.use ?? []
			const middlewareContext: ApiMiddlewareContext = {
				client: apiConfig.name,
				endpoint: String(endpointKey),
				path: typeof endpoint.path === 'string' ? endpoint.path : undefined,
				method: endpoint.method,
				url: fullUrl,
				headers,
				body,
				signal: effectiveSignal,
				meta: effectiveMeta
			}

			const unwrapResponse =
				endpoint.unwrapResponse === undefined
					? apiConfig.unwrapResponse
					: endpoint.unwrapResponse || undefined

			const responseFormat =
				endpoint.responseFormat ?? apiConfig.responseFormat ?? 'auto'

			const resolveErrorSchema = (status: number): z.ZodType | undefined => {
				const endpointByStatus = endpoint.errorSchemas?.[status]
				if (endpointByStatus) return endpointByStatus
				const clientByStatus = apiConfig.errorSchemas?.[status]
				if (clientByStatus) return clientByStatus
				if (endpoint.errorSchema === false) return undefined
				return endpoint.errorSchema ?? apiConfig.errorSchema
			}

			const runCheckResponse = async (
				data: unknown,
				httpStatus: number,
				responseHeaders: Record<string, string>,
				attempt: number,
				currentUrl: string
			) => {
				// An endpoint's own check (or `false`) replaces the client's.
				const checkResponse =
					endpoint.checkResponse === undefined
						? apiConfig.checkResponse
						: endpoint.checkResponse
				if (!checkResponse) return
				try {
					await checkResponse(data, {
						endpoint: endpointName,
						method: endpoint.method,
						url: currentUrl,
						httpStatus,
						attempt,
						meta: effectiveMeta
					})
				} catch (error) {
					if (error instanceof ApiError) throw error
					throw new ApiResponseError(
						error instanceof Error ? error.message : String(error),
						data,
						ctx({ attempt }),
						error,
						{ status: httpStatus, responseHeaders }
					)
				}
			}

			const execute = async (): Promise<
				ApiWrapperResponse<z.infer<T[K]['resSchema']>>
			> => {
				// Re-read middleware context on every next() call so recovery middleware
				// (e.g. 401 refresh) can update headers/body/url and retry cleanly.
				const currentUrl = middlewareContext.url
				let currentHeaders = normalizeHeaders(middlewareContext.headers)
				let currentBody = middlewareContext.body
				middlewareContext.headers = currentHeaders
				middlewareContext.rawResponse = undefined
				baseContext.url = currentUrl
				baseContext.requestHeaders = currentHeaders
				baseContext.requestBody = currentBody

				if (apiConfig.onRequest) {
					const result = await apiConfig.onRequest({
						endpoint: endpointName,
						method: endpoint.method,
						url: currentUrl,
						headers: currentHeaders,
						body: currentBody,
						meta: effectiveMeta
					})
					if (result?.headers) {
						currentHeaders = normalizeHeaders(result.headers)
						baseContext.requestHeaders = currentHeaders
						middlewareContext.headers = currentHeaders
					}
					if (result && 'body' in result) {
						currentBody = result.body
						baseContext.requestBody = currentBody
						middlewareContext.body = currentBody
					}
				}

				const config: RequestConfig = {
					method: endpoint.method,
					fullUrl: currentUrl,
					body: currentBody,
					headers: currentHeaders,
					timeoutMs:
						input.timeoutMs ?? endpoint.timeoutMs ?? apiConfig.timeoutMs,
					deadline,
					fetchFn: input.fetch ?? apiConfig.fetch ?? fetch,
					userSignal: effectiveUserSignal
				}

				const result = await makeRequestWithRetry({
					config,
					maxRetries,
					retryDelay:
						apiConfig.retryDelayMs ??
						((attempt) =>
							exponentialBackoff(attempt + 1, {
								baseMs: 300,
								maxMs: apiConfig.maxRetryDelayMs
							})),
					maxRetryDelayMs: apiConfig.maxRetryDelayMs,
					validateFn: async (response, attempt) => {
						const validated = await validateAndTransformResponse(
							endpoint,
							response,
							(over) => ctx({ attempt, ...over }),
							{
								responseFormat,
								unwrapResponse,
								unwrapContext: {
									endpoint: endpointName,
									method: endpoint.method,
									url: currentUrl,
									attempt,
									meta: effectiveMeta
								},
								onRawResponse:
									middleware.length > 0
										? (raw) => {
												middlewareContext.rawResponse = raw
											}
										: undefined
							}
						)
						await runCheckResponse(
							validated.data,
							response.status,
							validated.headers,
							attempt,
							currentUrl
						)
						return validated
					},
					shouldRetry: apiConfig.shouldRetry ?? defaultShouldRetry,
					resolveErrorSchema,
					attemptMiddleware: apiConfig.useAttempt,
					clientName: apiConfig.name,
					endpointKey: String(endpointKey),
					endpointPath:
						typeof endpoint.path === 'string' ? endpoint.path : undefined,
					logger: apiConfig.logger,
					ctx,
					endpointName,
					method: endpoint.method,
					fullUrl: currentUrl,
					idempotent: endpoint.idempotent,
					meta: effectiveMeta,
					onResponse: apiConfig.onResponse,
					onRetry: apiConfig.onRetry,
					onHeadersUpdated: (updated) => {
						currentHeaders = updated
						baseContext.requestHeaders = updated
						middlewareContext.headers = updated
					}
				})

				return {
					data: result.validatedData.data as z.infer<T[K]['resSchema']>,
					requestBodySizeMb: calculateSizeInMb(config.body),
					responseSizeMb:
						result.validatedData.responseSizeBytes / (1024 * 1024),
					responseTimeMs: elapsed(),
					httpStatus: result.httpStatus,
					retryCount: result.retryCount,
					headers: result.validatedData.headers
				}
			}

			// Redact before middleware sees the error; onError and logger.error wait
			// until an ApiError actually escapes the outermost middleware.
			const run = async () => {
				try {
					return await execute()
				} catch (error) {
					if (error instanceof ApiError) {
						throw redactApiError(error, apiConfig)
					}
					throw error
				}
			}

			try {
				if (middleware.length === 0) return await run()

				const dispatch = (
					index: number
				): Promise<ApiWrapperResponse<z.infer<T[K]['resSchema']>>> => {
					const current = middleware[index]
					if (!current) return run()
					return current(middlewareContext, () =>
						dispatch(index + 1)
					) as Promise<ApiWrapperResponse<z.infer<T[K]['resSchema']>>>
				}
				return await dispatch(0)
			} catch (caught) {
				const mapped = mapAbortError(caught)
				if (mapped instanceof ApiError) {
					throw await reportApiError(mapped, apiConfig)
				}
				throw mapped
			}
		} finally {
			clearTimeout(deadlineTimer)
		}
	}

	async function invokeAction(
		name: string,
		rawInput: unknown,
		options: ActionInvokeOptions = {}
	): Promise<unknown> {
		const action = state.getActions()[name]!
		const inputForHandler = action.noRuntimeInput ? undefined : rawInput
		const actionName = apiConfig.name ? `${apiConfig.name}.${name}` : name
		const startedAt = Date.now()
		const effectiveSignal = mergeSignals(state.signal, options.signal)
		const effectiveMeta = mergeMeta(state.meta, options.meta)
		const baseContext: ApiErrorContext = {
			endpoint: actionName,
			method: 'GET',
			url: '',
			attempt: 0,
			maxRetries: 0,
			elapsedMs: 0,
			meta: effectiveMeta,
			requestBody: action.noRuntimeInput ? undefined : rawInput
		}
		const ctx = (over: Partial<ApiErrorContext> = {}): ApiErrorContext => ({
			...baseContext,
			elapsedMs: Date.now() - startedAt,
			...over
		})

		apiConfig.logger?.debug?.('Action start', { action: actionName })

		let parsedInput = inputForHandler
		if (action.input) {
			if (rawInput === undefined) {
				const undefParsed = await action.input.safeParseAsync(undefined)
				if (undefParsed.success) {
					parsedInput = undefParsed.data
				} else {
					const emptyParsed = await action.input.safeParseAsync({})
					if (emptyParsed.success) {
						parsedInput = emptyParsed.data
					} else {
						throw await reportApiError(
							new RequestValidationError(emptyParsed.error, 'input', {}, ctx()),
							apiConfig
						)
					}
				}
			} else {
				const parsed = await action.input.safeParseAsync(rawInput)
				if (!parsed.success) {
					throw await reportApiError(
						new RequestValidationError(parsed.error, 'input', rawInput, ctx()),
						apiConfig
					)
				}
				parsedInput = parsed.data
			}
		}

		// Scope ctx.api automatically so inner calls inherit the action's signal and meta.
		const scopedApi =
			options.signal !== undefined || options.meta !== undefined
				? buildClientInstance<T, A, TErrorSchemas, TErrorSchema>({
						...state,
						signal: effectiveSignal,
						meta: effectiveMeta
					})
				: client

		try {
			const result = await action.handler({
				input: parsedInput,
				api: scopedApi,
				signal: effectiveSignal,
				meta: effectiveMeta,
				logger: apiConfig.logger,
				cache
			})
			apiConfig.logger?.debug?.('Action end', {
				action: actionName,
				elapsedMs: Date.now() - startedAt
			})
			return result
		} catch (error) {
			if (error instanceof ApiError) {
				throw await reportApiError(error, apiConfig)
			}
			const wrapped = new ActionError(
				`Action ${actionName} failed: ${error instanceof Error ? error.message : String(error)}`,
				ctx(),
				error
			)
			throw await reportApiError(wrapped, apiConfig)
		}
	}

	async function dispatchAction(
		name: string,
		first?: unknown,
		second?: ActionInvokeOptions
	): Promise<unknown> {
		const action = state.getActions()[name]!
		let resolved: { input: unknown; options: ActionInvokeOptions }
		try {
			resolved = resolveActionInvocation(action, name, first, second)
		} catch (error) {
			if (error instanceof ApiError) {
				throw await reportApiError(error, apiConfig)
			}
			throw error
		}
		return invokeAction(name, resolved.input, resolved.options)
	}

	const request = (async (
		key: string,
		input?: unknown,
		options?: ActionInvokeOptions
	): Promise<unknown> => {
		if (key in state.getActions()) {
			return dispatchAction(key, input, options)
		}
		return invokeEndpoint(
			key as keyof T,
			(input ?? {}) as RequestInput<T[keyof T]>
		)
	}) as unknown as ApiClient<T, A, TErrorSchemas, TErrorSchema>['request']

	const wrapSafe =
		(fn: (...args: unknown[]) => Promise<unknown>) =>
		async (...args: unknown[]) => {
			try {
				return ok(await fn(...args))
			} catch (error) {
				if (error instanceof ApiError) return err(error as ApiClientError)
				throw error
			}
		}

	const deriveClient = (
		overrides: ClientOverrides
	): ApiClient<T, A, TErrorSchemas, TErrorSchema> => {
		const scope = overrides.name ?? apiConfig.name ?? 'createApiClient'
		if (
			overrides.baseUrl !== undefined &&
			overrides.baseApiUrls !== undefined
		) {
			throw new ConfigError(
				'Pass either baseUrl or baseApiUrls to client.with(), not both',
				unscopedContext(scope)
			)
		}

		let nextBaseApiUrls = baseApiUrls
		let nextDefaultBaseApiUrl = overrides.defaultBaseApiUrl ?? defaultBaseApiUrl
		if (overrides.baseUrl !== undefined) {
			const targetKey =
				nextDefaultBaseApiUrl ?? Object.keys(baseApiUrls)[0] ?? 'default'
			nextBaseApiUrls = { ...baseApiUrls, [targetKey]: overrides.baseUrl }
			nextDefaultBaseApiUrl = targetKey
		} else if (overrides.baseApiUrls !== undefined) {
			nextBaseApiUrls = { ...baseApiUrls, ...overrides.baseApiUrls }
		}

		const availableKeys = Object.keys(nextBaseApiUrls)
		if (
			nextDefaultBaseApiUrl !== undefined &&
			!(nextDefaultBaseApiUrl in nextBaseApiUrls)
		) {
			throw new ConfigError(
				`Unknown defaultBaseApiUrl "${nextDefaultBaseApiUrl}" (available: ${availableKeys.join(', ')})`,
				unscopedContext(scope)
			)
		}
		validateNumericOptions(overrides, scope)

		const nextConfig: AnyClientConfig = {
			...apiConfig,
			...(overrides.name !== undefined ? { name: overrides.name } : {}),
			defaultHeaders: composeDefaultHeaders(
				apiConfig.defaultHeaders,
				overrides.defaultHeaders
			),
			...(overrides.responseFormat !== undefined
				? { responseFormat: overrides.responseFormat }
				: {}),
			...(overrides.timeoutMs !== undefined
				? { timeoutMs: overrides.timeoutMs }
				: {}),
			...(overrides.totalTimeoutMs !== undefined
				? { totalTimeoutMs: overrides.totalTimeoutMs }
				: {}),
			...(overrides.retries !== undefined
				? { retries: overrides.retries }
				: {}),
			...(overrides.retryDelayMs !== undefined
				? { retryDelayMs: overrides.retryDelayMs }
				: {}),
			...(overrides.maxRetryDelayMs !== undefined
				? { maxRetryDelayMs: overrides.maxRetryDelayMs }
				: {}),
			...(overrides.shouldRetry !== undefined
				? { shouldRetry: overrides.shouldRetry }
				: {}),
			...(overrides.logger !== undefined ? { logger: overrides.logger } : {}),
			...(overrides.fetch !== undefined ? { fetch: overrides.fetch } : {}),
			...(overrides.use !== undefined
				? { use: [...(apiConfig.use ?? []), ...overrides.use] }
				: {}),
			...(overrides.useAttempt !== undefined
				? {
						useAttempt: [
							...(apiConfig.useAttempt ?? []),
							...overrides.useAttempt
						]
					}
				: {}),
			...(overrides.unwrapResponse !== undefined
				? { unwrapResponse: overrides.unwrapResponse }
				: {}),
			...(overrides.checkResponse !== undefined
				? { checkResponse: overrides.checkResponse }
				: {}),
			...(overrides.onRequest !== undefined
				? { onRequest: overrides.onRequest }
				: {}),
			...(overrides.onResponse !== undefined
				? { onResponse: overrides.onResponse }
				: {}),
			...(overrides.onError !== undefined
				? { onError: overrides.onError }
				: {}),
			...(overrides.onRetry !== undefined
				? { onRetry: overrides.onRetry }
				: {}),
			...(overrides.redact !== undefined ? { redact: overrides.redact } : {})
		}

		return buildClientInstance<T, A, TErrorSchemas, TErrorSchema>({
			apiConfig: nextConfig,
			baseApiUrls: nextBaseApiUrls,
			defaultBaseApiUrl: nextDefaultBaseApiUrl,
			cache: overrides.shareCache === false ? createActionCache() : cache,
			signal: mergeSignals(state.signal, overrides.signal),
			meta: mergeMeta(state.meta, overrides.meta),
			getActions: state.getActions
		})
	}

	const safe: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
	const clientRecord: Record<string, unknown> = {
		request,
		cache,
		safe,
		with: deriveClient
	}
	const client = clientRecord as unknown as ApiClient<
		T,
		A,
		TErrorSchemas,
		TErrorSchema
	>

	for (const key of Object.keys(apiConfig.endpoints)) {
		const method = (input?: RequestInput<T[keyof T]>) =>
			invokeEndpoint(key as keyof T, input ?? ({} as RequestInput<T[keyof T]>))
		clientRecord[key] = method
		safe[key] = wrapSafe(method as (...args: unknown[]) => Promise<unknown>)
	}

	for (const key of Object.keys(state.getActions())) {
		const method = (first?: unknown, second?: ActionInvokeOptions) =>
			dispatchAction(key, first, second)
		clientRecord[key] = method
		safe[key] = wrapSafe((first, second) =>
			dispatchAction(key, first, second as ActionInvokeOptions | undefined)
		)
	}

	return client
}

function createApiClientImpl<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction> = Record<never, never>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
>(
	apiConfig: ApiClientConfig<
		T,
		A,
		Record<string, BaseApiUrl>,
		TErrorSchemas,
		TErrorSchema
	>
): ApiClient<T, A, TErrorSchemas, TErrorSchema> {
	const rawConfig = apiConfig as unknown as AnyClientConfig
	const { baseApiUrls, defaultBaseApiUrl } = resolveBaseApiUrls(rawConfig)
	validateClientConfig(rawConfig, baseApiUrls, defaultBaseApiUrl)

	const reserved = Object.keys(rawConfig.endpoints).filter((key) =>
		RESERVED_KEYS.has(key)
	)
	if (reserved.length > 0) {
		throw new ConfigError(
			`Endpoint/action name(s) are reserved by the client: ${reserved.join(', ')}`,
			unscopedContext(reserved[0]!)
		)
	}

	let actions: Record<string, AnyApiAction> = {}
	const cache = createActionCache()

	const client = buildClientInstance<T, A, TErrorSchemas, TErrorSchema>({
		apiConfig: rawConfig,
		baseApiUrls,
		defaultBaseApiUrl,
		cache,
		meta: rawConfig.meta,
		getActions: () => actions
	})

	const rawActions = rawConfig.actions
	if (typeof rawActions === 'function') {
		actions = (
			rawActions as (
				helpers: ActionsFactoryHelpers<
					T,
					Record<never, never>,
					TErrorSchemas,
					TErrorSchema
				>
			) => Record<string, AnyApiAction>
		)({
			api: client as unknown as ApiClient<
				T,
				Record<never, never>,
				TErrorSchemas,
				TErrorSchema
			>,
			defineAction:
				makeDefineAction<
					ApiClient<T, Record<never, never>, TErrorSchemas, TErrorSchema>
				>()
		}) as Record<string, AnyApiAction>
	} else if (rawActions) {
		actions = rawActions as Record<string, AnyApiAction>
	}

	const reservedActions = Object.keys(actions).filter((key) =>
		RESERVED_KEYS.has(key)
	)
	if (reservedActions.length > 0) {
		throw new ConfigError(
			`Endpoint/action name(s) are reserved by the client: ${reservedActions.join(', ')}`,
			unscopedContext(reservedActions[0]!)
		)
	}

	const collisions = Object.keys(actions).filter(
		(key) => key in rawConfig.endpoints
	)
	if (collisions.length > 0) {
		throw new ConfigError(
			`Action name(s) collide with endpoint name(s): ${collisions.join(', ')}`,
			unscopedContext(collisions[0]!)
		)
	}

	// Attach action methods onto the initial client instance as well.
	const clientRecord = client as unknown as Record<string, unknown>
	const safeRecord = client.safe as unknown as Record<
		string,
		(...args: unknown[]) => Promise<unknown>
	>
	for (const key of Object.keys(actions)) {
		const method = (first?: unknown, second?: ActionInvokeOptions) =>
			(
				client.request as (
					k: string,
					a?: unknown,
					b?: ActionInvokeOptions
				) => Promise<unknown>
			)(key, first, second)
		clientRecord[key] = method
		safeRecord[key] = async (first?: unknown, second?: unknown) => {
			try {
				return ok(
					await method(first, second as ActionInvokeOptions | undefined)
				)
			} catch (error) {
				if (error instanceof ApiError) return err(error as ApiClientError)
				throw error
			}
		}
	}

	return client
}

export const createApiClient: CreateApiClientFn = ((apiConfig: unknown) =>
	createApiClientImpl(
		apiConfig as ApiClientConfig<
			Record<string, ApiEndpoint>,
			Record<string, ApiAction>,
			Record<string, BaseApiUrl>,
			ErrorSchemas | undefined,
			z.ZodType | undefined
		>
	)) as CreateApiClientFn

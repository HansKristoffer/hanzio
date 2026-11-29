import type { z } from 'zod'
import type {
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
	RequestInput
} from './types'
import type {
	ApiErrorContext,
	BaseApiUrl,
	PathParams,
	QueryParams
} from './shared'
import {
	buildHeaders,
	buildPathParams,
	buildQueryParams,
	buildRequestBody,
	buildUrl
} from './builders'
import { err, exponentialBackoff, ok } from '../promise'
import { createActionCache, makeDefineAction } from './actions-impl'
import { reportApiError } from './error-reporting'
import {
	ActionError,
	type ApiClientError,
	ApiError,
	ApiResponseError,
	ConfigError,
	RequestValidationError
} from './errors'
import { calculateSizeInMb } from './size'
import {
	defaultShouldRetry,
	makeRequestWithRetry,
	type RequestConfig,
	validateAndTransformResponse
} from './transport'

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
		>
	>(
		apiConfig: ApiClientConfigWithActions<T, A, TBaseUrls>
	): ApiClient<T, A>
	<
		const T extends Record<string, ApiEndpoint>,
		const TBaseUrls extends Record<string, BaseApiUrl> = Record<
			'default',
			BaseApiUrl
		>
	>(
		apiConfig: ApiClientConfigNoActions<T, TBaseUrls>
	): ApiClient<T, Record<never, never>>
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

function resolveBaseApiUrls(
	apiConfig: ApiClientConfig<
		Record<string, ApiEndpoint>,
		Record<string, ApiAction>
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

function validateClientConfig(
	apiConfig: ApiClientConfig<
		Record<string, ApiEndpoint>,
		Record<string, ApiAction>
	>,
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

	assertValidNumericOption(
		'retries',
		apiConfig.retries,
		'non-negative-int-or-inf',
		clientScope
	)
	assertValidNumericOption(
		'timeoutMs',
		apiConfig.timeoutMs,
		'positive-finite',
		clientScope
	)
	assertValidNumericOption(
		'maxRetryDelayMs',
		apiConfig.maxRetryDelayMs,
		'non-negative',
		clientScope
	)
	if (typeof apiConfig.retryDelayMs === 'number') {
		assertValidNumericOption(
			'retryDelayMs',
			apiConfig.retryDelayMs,
			'non-negative',
			clientScope
		)
	}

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

function createApiClientImpl<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction> = Record<never, never>
>(apiConfig: ApiClientConfig<T, A>): ApiClient<T, A> {
	const { baseApiUrls, defaultBaseApiUrl } = resolveBaseApiUrls(
		apiConfig as unknown as ApiClientConfig<
			Record<string, ApiEndpoint>,
			Record<string, ApiAction>
		>
	)
	validateClientConfig(
		apiConfig as unknown as ApiClientConfig<
			Record<string, ApiEndpoint>,
			Record<string, ApiAction>
		>,
		baseApiUrls,
		defaultBaseApiUrl
	)

	let actions: Record<string, AnyApiAction> = {}

	const cache = createActionCache()

	const invokeEndpoint = async <K extends keyof T>(
		endpointKey: K,
		input: RequestInput<T[K]> = {} as RequestInput<T[K]>
	): Promise<ApiWrapperResponse<z.infer<T[K]['resSchema']>>> => {
		const endpoint = apiConfig.endpoints[endpointKey]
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

		const baseContext: ApiErrorContext = {
			endpoint: endpointName,
			method: endpoint?.method ?? 'GET',
			url: '',
			attempt: 0,
			maxRetries,
			elapsedMs: 0,
			meta: input.meta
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
		} catch (e) {
			if (e instanceof ApiError) throw await reportApiError(e, apiConfig)
			throw e
		}

		let pathParams: PathParams | undefined
		let queryParams: QueryParams
		let body: unknown
		let headers: Record<string, string>
		try {
			const maybePathParams = buildPathParams(endpoint, rawInput.reqParams, ctx)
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
							signal: input.signal,
							meta: input.meta
						})
					: apiConfig.defaultHeaders
			const defaultHeaders =
				rawDefaultHeaders instanceof Promise
					? await rawDefaultHeaders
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
			if (e instanceof ApiError) throw await reportApiError(e, apiConfig)
			throw e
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
			meta: input.meta
		}

		const unwrapResponse =
			endpoint.unwrapResponse === undefined
				? apiConfig.unwrapResponse
				: endpoint.unwrapResponse || undefined

		const responseFormat =
			endpoint.responseFormat ?? apiConfig.responseFormat ?? 'auto'

		const runCheckResponse = async (
			data: unknown,
			httpStatus: number,
			responseHeaders: Record<string, string>,
			attempt: number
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
					url: fullUrl,
					httpStatus,
					attempt,
					meta: input.meta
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
			if (apiConfig.onRequest) {
				const result = await apiConfig.onRequest({
					endpoint: endpointName,
					method: endpoint.method,
					url: fullUrl,
					headers,
					body,
					meta: input.meta
				})
				if (result?.headers) {
					headers = result.headers
					baseContext.requestHeaders = headers
					middlewareContext.headers = headers
				}
				if (result && 'body' in result) {
					body = result.body
					baseContext.requestBody = body
					middlewareContext.body = body
				}
			}

			const config: RequestConfig = {
				method: endpoint.method,
				fullUrl,
				body,
				headers,
				timeoutMs: input.timeoutMs ?? endpoint.timeoutMs ?? apiConfig.timeoutMs,
				fetchFn: input.fetch ?? apiConfig.fetch ?? fetch,
				userSignal: input.signal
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
								url: fullUrl,
								attempt,
								meta: input.meta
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
						attempt
					)
					return validated
				},
				shouldRetry: apiConfig.shouldRetry ?? defaultShouldRetry,
				logger: apiConfig.logger,
				ctx,
				endpointName,
				method: endpoint.method,
				fullUrl,
				idempotent: endpoint.idempotent,
				meta: input.meta,
				onResponse: apiConfig.onResponse,
				onRetry: apiConfig.onRetry,
				onHeadersUpdated: (updated) => {
					headers = updated
					baseContext.requestHeaders = updated
					middlewareContext.headers = updated
				}
			})

			return {
				data: result.validatedData.data as z.infer<T[K]['resSchema']>,
				requestBodySizeMb: calculateSizeInMb(config.body),
				responseSizeMb: result.validatedData.responseSizeBytes / (1024 * 1024),
				responseTimeMs: elapsed(),
				httpStatus: result.httpStatus,
				retryCount: result.retryCount,
				headers: result.validatedData.headers
			}
		}

		// Innermost step: errors are redacted and passed to onError before any
		// middleware sees them.
		const run = async () => {
			try {
				return await execute()
			} catch (error) {
				if (error instanceof ApiError) {
					throw await reportApiError(error, apiConfig)
				}
				throw error
			}
		}

		if (middleware.length === 0) return run()

		const dispatch = (
			index: number
		): Promise<ApiWrapperResponse<z.infer<T[K]['resSchema']>>> => {
			const current = middleware[index]
			if (!current) return run()
			return current(middlewareContext, () => dispatch(index + 1)) as Promise<
				ApiWrapperResponse<z.infer<T[K]['resSchema']>>
			>
		}
		return dispatch(0)
	}

	async function invokeAction(
		name: string,
		rawInput: unknown,
		options: ActionInvokeOptions = {}
	): Promise<unknown> {
		const action = actions[name]!
		const inputForHandler = action.noRuntimeInput ? undefined : rawInput
		const actionName = apiConfig.name ? `${apiConfig.name}.${name}` : name
		const startedAt = Date.now()
		const baseContext: ApiErrorContext = {
			endpoint: actionName,
			method: 'GET',
			url: '',
			attempt: 0,
			maxRetries: 0,
			elapsedMs: 0,
			meta: options.meta,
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

		try {
			const result = await action.handler({
				input: parsedInput,
				api: client,
				signal: options.signal,
				meta: options.meta,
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
		const action = actions[name]!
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
		if (key in actions) {
			return dispatchAction(key, input, options)
		}
		return invokeEndpoint(
			key as keyof T,
			(input ?? {}) as RequestInput<T[keyof T]>
		)
	}) as unknown as ApiClient<T, A>['request']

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

	const safe: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
	const clientRecord: Record<string, unknown> = { request, cache, safe }
	const client = clientRecord as unknown as ApiClient<T, A>

	const reserved = Object.keys(apiConfig.endpoints).filter(
		(key) => key in clientRecord
	)
	if (reserved.length > 0) {
		throw new ConfigError(
			`Endpoint/action name(s) are reserved by the client: ${reserved.join(', ')}`,
			unscopedContext(reserved[0]!)
		)
	}

	for (const key of Object.keys(apiConfig.endpoints)) {
		const method = (input?: RequestInput<T[keyof T]>) =>
			invokeEndpoint(key as keyof T, input ?? ({} as RequestInput<T[keyof T]>))
		clientRecord[key] = method
		safe[key] = wrapSafe(method as (...args: unknown[]) => Promise<unknown>)
	}

	const rawActions = apiConfig.actions
	if (typeof rawActions === 'function') {
		actions = (
			rawActions as (
				helpers: ActionsFactoryHelpers<T>
			) => Record<string, AnyApiAction>
		)({
			api: client as unknown as ApiClient<T, Record<never, never>>,
			defineAction: makeDefineAction<ApiClient<T, Record<never, never>>>()
		}) as Record<string, AnyApiAction>
	} else if (rawActions) {
		actions = rawActions as Record<string, AnyApiAction>
	}

	const reservedActions = Object.keys(actions).filter(
		(key) => key === 'request' || key === 'cache' || key === 'safe'
	)
	if (reservedActions.length > 0) {
		throw new ConfigError(
			`Endpoint/action name(s) are reserved by the client: ${reservedActions.join(', ')}`,
			unscopedContext(reservedActions[0]!)
		)
	}

	const collisions = Object.keys(actions).filter(
		(key) => key in apiConfig.endpoints
	)
	if (collisions.length > 0) {
		throw new ConfigError(
			`Action name(s) collide with endpoint name(s): ${collisions.join(', ')}`,
			unscopedContext(collisions[0]!)
		)
	}

	for (const key of Object.keys(actions)) {
		const method = (first?: unknown, second?: ActionInvokeOptions) =>
			dispatchAction(key, first, second)
		clientRecord[key] = method
		safe[key] = wrapSafe((first, second) =>
			dispatchAction(key, first, second as ActionInvokeOptions | undefined)
		)
	}

	return client
}

export const createApiClient: CreateApiClientFn = ((apiConfig: unknown) =>
	createApiClientImpl(
		apiConfig as ApiClientConfig<
			Record<string, ApiEndpoint>,
			Record<string, ApiAction>
		>
	)) as CreateApiClientFn

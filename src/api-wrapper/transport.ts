import { ZodError, type z } from 'zod'
import { anySignal, promiseTimeout, raceAbort } from '../promise'
import { parseRetryAfter } from '../url'
import type {
	ApiAttemptContext,
	ApiAttemptMiddleware,
	ApiEndpoint,
	FetchLike,
	OnResponseContext,
	OnRetryContext,
	RetryContext,
	RetryInterceptorResult,
	UnwrapResponseContext
} from './types'
import type {
	ApiErrorContext,
	HttpMethod,
	RequestMeta,
	ResponseFormat
} from './shared'
import {
	ApiError,
	ApiResponseError,
	ConfigError,
	HttpResponseError,
	isNonRetryableApiError,
	NetworkError,
	RequestAbortedError,
	RequestTimeoutError,
	ResponseValidationError
} from './errors'
import {
	buildFetchBody,
	getHeadersAsObject,
	hasJsonContentType,
	normalizeHeaders
} from './headers'
import { redactUrl } from './redaction'
import {
	makeFormatterZodError,
	makeJsonParseZodError,
	tryParseJson
} from './zod-issues'

export type RequestDeadline = {
	timeoutMs: number
	deadlineAt: number
	signal: AbortSignal
}

export type RequestConfig = {
	method: HttpMethod
	fullUrl: string
	body: unknown
	headers: Record<string, string>
	timeoutMs?: number
	deadline?: RequestDeadline
	fetchFn: FetchLike
	userSignal?: AbortSignal
}

async function validateResponse<T extends z.ZodType>(
	schema: T,
	data: unknown,
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext,
	status: number,
	responseHeaders: Record<string, string>
): Promise<z.infer<T>> {
	try {
		return await schema.parseAsync(data)
	} catch (error) {
		if (error instanceof ZodError) {
			throw new ResponseValidationError(error, data, ctx(), {
				status,
				responseHeaders
			})
		}
		throw error
	}
}

type Attempt = {
	signal: AbortSignal
	/** Maps an abort to `RequestTimeoutError` or `RequestAbortedError`; other errors pass through. */
	abortError: (error: unknown, ctx: () => ApiErrorContext) => unknown
	/** Clears the timer. Call once the attempt's body is read and validated. */
	end: () => void
}

/**
 * One attempt's deadline: `timeoutMs`, the cumulative `deadline`, and the
 * caller's signal cover the fetch, attempt middleware, and body read.
 */
function startAttempt(config: RequestConfig): Attempt {
	const timeoutController = new AbortController()
	const timer =
		config.timeoutMs === undefined
			? undefined
			: setTimeout(() => timeoutController.abort(), config.timeoutMs)
	const signal = anySignal(
		timeoutController.signal,
		config.deadline?.signal,
		config.userSignal
	)
	return {
		signal,
		abortError: (error, ctx) => {
			if (
				!isDomAbortError(error) &&
				!(signal.aborted && error === signal.reason)
			) {
				return error
			}
			if (config.userSignal?.aborted) {
				return new RequestAbortedError(ctx(), error)
			}
			if (config.deadline?.signal.aborted) {
				return new RequestTimeoutError(config.deadline.timeoutMs, ctx())
			}
			if (timeoutController.signal.aborted && config.timeoutMs !== undefined) {
				return new RequestTimeoutError(config.timeoutMs, ctx())
			}
			return new RequestAbortedError(ctx(), error)
		},
		end: () => clearTimeout(timer)
	}
}

async function httpRequest(
	config: RequestConfig,
	attempt: Attempt,
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext,
	override?: {
		url?: string
		headers?: Record<string, string>
		body?: unknown
	}
): Promise<Response> {
	const url = override?.url ?? config.fullUrl
	const headers = override?.headers ?? config.headers
	const body = override && 'body' in override ? override.body : config.body
	const reqCtx = () => ctx({ url, requestHeaders: headers, requestBody: body })
	try {
		return await config.fetchFn(url, {
			method: config.method,
			headers,
			body: buildFetchBody(
				body,
				headers,
				(msg) => new ConfigError(msg, reqCtx())
			),
			signal: attempt.signal
		})
	} catch (error) {
		if (
			isDomAbortError(error) ||
			(attempt.signal.aborted && error === attempt.signal.reason)
		) {
			throw attempt.abortError(error, reqCtx)
		}
		if (error instanceof ConfigError) throw error

		throw new NetworkError(
			error instanceof Error ? error.message : String(error),
			reqCtx(),
			error
		)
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

function isZodAsyncError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.constructor?.name === '$ZodAsyncError' ||
			error.message.includes('parseAsync'))
	)
}

async function parseErrorBody(
	body: string,
	schema: z.ZodType | undefined
): Promise<unknown> {
	if (!schema) return undefined
	const json = tryParseJson(body)
	const candidate = json !== undefined ? json : body
	try {
		const parsed = schema.safeParse(candidate)
		return parsed.success ? parsed.data : undefined
	} catch (error) {
		if (!isZodAsyncError(error)) return undefined
		try {
			const parsed = await schema.safeParseAsync(candidate)
			return parsed.success ? parsed.data : undefined
		} catch {
			return undefined
		}
	}
}

async function readErrorResponse(response: Response): Promise<{
	body: string
	headers: Record<string, string>
	status: number
}> {
	const body = await response.text()
	return {
		body,
		headers: getHeadersAsObject(response.headers),
		status: response.status
	}
}

async function buildHttpResponseError(
	response: Response,
	signal: AbortSignal,
	ctx: () => ApiErrorContext,
	resolveErrorSchema?: (status: number) => z.ZodType | undefined
): Promise<HttpResponseError> {
	const { body, headers: responseHeaders } = await raceAbort(
		readErrorResponse(response),
		signal
	)
	const schema = resolveErrorSchema?.(response.status)
	const parsedBody = schema
		? await raceAbort(parseErrorBody(body, schema), signal)
		: undefined
	return new HttpResponseError(
		response.status,
		body,
		responseHeaders,
		ctx(),
		parsedBody !== undefined ? { parsedBody } : undefined
	)
}

export function getRetryDelay(params: {
	retryDelay: number | ((attempt: number, context: RetryContext) => number)
	attempt: number
	context?: RetryContext
	response?: Response
	maxRetryDelayMs?: number
}): number {
	const maxDelay = params.maxRetryDelayMs ?? 30_000
	const { retryDelay, attempt, response, context } = params

	// Retry-After is honored only on 429 and 503, the statuses that ask for a wait.
	if (response && (response.status === 429 || response.status === 503)) {
		const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
		if (retryAfterMs !== undefined) return Math.min(retryAfterMs, maxDelay)
	}

	const retryContext: RetryContext = context ?? {
		retryCount: attempt,
		maxRetries: 0,
		response
	}
	const delayMs =
		typeof retryDelay === 'function'
			? retryDelay(attempt, retryContext)
			: retryDelay
	// A user function can return a negative or NaN delay; retry right away
	// instead of letting the sleep reject.
	return Number.isNaN(delayMs) ? 0 : Math.min(Math.max(0, delayMs), maxDelay)
}

type MakeRequestArgs<TValidated> = {
	config: RequestConfig
	maxRetries: number
	retryDelay: number | ((attempt: number, context: RetryContext) => number)
	maxRetryDelayMs?: number
	validateFn: (response: Response, attempt: number) => Promise<TValidated>
	shouldRetry: (context: RetryContext) => boolean
	resolveErrorSchema?: (status: number) => z.ZodType | undefined
	attemptMiddleware?: readonly ApiAttemptMiddleware[]
	clientName?: string
	endpointKey?: string
	endpointPath?: string
	logger?: Pick<Console, 'debug'>
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext
	endpointName: string
	method: HttpMethod
	fullUrl: string
	/** The endpoint's `idempotent` flag; defaults by method. */
	idempotent?: boolean
	meta?: RequestMeta
	onResponse?: (context: OnResponseContext) => void | Promise<void>
	onRetry?: (
		context: OnRetryContext
	) => RetryInterceptorResult | Promise<RetryInterceptorResult>
	onHeadersUpdated?: (headers: Record<string, string>) => void
}

export async function makeRequestWithRetry<TValidated>(
	args: MakeRequestArgs<TValidated>
): Promise<{
	validatedData: TValidated
	retryCount: number
	httpStatus: number
}> {
	const {
		config,
		maxRetries,
		retryDelay,
		maxRetryDelayMs,
		validateFn,
		shouldRetry,
		resolveErrorSchema,
		attemptMiddleware = [],
		clientName,
		endpointKey,
		endpointPath,
		logger,
		ctx,
		endpointName,
		method,
		fullUrl,
		idempotent,
		meta,
		onResponse,
		onRetry,
		onHeadersUpdated
	} = args
	let retryCount = 0

	while (true) {
		const attempt = startAttempt(config)
		const attemptCtx = (over?: Partial<ApiErrorContext>) =>
			ctx({ attempt: retryCount, ...over })
		const baseRetryCtx = {
			retryCount,
			maxRetries,
			endpoint: endpointName,
			method,
			url: fullUrl,
			idempotent: idempotent ?? isIdempotentMethod(method)
		}

		let retryCtx: RetryContext
		try {
			// Headers and body stay out of debug logs; they may carry credentials.
			logger?.debug?.('API request', {
				endpoint: endpointName,
				method,
				url: redactUrl(fullUrl),
				attempt: retryCount
			})

			let response: Response
			if (attemptMiddleware.length === 0) {
				response = await httpRequest(config, attempt, attemptCtx)
			} else {
				const attemptContext: ApiAttemptContext = {
					client: clientName,
					endpoint: endpointKey ?? endpointName,
					path: endpointPath,
					method,
					url: config.fullUrl,
					headers: { ...config.headers },
					body: config.body,
					attempt: retryCount,
					maxRetries,
					signal: attempt.signal,
					meta
				}
				const dispatchAttempt = (index: number): Promise<Response> => {
					const current = attemptMiddleware[index]
					if (!current) {
						const attemptHeaders = normalizeHeaders(attemptContext.headers)
						attemptContext.headers = attemptHeaders
						return httpRequest(config, attempt, attemptCtx, {
							url: attemptContext.url,
							headers: attemptHeaders,
							body: attemptContext.body
						})
					}
					return current(attemptContext, () => dispatchAttempt(index + 1))
				}
				response = await dispatchAttempt(0)
			}

			// Bun types clone() as the undici Response; it is the same runtime object.
			await onResponse?.({
				endpoint: endpointName,
				method,
				url: fullUrl,
				response: response.clone() as Response,
				attempt: retryCount,
				meta
			})

			if (response.status < 400) {
				return {
					validatedData: await raceAbort(
						validateFn(response, retryCount),
						attempt.signal
					),
					retryCount,
					httpStatus: response.status
				}
			}

			retryCtx = { ...baseRetryCtx, response }
			if (retryCount >= maxRetries || !shouldRetry(retryCtx)) {
				throw await buildHttpResponseError(
					response,
					attempt.signal,
					attemptCtx,
					resolveErrorSchema
				)
			}
		} catch (caught) {
			const error = attempt.abortError(caught, attemptCtx)

			// Non-ApiErrors come from bugs in hooks (e.g. onResponse); never retry them.
			if (!(error instanceof ApiError)) {
				throw error
			}

			// Cumulative deadline expiry must never retry.
			if (config.deadline?.signal.aborted && !config.userSignal?.aborted) {
				throw error
			}

			// ApiResponseError is not retried by default, but a custom shouldRetry may opt in.
			if (
				isNonRetryableApiError(error) &&
				!(error instanceof ApiResponseError)
			) {
				throw error
			}

			retryCtx = { ...baseRetryCtx, error }
			if (retryCount >= maxRetries || !shouldRetry(retryCtx)) {
				throw error
			}
		} finally {
			attempt.end()
		}

		const effectiveRetrySignal = anySignal(
			config.deadline?.signal,
			config.userSignal
		)
		const delayMs = getRetryDelay({
			retryDelay,
			attempt: retryCount,
			context: retryCtx,
			response: retryCtx.response,
			maxRetryDelayMs
		})
		let retryOverride: RetryInterceptorResult
		try {
			retryOverride = await onRetry?.({
				...retryCtx,
				delayMs,
				nextAttempt: retryCount + 1,
				headers: config.headers,
				signal: effectiveRetrySignal,
				meta
			})
		} catch (error) {
			retryCtx.response?.body?.cancel().catch(() => {})
			throw error
		}
		if (retryOverride?.headers) {
			config.headers = normalizeHeaders(retryOverride.headers)
			onHeadersUpdated?.(config.headers)
		}
		const waitMs =
			retryOverride?.delayMs !== undefined
				? Math.max(0, retryOverride.delayMs)
				: delayMs

		if (config.userSignal?.aborted) {
			retryCtx.response?.body?.cancel().catch(() => {})
			throw new RequestAbortedError(attemptCtx(), config.userSignal.reason)
		}

		if (config.deadline) {
			const remainingMs = config.deadline.deadlineAt - Date.now()
			if (config.deadline.signal.aborted || remainingMs <= 0) {
				retryCtx.response?.body?.cancel().catch(() => {})
				throw new RequestTimeoutError(config.deadline.timeoutMs, attemptCtx())
			}
			// Don't sleep past the total budget just to time out; surface the last failure now.
			if (waitMs >= remainingMs) {
				if (retryCtx.response) {
					try {
						throw await buildHttpResponseError(
							retryCtx.response,
							effectiveRetrySignal,
							attemptCtx,
							resolveErrorSchema
						)
					} catch (caught) {
						if (caught instanceof ApiError) throw caught
						if (config.userSignal?.aborted) {
							throw new RequestAbortedError(attemptCtx(), caught)
						}
						if (config.deadline.signal.aborted) {
							throw new RequestTimeoutError(
								config.deadline.timeoutMs,
								attemptCtx()
							)
						}
						throw caught
					}
				}
				throw retryCtx.error
			}
		}

		// Free the connection now instead of at GC. Not awaited: a clone handed to
		// onResponse keeps a tee'd body from finishing its cancel, so awaiting could
		// hang. A failed cancel is ignored because the attempt is already over.
		retryCtx.response?.body?.cancel().catch(() => {})

		await sleepBeforeRetry(
			waitMs,
			config.userSignal,
			config.deadline,
			attemptCtx
		)
		retryCount++
	}
}

export type ValidateResponseOptions = {
	responseFormat: ResponseFormat
	unwrapResponse?: (
		data: unknown,
		context: UnwrapResponseContext
	) => unknown | Promise<unknown>
	unwrapContext: Omit<UnwrapResponseContext, 'httpStatus' | 'headers'>
	onRawResponse?: (raw: unknown) => void
}

async function readResponsePayload(
	response: Response,
	responseHeaders: Record<string, string>,
	format: ResponseFormat,
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext
): Promise<{ data: unknown; sizeBytes: number }> {
	if (format === 'blob') {
		const blob = await response.blob()
		return { data: blob, sizeBytes: blob.size }
	}
	if (format === 'arrayBuffer') {
		const buffer = await response.arrayBuffer()
		return { data: buffer, sizeBytes: buffer.byteLength }
	}

	const text = await response.text()
	const sizeBytes = new TextEncoder().encode(text).length

	if (format === 'text') {
		return { data: text, sizeBytes }
	}

	if (
		format === 'auto' &&
		(response.status === 204 || response.status === 205) &&
		text === ''
	) {
		return { data: undefined, sizeBytes }
	}

	if (format === 'json' || hasJsonContentType(responseHeaders)) {
		try {
			return {
				data: text === '' ? undefined : JSON.parse(text),
				sizeBytes
			}
		} catch (error) {
			throw new ResponseValidationError(
				makeJsonParseZodError(error, text),
				text,
				ctx(),
				{
					invalidJson: true,
					status: response.status,
					responseHeaders,
					cause: error
				}
			)
		}
	}

	return { data: text, sizeBytes }
}

export async function validateAndTransformResponse<T extends z.ZodType>(
	endpoint: ApiEndpoint<
		z.ZodType | undefined,
		z.ZodType | undefined,
		z.ZodType | undefined,
		z.ZodType | undefined,
		T
	>,
	response: Response,
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext,
	options: ValidateResponseOptions
): Promise<{
	data: z.infer<T>
	responseSizeBytes: number
	headers: Record<string, string>
}> {
	const responseHeaders = getHeadersAsObject(response.headers)
	const { data: initialData, sizeBytes: responseSizeBytes } =
		await readResponsePayload(
			response,
			responseHeaders,
			options.responseFormat,
			ctx
		)

	let responseData = initialData
	if (options.unwrapResponse) {
		try {
			responseData = await options.unwrapResponse(responseData, {
				...options.unwrapContext,
				httpStatus: response.status,
				headers: responseHeaders
			})
		} catch (error) {
			if (error instanceof ApiError) throw error
			throw new ApiResponseError(
				error instanceof Error ? error.message : String(error),
				responseData,
				ctx(),
				error,
				{ status: response.status, responseHeaders }
			)
		}
	}

	let transformedData = responseData
	if (endpoint.resFormatter) {
		try {
			transformedData = await endpoint.resFormatter(
				responseData,
				responseHeaders
			)
		} catch (error) {
			if (error instanceof ApiError) throw error
			throw new ResponseValidationError(
				makeFormatterZodError(error),
				responseData,
				ctx(),
				{
					formatterFailed: true,
					status: response.status,
					responseHeaders,
					cause: error
				}
			)
		}
	}

	options.onRawResponse?.(transformedData)

	const data = await validateResponse(
		endpoint.resSchema,
		transformedData,
		ctx,
		response.status,
		responseHeaders
	)
	return { data, responseSizeBytes, headers: responseHeaders }
}

// POST and PATCH may not be safe to send twice; an endpoint opts in with `idempotent: true`.
const isIdempotentMethod = (method: HttpMethod | undefined) =>
	method !== 'POST' && method !== 'PATCH'

/**
 * Retries network errors, timeouts, `5xx` and `429`. A request that is not
 * idempotent (see `RetryContext.idempotent`) is retried only on `429`, which
 * means the server did not process it.
 */
export function defaultShouldRetry(ctx: RetryContext): boolean {
	if (!(ctx.idempotent ?? isIdempotentMethod(ctx.method))) {
		return !ctx.error && ctx.response?.status === 429
	}
	if (ctx.error) return !isNonRetryableApiError(ctx.error)

	const status = ctx.response?.status
	return status !== undefined && (status >= 500 || status === 429)
}

async function sleepBeforeRetry(
	ms: number,
	userSignal: AbortSignal | undefined,
	deadline: RequestDeadline | undefined,
	ctx: () => ApiErrorContext
): Promise<void> {
	const signal = anySignal(deadline?.signal, userSignal)
	try {
		await promiseTimeout(ms, { signal })
	} catch (error) {
		if (userSignal?.aborted) {
			throw new RequestAbortedError(ctx(), error)
		}
		if (deadline?.signal.aborted) {
			throw new RequestTimeoutError(deadline.timeoutMs, ctx())
		}
		throw new RequestAbortedError(ctx(), error)
	}
}

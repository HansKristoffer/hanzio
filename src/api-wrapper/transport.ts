import { ZodError, type z } from 'zod'
import { anySignal, promiseTimeout, raceAbort } from '../promise'
import { parseRetryAfter } from '../url'
import type {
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
import { makeFormatterZodError, makeJsonParseZodError } from './zod-issues'

export type RequestConfig = {
	method: HttpMethod
	fullUrl: string
	body: unknown
	headers: Record<string, string>
	timeoutMs?: number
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
 * One attempt's deadline: `timeoutMs` and the caller's signal cover the
 * fetch and the body read that follows it.
 */
function startAttempt(config: RequestConfig): Attempt {
	const timeoutController = new AbortController()
	const timer =
		config.timeoutMs === undefined
			? undefined
			: setTimeout(() => timeoutController.abort(), config.timeoutMs)
	const signal = anySignal(timeoutController.signal, config.userSignal)
	return {
		signal,
		abortError: (error, ctx) => {
			if (
				!isDomAbortError(error) &&
				!(signal.aborted && error === signal.reason)
			) {
				return error
			}
			if (
				!config.userSignal?.aborted &&
				timeoutController.signal.aborted &&
				config.timeoutMs !== undefined
			) {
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
	ctx: (over?: Partial<ApiErrorContext>) => ApiErrorContext
): Promise<Response> {
	try {
		return await config.fetchFn(config.fullUrl, {
			method: config.method,
			headers: config.headers,
			body: buildFetchBody(
				config.body,
				config.headers,
				(msg) => new ConfigError(msg, ctx())
			),
			signal: attempt.signal
		})
	} catch (error) {
		if (isDomAbortError(error)) throw attempt.abortError(error, ctx)
		if (error instanceof ConfigError) throw error

		throw new NetworkError(
			error instanceof Error ? error.message : String(error),
			ctx(),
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

export function getRetryDelay(params: {
	retryDelay: number | ((attempt: number) => number)
	attempt: number
	response?: Response
	maxRetryDelayMs?: number
}): number {
	const maxDelay = params.maxRetryDelayMs ?? 30_000
	const { retryDelay, attempt, response } = params

	// Retry-After is honored only on 429 and 503, the statuses that ask for a wait.
	if (response && (response.status === 429 || response.status === 503)) {
		const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
		if (retryAfterMs !== undefined) return Math.min(retryAfterMs, maxDelay)
	}

	const delayMs =
		typeof retryDelay === 'function' ? retryDelay(attempt) : retryDelay
	// A user function can return a negative or NaN delay; retry right away
	// instead of letting the sleep reject.
	return Number.isNaN(delayMs) ? 0 : Math.min(Math.max(0, delayMs), maxDelay)
}

type MakeRequestArgs<TValidated> = {
	config: RequestConfig
	maxRetries: number
	retryDelay: number | ((attempt: number) => number)
	maxRetryDelayMs?: number
	validateFn: (response: Response, attempt: number) => Promise<TValidated>
	shouldRetry: (context: RetryContext) => boolean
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
			const response = await httpRequest(config, attempt, attemptCtx)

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
				const { body, headers: responseHeaders } = await raceAbort(
					readErrorResponse(response),
					attempt.signal
				)

				throw new HttpResponseError(
					response.status,
					body,
					responseHeaders,
					attemptCtx()
				)
			}
		} catch (caught) {
			const error = attempt.abortError(caught, attemptCtx)

			// Non-ApiErrors come from bugs in hooks (e.g. onResponse); never retry them.
			if (!(error instanceof ApiError)) {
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

		const delayMs = getRetryDelay({
			retryDelay,
			attempt: retryCount,
			response: retryCtx.response,
			maxRetryDelayMs
		})
		const retryOverride = await onRetry?.({
			...retryCtx,
			delayMs,
			nextAttempt: retryCount + 1,
			headers: config.headers,
			signal: config.userSignal,
			meta
		})
		if (retryOverride?.headers) {
			config.headers = normalizeHeaders(retryOverride.headers)
			onHeadersUpdated?.(config.headers)
		}
		const waitMs =
			retryOverride?.delayMs !== undefined
				? Math.max(0, retryOverride.delayMs)
				: delayMs

		// Free the connection now instead of at GC. Not awaited: a clone handed to
		// onResponse keeps a tee'd body from finishing its cancel, so awaiting could
		// hang. A failed cancel is ignored because the attempt is already over.
		retryCtx.response?.body?.cancel().catch(() => {})

		await sleepBeforeRetry(waitMs, config.userSignal, attemptCtx)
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
	signal: AbortSignal | undefined,
	ctx: () => ApiErrorContext
): Promise<void> {
	try {
		await promiseTimeout(ms, { signal })
	} catch (error) {
		throw new RequestAbortedError(ctx(), error)
	}
}

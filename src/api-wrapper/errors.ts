import type { z, ZodError } from 'zod'
import { extractRequestId, getHeader } from './headers'
import { isSensitivePath, redactHeaders, redactValue } from './redaction'
import type { ApiErrorContext } from './shared'
import {
	formatZodIssues,
	previewValue,
	renderIssueSummary,
	tryParseJson,
	type FormattedZodIssue
} from './zod-issues'

const MAX_BODY_PREVIEW = 500

/**
 * Where a request failed, for logs and alerts:
 * - `server_error`: the API returned 5xx
 * - `client_error`: the API rejected the request (4xx: auth, params, body)
 * - `input_validation`: the caller's data failed a request schema; nothing was sent
 * - `output_validation`: the response wasn't JSON, `resFormatter` threw, or it didn't match `resSchema`
 * - `response_rejected`: `unwrapResponse` or `checkResponse` rejected a response
 * - `network` / `timeout` / `aborted`: the request didn't complete
 * - `config`: the client or call is misconfigured
 * - `action`: a composite action handler threw
 */
export type ApiErrorCategory =
	| 'server_error'
	| 'client_error'
	| 'input_validation'
	| 'output_validation'
	| 'response_rejected'
	| 'network'
	| 'timeout'
	| 'aborted'
	| 'config'
	| 'action'
	| 'unknown'

export class ApiError extends Error {
	public context: ApiErrorContext
	public override cause?: unknown

	get category(): ApiErrorCategory {
		return 'unknown'
	}

	constructor(
		message: string,
		context: ApiErrorContext,
		options?: { cause?: unknown }
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined
		)
		this.name = 'ApiError'
		this.context = context
		this.cause = options?.cause
	}

	toJSON(): Record<string, unknown> {
		return {
			name: this.name,
			category: this.category,
			message: this.message,
			context: this.context
		}
	}
}

declare const HTTP_ERROR_SCHEMAS: unique symbol

export type HttpErrorSchemaMap = Readonly<Partial<Record<number, unknown>>>

type ParsedBodyOfMap<TMap extends HttpErrorSchemaMap, TDefault> =
	| TMap[keyof TMap]
	| TDefault

type ParsedBodyForStatus<
	TMap extends HttpErrorSchemaMap,
	TDefault,
	S extends number
> = number extends S
	? ParsedBodyOfMap<TMap, TDefault>
	: S extends keyof TMap
		? TMap[S]
		: TDefault

export type HttpResponseErrorOptions<TParsedBody = unknown> = {
	parsedBody?: TParsedBody
}

export class HttpResponseError<
	TErrorMap extends HttpErrorSchemaMap = Record<never, never>,
	TDefaultError = unknown,
	TStatus extends number = number
> extends ApiError {
	declare readonly [HTTP_ERROR_SCHEMAS]?: TErrorMap
	public readonly status: TStatus
	public readonly body: string
	public readonly bodyJson?: unknown
	/**
	 * Response body parsed against the matching `errorSchemas[status]` or
	 * `errorSchema`, or `undefined` when no schema matched or parsing failed.
	 */
	public readonly parsedBody?: ParsedBodyForStatus<
		TErrorMap,
		TDefaultError,
		TStatus
	>
	public readonly responseHeaders: Record<string, string>
	public readonly contentType?: string
	public readonly requestId?: string

	constructor(
		status: TStatus,
		body: string,
		responseHeaders: Record<string, string>,
		context: ApiErrorContext,
		options?: HttpResponseErrorOptions<unknown>
	) {
		const preview =
			body.length > MAX_BODY_PREVIEW
				? `${body.slice(0, MAX_BODY_PREVIEW)}…`
				: body
		super(
			`HTTP ${status} ${context.method} ${context.url} - ${preview}`,
			context
		)
		this.name = 'HttpResponseError'
		this.status = status
		this.body = body
		this.responseHeaders = responseHeaders
		this.contentType = getHeader(responseHeaders, 'content-type')
		this.requestId = extractRequestId(responseHeaders)
		this.bodyJson = tryParseJson(body)
		this.parsedBody = options?.parsedBody as
			| ParsedBodyForStatus<TErrorMap, TDefaultError, TStatus>
			| undefined
	}

	override get category(): 'server_error' | 'client_error' {
		return this.status >= 500 ? 'server_error' : 'client_error'
	}

	/**
	 * Validates `bodyJson` against a Zod schema and returns the parsed output,
	 * or `undefined` if the body wasn't JSON or didn't match. Never throws.
	 */
	parseBody<T extends z.ZodType>(schema: T): z.output<T> | undefined {
		if (this.bodyJson === undefined) return undefined
		const parsed = schema.safeParse(this.bodyJson)
		return parsed.success ? parsed.data : undefined
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			status: this.status,
			body: this.body,
			bodyJson: this.bodyJson,
			...(this.parsedBody !== undefined
				? { parsedBody: redactValue(this.parsedBody) }
				: {}),
			contentType: this.contentType,
			requestId: this.requestId,
			responseHeaders: redactHeaders(this.responseHeaders)
		}
	}
}

export type ResponseValidationErrorOptions = {
	invalidJson?: boolean
	formatterFailed?: boolean
	status?: number
	responseHeaders?: Record<string, string>
	cause?: unknown
}

export class ResponseValidationError extends ApiError {
	public readonly zodError: ZodError
	public readonly rawResponse: unknown
	public readonly issues: FormattedZodIssue[]
	public readonly validationIssues: string
	/** True when the body wasn't valid JSON (rather than failing `resSchema`). */
	public readonly invalidJson: boolean
	/** True when `resFormatter` threw before `resSchema` ran. */
	public readonly formatterFailed: boolean
	public readonly status?: number
	public readonly responseHeaders?: Record<string, string>
	public readonly contentType?: string
	public readonly requestId?: string

	constructor(
		zodError: ZodError,
		rawResponse: unknown,
		context: ApiErrorContext,
		options: ResponseValidationErrorOptions = {}
	) {
		const issues = formatZodIssues(zodError, rawResponse, {
			mode: 'response',
			redactPath: (path) => isSensitivePath(path)
		})
		const summary = renderIssueSummary(issues)
		const contentType = options.responseHeaders
			? getHeader(options.responseHeaders, 'content-type')
			: undefined
		const shortContentType = contentType?.split(';', 1)[0]?.trim()
		const statusLabel = [
			options.status !== undefined ? `HTTP ${options.status}` : undefined,
			shortContentType
		]
			.filter(Boolean)
			.join(' ')
		const location = statusLabel
			? `${context.method} ${context.url} · ${statusLabel}`
			: `${context.method} ${context.url}`
		super(`Response validation failed (${location}):\n${summary}`, context, {
			cause: options.cause ?? zodError
		})
		this.name = 'ResponseValidationError'
		this.invalidJson = options.invalidJson ?? false
		this.formatterFailed = options.formatterFailed ?? false
		this.status = options.status
		this.responseHeaders = options.responseHeaders
		this.contentType = contentType
		this.requestId = options.responseHeaders
			? extractRequestId(options.responseHeaders)
			: undefined
		this.zodError = zodError
		this.rawResponse = rawResponse
		this.issues = issues
		this.validationIssues = issues
			.map((i) => `${i.path}: ${i.message}`)
			.join('; ')
	}

	override get category(): 'output_validation' {
		return 'output_validation'
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			invalidJson: this.invalidJson,
			formatterFailed: this.formatterFailed,
			status: this.status,
			contentType: this.contentType,
			requestId: this.requestId,
			issues: this.issues,
			validationIssues: this.validationIssues,
			rawResponsePreview: previewValue(redactValue(this.rawResponse), 1000)
		}
	}
}

/** Which request schema failed; `input` is an action's input schema. */
export type RequestValidationTarget =
	| 'body'
	| 'query'
	| 'params'
	| 'headers'
	| 'input'

export class RequestValidationError extends ApiError {
	public readonly zodError: ZodError
	public readonly target: RequestValidationTarget
	public readonly rawInput: unknown
	public readonly issues: FormattedZodIssue[]
	public readonly validationIssues: string

	constructor(
		zodError: ZodError,
		target: RequestValidationTarget,
		rawInput: unknown,
		context: ApiErrorContext
	) {
		const issues = formatZodIssues(zodError, rawInput, {
			mode: 'request',
			redactPath: (path) => isSensitivePath(path, target)
		})
		const summary = renderIssueSummary(issues)
		super(
			`Request ${target} validation failed (${context.method} ${context.url}):\n${summary}`,
			context,
			{ cause: zodError }
		)
		this.name = 'RequestValidationError'
		this.zodError = zodError
		this.target = target
		this.rawInput = rawInput
		this.issues = issues
		this.validationIssues = issues
			.map((i) => `${i.path}: ${i.message}`)
			.join('; ')
	}

	override get category(): 'input_validation' {
		return 'input_validation'
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			target: this.target,
			issues: this.issues,
			validationIssues: this.validationIssues
		}
	}
}

export class RequestTimeoutError extends ApiError {
	public readonly timeoutMs: number

	constructor(timeoutMs: number, context: ApiErrorContext) {
		super(
			`Request timed out after ${timeoutMs}ms: ${context.method} ${context.url}`,
			context
		)
		this.name = 'RequestTimeoutError'
		this.timeoutMs = timeoutMs
	}

	override get category(): 'timeout' {
		return 'timeout'
	}
}

function readNetworkCause(cause: unknown): {
	code?: string
	detail?: string
} {
	if (typeof cause !== 'object' || cause === null) return {}
	const rec = cause as { code?: unknown; message?: unknown; cause?: unknown }
	const nested =
		typeof rec.cause === 'object' && rec.cause !== null
			? (rec.cause as { code?: unknown; message?: unknown })
			: undefined
	const rawCode =
		typeof rec.code === 'string'
			? rec.code
			: typeof nested?.code === 'string'
				? nested.code
				: undefined
	const code =
		rawCode && /^[A-Za-z0-9_]{1,60}$/.test(rawCode) ? rawCode : undefined
	const detail =
		typeof nested?.message === 'string' && nested.message
			? nested.message
			: typeof rec.message === 'string' && rec.message
				? rec.message
				: undefined
	return { code, detail }
}

export class NetworkError extends ApiError {
	/** Low-level network error code when available (e.g. `ECONNREFUSED`, `ENOTFOUND`). */
	public readonly code?: string

	constructor(message: string, context: ApiErrorContext, cause?: unknown) {
		const { code, detail } = readNetworkCause(cause)
		let fullMessage = message
		if (code && !fullMessage.includes(code)) {
			fullMessage =
				detail && detail !== message && !detail.includes(message)
					? `${message} (${code}: ${detail})`
					: `${message} (${code})`
		} else if (
			message === 'fetch failed' &&
			detail &&
			detail !== 'fetch failed'
		) {
			fullMessage = `${message} (${detail})`
		}
		super(fullMessage, context, { cause })
		this.name = 'NetworkError'
		this.code = code
	}

	override get category(): 'network' {
		return 'network'
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			...(this.code ? { code: this.code } : {})
		}
	}
}

export class RequestAbortedError extends ApiError {
	constructor(context: ApiErrorContext, cause?: unknown) {
		super(`Request aborted: ${context.method} ${context.url}`, context, {
			cause
		})
		this.name = 'RequestAbortedError'
	}

	override get category(): 'aborted' {
		return 'aborted'
	}
}

export class ConfigError extends ApiError {
	constructor(message: string, context: ApiErrorContext) {
		super(message, context)
		this.name = 'ConfigError'
	}

	override get category(): 'config' {
		return 'config'
	}
}

export type ApiResponseErrorOptions = {
	status?: number
	responseHeaders?: Record<string, string>
}

/**
 * Thrown when `unwrapResponse` or `checkResponse` rejects a response
 * (e.g. HTTP 200 with `{ success: false }`).
 */
export class ApiResponseError extends ApiError {
	public readonly data: unknown
	public readonly status?: number
	public readonly responseHeaders?: Record<string, string>
	public readonly requestId?: string

	constructor(
		message: string,
		data: unknown,
		context: ApiErrorContext,
		cause?: unknown,
		options: ApiResponseErrorOptions = {}
	) {
		super(message, context, { cause })
		this.name = 'ApiResponseError'
		this.data = data
		this.status = options.status
		this.responseHeaders = options.responseHeaders
		this.requestId = options.responseHeaders
			? extractRequestId(options.responseHeaders)
			: undefined
	}

	override get category(): 'response_rejected' {
		return 'response_rejected'
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			status: this.status,
			requestId: this.requestId,
			dataPreview: previewValue(redactValue(this.data), 1000)
		}
	}
}

export class ActionError extends ApiError {
	constructor(message: string, context: ApiErrorContext, cause?: unknown) {
		super(message, context, { cause })
		this.name = 'ActionError'
	}

	override get category(): 'action' {
		return 'action'
	}
}

/**
 * Discriminated union of all concrete `ApiError` subclasses thrown by the
 * client. Narrow on `error.category` (e.g. `if (error.category === 'client_error') error.status`).
 */
export type ApiClientError<
	// biome-ignore lint/suspicious/noExplicitAny: variance-friendly bound for typed HttpResponseError subclasses
	THttpError extends HttpResponseError<any, any, any> = HttpResponseError
> =
	| THttpError
	| ResponseValidationError
	| RequestValidationError
	| RequestTimeoutError
	| NetworkError
	| RequestAbortedError
	| ConfigError
	| ApiResponseError
	| ActionError

export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError

/**
 * Type guard for `HttpResponseError`. Pass a status code or list of status
 * codes to narrow `error.status` (and `error.parsedBody` when `errorSchemas` /
 * `errorSchema` are declared) in one check.
 */
export function isHttpResponseError<
	TMap extends HttpErrorSchemaMap,
	TDefault,
	TStatus extends number = number
>(
	e: ApiClientError<HttpResponseError<TMap, TDefault, TStatus>>
): e is HttpResponseError<TMap, TDefault, TStatus>
export function isHttpResponseError(e: unknown): e is HttpResponseError
export function isHttpResponseError<
	TMap extends HttpErrorSchemaMap,
	TDefault,
	const S extends number
>(
	e: ApiClientError<HttpResponseError<TMap, TDefault>>,
	status: S | readonly S[]
): e is HttpResponseError<TMap, TDefault, S>
export function isHttpResponseError<const S extends number>(
	e: unknown,
	status: S | readonly S[]
): e is HttpResponseError<Record<never, never>, unknown, S>
export function isHttpResponseError(
	e: unknown,
	status?: number | readonly number[]
): e is HttpResponseError {
	if (!(e instanceof HttpResponseError)) return false
	if (status === undefined) return true
	return Array.isArray(status) ? status.includes(e.status) : e.status === status
}
export const isResponseValidationError = (
	e: unknown
): e is ResponseValidationError => e instanceof ResponseValidationError
export const isRequestValidationError = (
	e: unknown
): e is RequestValidationError => e instanceof RequestValidationError
export const isRequestTimeoutError = (e: unknown): e is RequestTimeoutError =>
	e instanceof RequestTimeoutError
export const isNetworkError = (e: unknown): e is NetworkError =>
	e instanceof NetworkError
export const isRequestAbortedError = (e: unknown): e is RequestAbortedError =>
	e instanceof RequestAbortedError
export const isConfigError = (e: unknown): e is ConfigError =>
	e instanceof ConfigError
export const isActionError = (e: unknown): e is ActionError =>
	e instanceof ActionError
export const isApiResponseError = (e: unknown): e is ApiResponseError =>
	e instanceof ApiResponseError

export function isNonRetryableApiError(error: unknown): boolean {
	return (
		error instanceof HttpResponseError ||
		error instanceof ResponseValidationError ||
		error instanceof ApiResponseError ||
		error instanceof RequestValidationError ||
		error instanceof ConfigError ||
		error instanceof RequestAbortedError
	)
}

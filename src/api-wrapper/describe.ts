import {
	ActionError,
	type ApiError,
	type ApiErrorCategory,
	ApiResponseError,
	HttpResponseError,
	isNonRetryableApiError,
	NetworkError,
	RequestTimeoutError,
	RequestValidationError,
	ResponseValidationError
} from './errors'
import { redactValue } from './redaction'
import { previewValue, renderIssueSummary, tryParseJson } from './zod-issues'

const BODY_PREVIEW = 500
const RAW_RESPONSE_PREVIEW = 300

const schemaByTarget = {
	body: 'reqBodySchema',
	query: 'reqQuerySchema',
	params: 'reqParamsSchema',
	headers: 'reqHeadersSchema',
	input: 'the action input schema'
} as const

function isHtmlContentType(contentType: string | undefined): boolean {
	return Boolean(contentType && /\btext\/html\b/i.test(contentType))
}

function isUnparsedJsonString(error: ResponseValidationError): boolean {
	if (error.invalidJson || error.formatterFailed) return false
	if (typeof error.rawResponse !== 'string') return false
	const trimmed = error.rawResponse.trim()
	if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
	return tryParseJson(trimmed) !== undefined
}

function extractHtmlTitle(html: string): string | undefined {
	const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
	const title = match?.[1]?.replace(/\s+/g, ' ').trim()
	return title || undefined
}

function headline(error: ApiError): string {
	if (error instanceof HttpResponseError) {
		const status = `HTTP ${error.status}`
		if (error.status >= 500) {
			return `server error (${status}): the API failed while handling the request`
		}
		if (error.status === 401 || error.status === 403) {
			return `request rejected (${status}): check credentials and permissions`
		}
		if (error.status === 404) {
			return `request rejected (${status}): check the path and the IDs in it`
		}
		if (error.status === 429) return `rate limited (${status})`
		return `request rejected (${status}): check params, query and body`
	}
	if (error instanceof RequestValidationError) {
		return `input validation failed: the caller's ${error.target} doesn't match ${schemaByTarget[error.target]} (nothing was sent)`
	}
	if (error instanceof ResponseValidationError) {
		if (error.formatterFailed) {
			return 'output validation failed: resFormatter threw while reshaping the response'
		}
		if (error.invalidJson) {
			return 'output validation failed: the response body is not valid JSON'
		}
		if (isHtmlContentType(error.contentType)) {
			return 'output validation failed: server returned HTML instead of JSON (check URL, auth, or redirects)'
		}
		if (isUnparsedJsonString(error)) {
			const ct = error.contentType ?? 'missing'
			return `output validation failed: response looks like JSON, but Content-Type was "${ct}"`
		}
		return "output validation failed: the response doesn't match resSchema"
	}
	if (error instanceof ApiResponseError) {
		return `response rejected: ${error.message}`
	}
	if (error instanceof RequestTimeoutError) {
		return `timed out after ${error.timeoutMs}ms`
	}
	const labels: Partial<Record<ApiErrorCategory, string>> = {
		network: `network error: couldn't reach the API (${error.message})`,
		aborted: 'aborted by the caller',
		config: `configuration error: ${error.message}`,
		action: `action failed: ${error.message}`
	}
	return labels[error.category] ?? error.message
}

function details(error: ApiError): string[] {
	if (error instanceof HttpResponseError) {
		if (isHtmlContentType(error.contentType)) {
			const title = extractHtmlTitle(error.body)
			const preview =
				error.body.length > BODY_PREVIEW
					? `${error.body.slice(0, BODY_PREVIEW)}…`
					: error.body
			return title
				? [`  response (text/html): "${title}" — ${preview}`]
				: [`  response (text/html): ${preview}`]
		}
		const body =
			error.bodyJson === undefined
				? error.body
				: previewValue(redactValue(error.bodyJson), BODY_PREVIEW)
		return body
			? [
					`  response: ${body.length > BODY_PREVIEW ? `${body.slice(0, BODY_PREVIEW)}…` : body}`
				]
			: []
	}
	if (error instanceof ResponseValidationError) {
		const lines = [renderIssueSummary(error.issues)]
		if (error.formatterFailed) {
			lines.push(
				`  response: ${previewValue(redactValue(error.rawResponse), RAW_RESPONSE_PREVIEW)}`
			)
			return lines
		}
		if (error.invalidJson) return lines

		if (isHtmlContentType(error.contentType)) {
			const body =
				typeof error.rawResponse === 'string' ? error.rawResponse : ''
			const title = extractHtmlTitle(body)
			lines.push(
				title
					? `  response (text/html): "${title}"`
					: `  response (text/html): ${previewValue(body, RAW_RESPONSE_PREVIEW)}`
			)
			return lines
		}
		if (isUnparsedJsonString(error)) {
			lines.push(
				`  response: ${previewValue(error.rawResponse, RAW_RESPONSE_PREVIEW)}`
			)
			lines.push(
				"  fix: set responseFormat: 'json' on this endpoint (or client) to parse JSON regardless of Content-Type"
			)
			return lines
		}

		if (error.rawResponse !== undefined) {
			lines.push(
				`  response: ${previewValue(redactValue(error.rawResponse), RAW_RESPONSE_PREVIEW)}`
			)
		}
		lines.push(
			'  fix: update resSchema (or resFormatter), or mark changed fields optional'
		)
		return lines
	}
	if (error instanceof RequestValidationError) {
		return [renderIssueSummary(error.issues)]
	}
	if (error instanceof ApiResponseError) {
		return [
			`  response: ${previewValue(redactValue(error.data), BODY_PREVIEW)}`
		]
	}
	if (error instanceof ActionError && error.cause instanceof Error) {
		return error.cause.stack ? [`  cause: ${error.cause.stack}`] : []
	}
	return []
}

/**
 * A multi-line, human-readable summary of an `ApiError` that says up front
 * whether the server, the caller's input, or the response shape is at fault.
 * The client logs this via `logger.error` for every failed request.
 *
 * @example
 * ✗ github.usersGet failed: output validation failed: the response doesn't match resSchema
 *   GET https://api.github.com/users/1 · HTTP 200 · attempt 1 (not retried) · 212ms
 *   [1] id: Expected number, received string
 *       value: "oops"
 *   response: {"id":"oops"}
 *   fix: update resSchema (or resFormatter), or mark changed fields optional
 */
export function describeApiError(error: ApiError): string {
	const { context } = error
	const sent =
		error.category !== 'input_validation' && error.category !== 'config'
	const meta = [
		context.url ? `${context.method} ${context.url}` : context.method
	]

	if (
		(error instanceof ResponseValidationError ||
			error instanceof ApiResponseError) &&
		error.status !== undefined
	) {
		meta.push(`HTTP ${error.status}`)
	}
	if (error instanceof ResponseValidationError && error.contentType) {
		meta.push(error.contentType.split(';', 1)[0]!.trim())
	}

	if (sent) {
		const notRetried =
			context.attempt === 0 &&
			context.maxRetries > 0 &&
			isNonRetryableApiError(error)
		meta.push(
			notRetried
				? 'attempt 1 (not retried)'
				: `attempt ${context.attempt + 1}/${context.maxRetries + 1}`
		)
	}

	meta.push(`${context.elapsedMs}ms`)

	const requestId =
		error instanceof HttpResponseError ||
		error instanceof ResponseValidationError ||
		error instanceof ApiResponseError
			? error.requestId
			: undefined
	if (requestId) {
		meta.push(`request id ${requestId}`)
	}

	return [
		`✗ ${context.endpoint} failed: ${headline(error)}`,
		`  ${meta.join(' · ')}`,
		...details(error)
	].join('\n')
}

/** Flat, primitive attributes for structured loggers and log processors. */
export function apiErrorLogAttributes(
	error: ApiError
): Record<string, string | number | boolean> {
	const { context } = error
	const attributes: Record<string, string | number | boolean> = {
		errorName: error.name,
		category: error.category,
		endpoint: context.endpoint,
		method: context.method,
		url: context.url,
		attempt: context.attempt,
		maxRetries: context.maxRetries,
		elapsedMs: context.elapsedMs
	}
	if (error instanceof HttpResponseError) {
		attributes.status = error.status
		if (error.contentType) attributes.contentType = error.contentType
		if (error.requestId) attributes.requestId = error.requestId
	}
	if (error instanceof ResponseValidationError) {
		if (error.status !== undefined) attributes.status = error.status
		if (error.contentType) attributes.contentType = error.contentType
		if (error.requestId) attributes.requestId = error.requestId
		attributes.issueCount = error.issues.length
		attributes.issues = error.validationIssues
	}
	if (error instanceof ApiResponseError) {
		if (error.status !== undefined) attributes.status = error.status
		if (error.requestId) attributes.requestId = error.requestId
	}
	if (error instanceof RequestValidationError) {
		attributes.target = error.target
		attributes.issueCount = error.issues.length
		attributes.issues = error.validationIssues
	}
	if (error instanceof RequestTimeoutError) {
		attributes.timeoutMs = error.timeoutMs
	}
	if (error instanceof NetworkError && error.code) {
		attributes.networkCode = error.code
	}
	return attributes
}

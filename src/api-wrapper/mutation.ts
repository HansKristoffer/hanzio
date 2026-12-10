import type { Result } from '../promise'
import {
	type ApiClientError,
	type ApiErrorCategory,
	type ApiResponseError,
	type HttpResponseError,
	isApiResponseError,
	isHttpResponseError
} from './errors'
import type { ApiWrapperResponse } from './types'

export type WriteClassification<TApplied, TRejected = ApiClientError> =
	| { readonly classification: 'applied'; readonly value: TApplied }
	| { readonly classification: 'rejected'; readonly rejection: TRejected }
	| {
			readonly classification: 'unknown'
			readonly reason: string
			readonly error?: unknown
	  }

export type MutationCallOptions = {
	readonly retries: 0
	readonly signal?: AbortSignal
}

type ErrorDisposition = 'pre_execution' | 'rejected_response' | 'unknown'

const CATEGORY_DISPOSITION = {
	input_validation: 'pre_execution',
	config: 'pre_execution',
	client_error: 'rejected_response',
	response_rejected: 'rejected_response',
	server_error: 'unknown',
	output_validation: 'unknown',
	network: 'unknown',
	timeout: 'unknown',
	aborted: 'unknown',
	action: 'unknown',
	unknown: 'unknown'
} as const satisfies Record<ApiErrorCategory, ErrorDisposition>

/**
 * Executes a single write endpoint through `hanzio/api-wrapper`'s `api.safe`, passing
 * `{ retries: 0 }` (and `signal` only when defined, EOPT-safe) and enforcing a total
 * `Record<ApiErrorCategory, ...>` classification table:
 * - `ok` (2xx) with `retryCount > 0` -> `{ classification: 'unknown', reason: 'retried' }`
 *   (never throws away a possibly-applied write response)
 * - `ok` (2xx) with `retryCount === 0` -> `classifyResponse(res)` (HTTP 200 is never blindly `applied`)
 * - any error with `error.context.attempt > 0` (0-based retry count in `api-wrapper`: `0` = first
 *   attempt, `>= 1` = retried) -> `{ classification: 'unknown', reason: 'retried', error }`
 * - `input_validation` | `config` on first attempt -> `rejected` (nothing sent; `send` must wrap a
 *   single endpoint call rather than a multi-call action)
 * - `client_error` (`HttpResponseError`) | `response_rejected` (`ApiResponseError`) on first
 *   attempt -> `classifyRejectedError(error)` (defaults to `unknown`)
 * - `timeout` | `network` | `aborted` | `server_error` (5xx) | `output_validation` |
 *   `action` | `unknown` | thrown error -> ALWAYS `unknown` (classifiers are never called)
 */
export function classifyApiWrite<TResponse, TApplied, TRejected>(input: {
	readonly send: (
		options: MutationCallOptions
	) => Promise<Result<ApiWrapperResponse<TResponse>, ApiClientError>>
	readonly signal?: AbortSignal | undefined
	readonly classifyResponse: (
		response: ApiWrapperResponse<TResponse>
	) => WriteClassification<TApplied, TRejected>
	readonly classifyRejectedError?: (
		error: HttpResponseError | ApiResponseError
	) => WriteClassification<never, TRejected>
	readonly classifyPreExecutionError: (error: ApiClientError) => TRejected
}): Promise<WriteClassification<TApplied, TRejected>>
export function classifyApiWrite<
	TResponse,
	TApplied,
	TRejected = ApiClientError
>(input: {
	readonly send: (
		options: MutationCallOptions
	) => Promise<Result<ApiWrapperResponse<TResponse>, ApiClientError>>
	readonly signal?: AbortSignal | undefined
	readonly classifyResponse: (
		response: ApiWrapperResponse<TResponse>
	) => WriteClassification<TApplied, TRejected>
	readonly classifyRejectedError?: (
		error: HttpResponseError | ApiResponseError
	) => WriteClassification<never, TRejected>
}): Promise<WriteClassification<TApplied, TRejected | ApiClientError>>
export async function classifyApiWrite<
	TResponse,
	TApplied,
	TRejected = ApiClientError
>(input: {
	readonly send: (
		options: MutationCallOptions
	) => Promise<Result<ApiWrapperResponse<TResponse>, ApiClientError>>
	readonly signal?: AbortSignal | undefined
	readonly classifyResponse: (
		response: ApiWrapperResponse<TResponse>
	) => WriteClassification<TApplied, TRejected>
	readonly classifyRejectedError?: (
		error: HttpResponseError | ApiResponseError
	) => WriteClassification<never, TRejected>
	readonly classifyPreExecutionError?: (error: ApiClientError) => TRejected
}): Promise<WriteClassification<TApplied, TRejected | ApiClientError>> {
	const callOptions: MutationCallOptions =
		input.signal !== undefined
			? { retries: 0, signal: input.signal }
			: { retries: 0 }

	let result: Result<ApiWrapperResponse<TResponse>, ApiClientError>
	try {
		result = await input.send(callOptions)
	} catch (error) {
		return {
			classification: 'unknown',
			reason: 'thrown',
			error
		}
	}

	if (result.ok) {
		if (result.data.retryCount > 0) {
			return {
				classification: 'unknown',
				reason: 'retried'
			}
		}
		return input.classifyResponse(result.data)
	}

	const error = result.error
	if (error.context.attempt > 0) {
		return {
			classification: 'unknown',
			reason: 'retried',
			error
		}
	}

	const disposition = CATEGORY_DISPOSITION[error.category]

	if (disposition === 'pre_execution') {
		return {
			classification: 'rejected',
			rejection: input.classifyPreExecutionError
				? input.classifyPreExecutionError(error)
				: error
		}
	}

	if (
		disposition === 'rejected_response' &&
		input.classifyRejectedError &&
		(isHttpResponseError(error) || isApiResponseError(error))
	) {
		return input.classifyRejectedError(error)
	}

	return {
		classification: 'unknown',
		reason: error.category,
		error
	}
}

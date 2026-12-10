import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { err } from '../promise'
import {
	ApiError,
	type ApiClientError,
	classifyApiWrite,
	createApiClient,
	defineAction,
	isApiResponseError,
	isHttpResponseError,
	type MutationCallOptions,
	type WriteClassification
} from '.'
import { createMockFetch, jsonResponse } from './testing'

type ChargeResult = { readonly id: string }
type DomainRejection = { readonly code: string }

function makeClient(
	fetchImpl: ReturnType<typeof createMockFetch>,
	options?: {
		readonly timeoutMs?: number
		readonly checkResponse?: (data: {
			id?: string
			status: 'approved' | 'declined'
			reason?: string
		}) => void
	}
) {
	return createApiClient({
		baseUrl: 'https://payments.example.test',
		fetch: fetchImpl,
		retryDelayMs: 0,
		...(options?.timeoutMs !== undefined
			? { timeoutMs: options.timeoutMs }
			: {}),
		endpoints: {
			charge: {
				method: 'POST',
				path: '/charges',
				reqBodySchema: z.object({ amount: z.number().positive() }),
				resSchema: z.object({
					id: z.string().optional(),
					status: z.enum(['approved', 'declined']),
					reason: z.string().optional()
				}),
				...(options?.checkResponse
					? { checkResponse: options.checkResponse }
					: {})
			}
		},
		actions: {
			failingAction: defineAction({
				handler: async () => {
					throw new Error('action handler boom')
				}
			})
		}
	})
}

describe('classifyApiWrite', () => {
	test('passes retries: 0 without signal property when omitted, and classifies 2xx responses via classifyResponse', async () => {
		const mockFetch = createMockFetch([
			jsonResponse({ id: 'chg_1', status: 'approved' }),
			jsonResponse({ status: 'declined', reason: 'insufficient_funds' })
		])
		const api = makeClient(mockFetch)
		const seenOptions: MutationCallOptions[] = []

		const applied = await classifyApiWrite({
			send: (options) => {
				seenOptions.push(options)
				return api.safe.charge({ reqBody: { amount: 100 }, ...options })
			},
			classifyResponse: (
				res
			): WriteClassification<ChargeResult, DomainRejection> =>
				res.data.status === 'approved' && res.data.id
					? { classification: 'applied', value: { id: res.data.id } }
					: {
							classification: 'rejected',
							rejection: { code: res.data.reason ?? 'declined' }
						},
			classifyPreExecutionError: (error) => ({ code: error.category })
		})

		expect(applied).toEqual({
			classification: 'applied',
			value: { id: 'chg_1' }
		})
		expect(seenOptions).toEqual([{ retries: 0 }])
		expect('signal' in seenOptions[0]!).toBe(false)

		// HTTP 200 soft-decline is never blindly classified as applied.
		const softDeclined = await classifyApiWrite({
			send: (options) =>
				api.safe.charge({ reqBody: { amount: 100 }, ...options }),
			classifyResponse: (
				res
			): WriteClassification<ChargeResult, DomainRejection> =>
				res.data.status === 'approved' && res.data.id
					? { classification: 'applied', value: { id: res.data.id } }
					: {
							classification: 'rejected',
							rejection: { code: res.data.reason ?? 'declined' }
						},
			classifyPreExecutionError: (error) => ({ code: error.category })
		})
		expect(softDeclined).toEqual({
			classification: 'rejected',
			rejection: { code: 'insufficient_funds' }
		})
	})

	test('returns unknown (reason: retried) on 2xx with retryCount > 0 without calling classifyResponse', async () => {
		const mockFetch = createMockFetch([
			jsonResponse({ error: 'slow down' }, { status: 429 }),
			jsonResponse({ id: 'chg_2', status: 'approved' })
		])
		const api = makeClient(mockFetch)
		let classifyCalled = false

		const outcome = await classifyApiWrite({
			// Deliberately ignore `options` so default retries (3) retry the 429.
			send: () => api.safe.charge({ reqBody: { amount: 50 } }),
			classifyResponse: () => {
				classifyCalled = true
				return { classification: 'applied', value: { id: 'never' } }
			}
		})

		expect(mockFetch.calls).toHaveLength(2)
		expect(classifyCalled).toBe(false)
		expect(outcome).toEqual({
			classification: 'unknown',
			reason: 'retried'
		})
	})

	test('maps input_validation and config pre-execution errors to rejected without sending', async () => {
		const mockFetch = createMockFetch([])
		const api = makeClient(mockFetch)

		// input_validation (exact TRejected overload)
		const invalidInput = await classifyApiWrite({
			send: (options) =>
				api.safe.charge({ reqBody: { amount: -10 }, ...options }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyPreExecutionError: (error): DomainRejection => ({
				code: `pre:${error.category}`
			})
		})
		expect(invalidInput).toEqual({
			classification: 'rejected',
			rejection: { code: 'pre:input_validation' }
		})
		expect(mockFetch.calls).toHaveLength(0)

		// config (widened overload without classifyPreExecutionError)
		const configFail = await classifyApiWrite({
			send: (options) =>
				api.safe.charge({
					reqBody: { amount: 10 },
					reqHeaders: { 'Content-Type': 'text/plain' },
					...options
				}),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			})
		})
		expect(configFail.classification).toBe('rejected')
		if (configFail.classification === 'rejected') {
			expect(configFail.rejection.category).toBe('config')
		}
		expect(mockFetch.calls).toHaveLength(0)
	})

	test('routes client_error (4xx) and response_rejected (checkResponse) on first attempt to classifyRejectedError and defaults to unknown', async () => {
		const fetch4xx = createMockFetch([
			jsonResponse({ code: 'invalid_card' }, { status: 422 }),
			jsonResponse({ code: 'invalid_card' }, { status: 422 })
		])
		const api4xx = makeClient(fetch4xx)

		const classified4xx = await classifyApiWrite({
			send: (options) =>
				api4xx.safe.charge({ reqBody: { amount: 10 }, ...options }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyRejectedError: (error) => {
				expect(isHttpResponseError(error, 422)).toBe(true)
				return {
					classification: 'rejected',
					rejection: { code: 'invalid_card' }
				}
			},
			classifyPreExecutionError: (error) => ({ code: error.category })
		})
		expect(classified4xx).toEqual({
			classification: 'rejected',
			rejection: { code: 'invalid_card' }
		})

		// Without classifyRejectedError, client_error defaults to unknown.
		const default4xx = await classifyApiWrite({
			send: (options) =>
				api4xx.safe.charge({ reqBody: { amount: 10 }, ...options }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			})
		})
		expect(default4xx.classification).toBe('unknown')
		if (default4xx.classification === 'unknown') {
			expect(default4xx.reason).toBe('client_error')
			expect(isHttpResponseError(default4xx.error, 422)).toBe(true)
		}

		// response_rejected via checkResponse on HTTP 200
		const fetchCheck = createMockFetch([
			jsonResponse({ status: 'declined', reason: 'risk_block' }),
			jsonResponse({ status: 'declined', reason: 'risk_block' })
		])
		const apiCheck = makeClient(fetchCheck, {
			checkResponse: (data) => {
				if (data.status === 'declined') {
					throw new Error(data.reason ?? 'declined')
				}
			}
		})

		const classifiedRejected = await classifyApiWrite({
			send: (options) =>
				apiCheck.safe.charge({ reqBody: { amount: 10 }, ...options }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyRejectedError: (error) => {
				expect(isApiResponseError(error)).toBe(true)
				return {
					classification: 'rejected',
					rejection: { code: 'risk_block' }
				}
			},
			classifyPreExecutionError: (error) => ({ code: error.category })
		})
		expect(classifiedRejected).toEqual({
			classification: 'rejected',
			rejection: { code: 'risk_block' }
		})

		const defaultRejected = await classifyApiWrite({
			send: (options) =>
				apiCheck.safe.charge({ reqBody: { amount: 10 }, ...options }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			})
		})
		expect(defaultRejected.classification).toBe('unknown')
		if (defaultRejected.classification === 'unknown') {
			expect(defaultRejected.reason).toBe('response_rejected')
			expect(isApiResponseError(defaultRejected.error)).toBe(true)
		}
	})

	test('returns unknown (reason: retried) when client_error or response_rejected follows a retry (attempt > 0)', async () => {
		// 1 retry (attempt === 1): 429 -> 409 conflict
		const fetchRetried4xx = createMockFetch([
			jsonResponse({ error: 'rate limit' }, { status: 429 }),
			jsonResponse({ error: 'duplicate' }, { status: 409 })
		])
		const apiRetried4xx = makeClient(fetchRetried4xx)
		let rejectedCalled = false

		const retried4xx = await classifyApiWrite({
			// Caller ignores options, allowing retry on 429
			send: () => apiRetried4xx.safe.charge({ reqBody: { amount: 10 } }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyRejectedError: () => {
				rejectedCalled = true
				return { classification: 'rejected', rejection: { code: 'duplicate' } }
			}
		})
		expect(fetchRetried4xx.calls).toHaveLength(2)
		expect(rejectedCalled).toBe(false)
		expect(retried4xx.classification).toBe('unknown')
		if (retried4xx.classification === 'unknown') {
			expect(retried4xx.reason).toBe('retried')
			expect(isHttpResponseError(retried4xx.error, 409)).toBe(true)
		}

		// 1 retry (attempt === 1): 429 -> 200 rejected by checkResponse
		const fetchRetriedCheck = createMockFetch([
			jsonResponse({ error: 'rate limit' }, { status: 429 }),
			jsonResponse({ status: 'declined', reason: 'already_charged' })
		])
		const apiRetriedCheck = makeClient(fetchRetriedCheck, {
			checkResponse: (data) => {
				if (data.status === 'declined') throw new Error('already_charged')
			}
		})

		const retriedCheck = await classifyApiWrite({
			send: () => apiRetriedCheck.safe.charge({ reqBody: { amount: 10 } }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyRejectedError: () => {
				rejectedCalled = true
				return {
					classification: 'rejected',
					rejection: { code: 'already_charged' }
				}
			}
		})
		expect(fetchRetriedCheck.calls).toHaveLength(2)
		expect(rejectedCalled).toBe(false)
		expect(retriedCheck.classification).toBe('unknown')
		if (retriedCheck.classification === 'unknown') {
			expect(retriedCheck.reason).toBe('retried')
			expect(isApiResponseError(retriedCheck.error)).toBe(true)
		}

		// 1 retry (attempt === 1): 429 -> onRetry replaces Content-Type -> ConfigError on retry
		const fetchRetriedConfig = createMockFetch([
			jsonResponse({ error: 'rate limit' }, { status: 429 })
		])
		const apiRetriedConfig = createApiClient({
			baseUrl: 'https://payments.example.test',
			fetch: fetchRetriedConfig,
			retryDelayMs: 0,
			onRetry: () => ({ headers: { 'Content-Type': 'text/plain' } }),
			endpoints: {
				charge: {
					method: 'POST',
					path: '/charges',
					reqBodySchema: z.object({ amount: z.number().positive() }),
					resSchema: z.object({ status: z.enum(['approved', 'declined']) })
				}
			}
		})
		const retriedConfig = await classifyApiWrite({
			send: () => apiRetriedConfig.safe.charge({ reqBody: { amount: 10 } }),
			classifyResponse: () => ({
				classification: 'applied',
				value: { id: 'unused' }
			}),
			classifyPreExecutionError: () => {
				rejectedCalled = true
				return { code: 'should-not-run' }
			}
		})
		expect(fetchRetriedConfig.calls).toHaveLength(1)
		expect(rejectedCalled).toBe(false)
		expect(retriedConfig.classification).toBe('unknown')
		if (retriedConfig.classification === 'unknown') {
			expect(retriedConfig.reason).toBe('retried')
		}
	})

	test('maps server_error, output_validation, network, timeout, aborted, action, unknown, and thrown errors to unknown without calling classifiers', async () => {
		let classifierCalls = 0
		const failIfCalled = () => {
			classifierCalls++
			return { classification: 'applied' as const, value: { id: 'never' } }
		}
		const failRejectedIfCalled = () => {
			classifierCalls++
			return {
				classification: 'rejected' as const,
				rejection: { code: 'never' }
			}
		}

		// server_error (5xx)
		const api500 = makeClient(
			createMockFetch([jsonResponse({ error: 'down' }, { status: 500 })])
		)
		const r500 = await classifyApiWrite({
			send: (o) => api500.safe.charge({ reqBody: { amount: 10 }, ...o }),
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(r500.classification).toBe('unknown')
		expect(r500.classification === 'unknown' && r500.reason).toBe(
			'server_error'
		)

		// output_validation (invalid response shape)
		const apiBadOut = makeClient(
			createMockFetch([jsonResponse({ status: 'unexpected_value' })])
		)
		const rBadOut = await classifyApiWrite({
			send: (o) => apiBadOut.safe.charge({ reqBody: { amount: 10 }, ...o }),
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rBadOut.classification).toBe('unknown')
		expect(rBadOut.classification === 'unknown' && rBadOut.reason).toBe(
			'output_validation'
		)

		// network
		const apiNet = makeClient(
			createMockFetch(() => Promise.reject(new TypeError('fetch failed')))
		)
		const rNet = await classifyApiWrite({
			send: (o) => apiNet.safe.charge({ reqBody: { amount: 10 }, ...o }),
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rNet.classification).toBe('unknown')
		expect(rNet.classification === 'unknown' && rNet.reason).toBe('network')

		// timeout
		const apiTimeout = makeClient(
			createMockFetch(
				(request) =>
					new Promise<Response>((_resolve, reject) => {
						request.signal.addEventListener('abort', () =>
							reject(request.signal.reason)
						)
					})
			),
			{ timeoutMs: 15 }
		)
		const rTimeout = await classifyApiWrite({
			send: (o) => apiTimeout.safe.charge({ reqBody: { amount: 10 }, ...o }),
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rTimeout.classification).toBe('unknown')
		expect(rTimeout.classification === 'unknown' && rTimeout.reason).toBe(
			'timeout'
		)

		// aborted (also verifies EOPT signal pass-through)
		const controller = new AbortController()
		controller.abort(new Error('cancelled'))
		let forwardedSignal: AbortSignal | undefined
		const apiAborted = makeClient(
			createMockFetch(() =>
				Promise.resolve(jsonResponse({ status: 'approved' }))
			)
		)
		const rAborted = await classifyApiWrite({
			signal: controller.signal,
			send: (o) => {
				forwardedSignal = o.signal
				return apiAborted.safe.charge({ reqBody: { amount: 10 }, ...o })
			},
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(forwardedSignal).toBe(controller.signal)
		expect(rAborted.classification).toBe('unknown')
		expect(rAborted.classification === 'unknown' && rAborted.reason).toBe(
			'aborted'
		)

		// action
		const apiAction = makeClient(createMockFetch([]))
		const rAction = await classifyApiWrite({
			send: async () => {
				const res = await apiAction.safe.failingAction()
				if (res.ok) {
					return {
						ok: true,
						data: {
							data: { status: 'approved' as const },
							requestBodySizeMb: 0,
							responseSizeMb: 0,
							responseTimeMs: 0,
							httpStatus: 200,
							retryCount: 0,
							headers: {}
						},
						error: null
					}
				}
				return res
			},
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rAction.classification).toBe('unknown')
		expect(rAction.classification === 'unknown' && rAction.reason).toBe(
			'action'
		)

		// unknown (base ApiError)
		const baseApiError = new ApiError('mystery', {
			endpoint: 'charge',
			method: 'POST',
			url: 'https://payments.example.test/charges',
			attempt: 0,
			maxRetries: 0,
			elapsedMs: 1
		})
		const rUnknown = await classifyApiWrite({
			send: async () => err(baseApiError as unknown as ApiClientError),
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rUnknown.classification).toBe('unknown')
		expect(rUnknown.classification === 'unknown' && rUnknown.reason).toBe(
			'unknown'
		)

		// thrown transport/middleware error
		const boom = new Error('middleware exploded')
		const rThrown = await classifyApiWrite({
			send: async () => {
				throw boom
			},
			classifyResponse: failIfCalled,
			classifyRejectedError: failRejectedIfCalled
		})
		expect(rThrown).toEqual({
			classification: 'unknown',
			reason: 'thrown',
			error: boom
		})

		expect(classifierCalls).toBe(0)
	})

	test('overload return types stay exact with classifyPreExecutionError and widen without it', () => {
		const mockFetch = createMockFetch([])
		const api = makeClient(mockFetch)

		const _typeCheck = async (signal?: AbortSignal) => {
			const exact = await classifyApiWrite({
				signal,
				send: (options) =>
					api.safe.charge({ reqBody: { amount: 10 }, ...options }),
				classifyResponse: (): WriteClassification<
					ChargeResult,
					DomainRejection
				> => ({ classification: 'applied', value: { id: '1' } }),
				classifyRejectedError: () => ({
					classification: 'rejected',
					rejection: { code: 'declined' }
				}),
				classifyPreExecutionError: (error): DomainRejection => ({
					code: error.category
				})
			})
			if (exact.classification === 'rejected') {
				const exactRejection: DomainRejection = exact.rejection
				void exactRejection
			}

			const widened = await classifyApiWrite({
				send: (options) =>
					api.safe.charge({ reqBody: { amount: 10 }, ...options }),
				classifyResponse: (): WriteClassification<
					ChargeResult,
					DomainRejection
				> => ({ classification: 'applied', value: { id: '1' } }),
				classifyRejectedError: () => ({
					classification: 'rejected',
					rejection: { code: 'declined' }
				})
			})
			if (widened.classification === 'rejected') {
				const unionRejection: DomainRejection | ApiClientError =
					widened.rejection
				// @ts-expect-error without classifyPreExecutionError, rejection includes ApiClientError
				const _tooNarrow: DomainRejection = widened.rejection
				void unionRejection
				void _tooNarrow
			}
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

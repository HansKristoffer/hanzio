import type { ApiClientError, ApiError } from './errors'
import type { ApiClientConfig } from './types'
import type { ApiErrorContext } from './shared'
import { apiErrorLogAttributes, describeApiError } from './describe'
import { defaultRedactContext } from './redaction'

type ErrorHookConfig = Pick<
	// biome-ignore lint/suspicious/noExplicitAny: accepts any client error schema typing
	ApiClientConfig<never, never, any, any, any>,
	'logger' | 'onError' | 'redact'
>

// Track redaction and reporting separately so middleware always sees redacted
// errors, while onError and logger.error only fire once an error escapes.
const redactedErrors = new WeakSet<ApiError>()
const reportedErrors = new WeakSet<ApiError>()

export function applyErrorContextRedaction(
	ctx: ApiErrorContext,
	// biome-ignore lint/suspicious/noExplicitAny: accepts any client error schema typing
	config: Pick<ApiClientConfig<never, never, any, any, any>, 'redact'>
): ApiErrorContext {
	const base = defaultRedactContext(ctx)
	return config.redact ? config.redact(base) : base
}

export function redactApiError(
	err: ApiError,
	// biome-ignore lint/suspicious/noExplicitAny: accepts any client error schema typing
	config: Pick<ApiClientConfig<never, never, any, any, any>, 'redact'>
): ApiError {
	if (redactedErrors.has(err)) return err
	redactedErrors.add(err)

	const rawUrl = err.context.url
	err.context = applyErrorContextRedaction(err.context, config)
	// Messages were built from the raw URL; keep redacted query values out of them.
	if (rawUrl && rawUrl !== err.context.url) {
		err.message = err.message.split(rawUrl).join(err.context.url)
	}
	return err
}

export async function reportApiError(
	err: ApiError,
	config: ErrorHookConfig
): Promise<ApiError> {
	redactApiError(err, config)
	if (reportedErrors.has(err)) return err
	reportedErrors.add(err)

	try {
		await config.onError?.(err as ApiClientError)
	} catch {
		// A throwing hook must not replace the request's error or skip logging.
	}
	config.logger?.error?.(describeApiError(err), apiErrorLogAttributes(err))
	return err
}

import type { ApiClientError, ApiError } from './errors'
import type { ApiClientConfig } from './types'
import type { ApiErrorContext } from './shared'
import { apiErrorLogAttributes, describeApiError } from './describe'
import { defaultRedactContext } from './redaction'

type ErrorHookConfig = Pick<
	ApiClientConfig<never, never>,
	'logger' | 'onError' | 'redact'
>

// An ApiError thrown inside an action may pass through both invokeEndpoint and
// invokeAction; track reported instances so onError and logger.error fire once.
const reportedErrors = new WeakSet<ApiError>()

export function applyErrorContextRedaction(
	ctx: ApiErrorContext,
	config: Pick<ApiClientConfig<never, never>, 'redact'>
): ApiErrorContext {
	const base = defaultRedactContext(ctx)
	return config.redact ? config.redact(base) : base
}

export async function reportApiError(
	err: ApiError,
	config: ErrorHookConfig
): Promise<ApiError> {
	if (reportedErrors.has(err)) return err
	reportedErrors.add(err)

	const rawUrl = err.context.url
	err.context = applyErrorContextRedaction(err.context, config)
	// Messages were built from the raw URL; keep redacted query values out of them.
	if (rawUrl && rawUrl !== err.context.url) {
		err.message = err.message.split(rawUrl).join(err.context.url)
	}
	try {
		await config.onError?.(err as ApiClientError)
	} catch {
		// A throwing hook must not replace the request's error or skip logging.
	}
	config.logger?.error?.(describeApiError(err), apiErrorLogAttributes(err))
	return err
}

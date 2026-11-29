import type { z } from 'zod'
import type {
	ApiEndpoint,
	CheckResponseContext,
	HttpMethod,
	PathParamNames,
	QueryParams,
	RequestBodyFormat
} from './types'

type ParamSchemaForPath<TPath> = [PathParamNames<TPath>] extends [never]
	? z.ZodType
	: z.ZodType<Record<PathParamNames<TPath>, string | number>>

type EndpointConstraint =
	| (Omit<ApiEndpoint, 'checkResponse' | 'reqBodySchema' | 'reqBodyFormat'> & {
			method: 'GET' | 'HEAD'
			reqBodySchema?: never
			reqBodyFormat?: never
	  })
	| (Omit<ApiEndpoint, 'checkResponse' | 'reqBodySchema' | 'reqBodyFormat'> & {
			method: Exclude<HttpMethod, 'GET' | 'HEAD'>
			reqBodyFormat: 'urlencoded'
			reqBodySchema?: z.ZodType<QueryParams | URLSearchParams | undefined>
	  })
	| (Omit<ApiEndpoint, 'checkResponse' | 'reqBodyFormat'> & {
			method: Exclude<HttpMethod, 'GET' | 'HEAD'>
			reqBodyFormat?: Exclude<RequestBodyFormat, 'urlencoded'>
	  })

/**
 * Defines an endpoint with full inference, as an alternative to
 * `satisfies ApiEndpoint`:
 * - a literal `path` types its `:params` (making `reqParams` required when
 *   there's no `reqParamsSchema`, and checking `reqParamsSchema` keys match),
 * - `GET` and `HEAD` reject `reqBodySchema` and `reqBodyFormat`,
 * - `resFormatter` must return what `resSchema` accepts,
 * - `checkResponse` receives the parsed `resSchema` output,
 * - a literal `baseApiUrl` is checked against the client's `baseApiUrls`.
 *
 * @example
 * export const usersGet = defineEndpoint({
 *   method: 'GET',
 *   path: '/users/:userId',
 *   resSchema: User
 * })
 */
// `TRes` is inferred from `resSchema` before the callbacks are typed, and the
// constraint omits `checkResponse` so its untyped `ApiEndpoint` signature
// doesn't override the one below.
export function defineEndpoint<
	const TEndpoint extends EndpointConstraint,
	TRes extends z.ZodType = TEndpoint['resSchema']
>(
	endpoint: TEndpoint & {
		resSchema: TRes
		reqParamsSchema?: ParamSchemaForPath<TEndpoint['path']>
		reqQuerySchema?: z.ZodType<QueryParams | undefined>
		reqHeadersSchema?: z.ZodType<Record<string, string | undefined> | undefined>
		resFormatter?: (
			data: unknown,
			headers: Record<string, string>
		) => z.input<TRes> | Promise<z.input<TRes>>
		checkResponse?:
			| ((
					data: z.output<TRes>,
					context: CheckResponseContext
			  ) => void | Promise<void>)
			| false
	}
): TEndpoint {
	return endpoint
}

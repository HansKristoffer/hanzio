import type { z } from 'zod'
import type { Result } from '../promise'
import type {
	ApiClientError,
	ApiError,
	HttpErrorSchemaMap,
	HttpResponseError
} from './errors'
import type {
	ApiErrorContext,
	BaseApiUrl,
	HttpMethod,
	PathParams,
	QueryParams,
	RequestBodyFormat,
	RequestMeta,
	ResponseFormat
} from './shared'

export type ErrorSchemas = Readonly<Record<number, z.ZodType>>

type ParsedErrorSchemas<TSchemas> = TSchemas extends ErrorSchemas
	? { readonly [K in keyof TSchemas & number]: z.output<TSchemas[K]> }
	: Record<never, never>

type MergeErrorSchemaMaps<TClientMap, TEndpointMap> = {
	readonly [K in
		| (keyof TClientMap & number)
		| (keyof TEndpointMap & number)]: K extends keyof TEndpointMap
		? TEndpointMap[K]
		: K extends keyof TClientMap
			? TClientMap[K]
			: never
}

type HasErrorSchemaMap<TMap> = [keyof TMap & number] extends [never]
	? false
	: true

export type EndpointHttpError<
	TEndpoint extends ApiEndpoint,
	TClientSchemas extends ErrorSchemas | undefined = undefined,
	TClientSchema extends z.ZodType | undefined = undefined
> =
	MergeErrorSchemaMaps<
		ParsedErrorSchemas<TClientSchemas>,
		ParsedErrorSchemas<TEndpoint['errorSchemas']>
	> extends infer TMap extends HttpErrorSchemaMap
		? TEndpoint['errorSchema'] extends false
			? HasErrorSchemaMap<TMap> extends true
				? HttpResponseError<TMap, never>
				: HttpResponseError
			: TEndpoint['errorSchema'] extends z.ZodType
				? HttpResponseError<TMap, z.output<TEndpoint['errorSchema']>>
				: TClientSchema extends z.ZodType
					? HttpResponseError<TMap, z.output<TClientSchema>>
					: HasErrorSchemaMap<TMap> extends true
						? HttpResponseError<TMap, never>
						: HttpResponseError
		: HttpResponseError

export type UnwrapResponseContext = {
	endpoint: string
	method: HttpMethod
	url: string
	httpStatus: number
	/** Response headers keyed by lowercase name. */
	headers: Record<string, string>
	attempt: number
	meta?: RequestMeta
}

export type UnwrapResponseFn = (
	data: unknown,
	context: UnwrapResponseContext
) => unknown | Promise<unknown>

export interface ApiEndpoint<
	TReqBody extends z.ZodType | undefined = z.ZodType | undefined,
	TReqParams extends z.ZodType | undefined = z.ZodType | undefined,
	TReqQuery extends z.ZodType | undefined = z.ZodType | undefined,
	TReqHeaders extends z.ZodType | undefined = z.ZodType | undefined,
	TResponse extends z.ZodType = z.ZodType
> {
	method: HttpMethod
	path: string | ((baseUrl: string) => string)
	reqBodySchema?: TReqBody
	reqParamsSchema?: TReqParams
	reqQuerySchema?: TReqQuery
	reqHeadersSchema?: TReqHeaders
	resSchema: TResponse
	baseApiUrl?: string
	reqBodyFormat?: RequestBodyFormat
	/** How to read the response body before `unwrapResponse`/`resFormatter`/`resSchema`. */
	responseFormat?: ResponseFormat
	defaultHeaders?: Record<string, string>
	/** Per-endpoint timeout override in ms (overridden by per-call `timeoutMs`). */
	timeoutMs?: number
	/** Per-endpoint cumulative deadline across all attempts and retry waits (overridden by per-call `totalTimeoutMs`). */
	totalTimeoutMs?: number
	/** Per-endpoint retry count override (overridden by per-call `retries`). */
	retries?: number
	/**
	 * Replaces the client's `errorSchema` for this endpoint; `false` skips it.
	 * Non-matching HTTP error bodies degrade gracefully (`parsedBody` is `undefined`).
	 */
	errorSchema?: z.ZodType | false
	/**
	 * Status-keyed Zod schemas for HTTP error responses (e.g. `{ 409: ConflictSchema }`).
	 * Overrides client-level `errorSchemas` / `errorSchema` for matching statuses.
	 */
	errorSchemas?: ErrorSchemas
	/**
	 * Replaces the client's `unwrapResponse` for this endpoint; `false` skips it.
	 * Runs before `resFormatter` and `resSchema`.
	 */
	unwrapResponse?: UnwrapResponseFn | false
	/** Reshapes the raw body before `resSchema` parses it, so it returns the schema's input type. */
	resFormatter?: (
		data: unknown,
		headers: Record<string, string>
	) => z.input<TResponse> | Promise<z.input<TResponse>>
	reqDefaultQueryParams?: QueryParams
	doNotEncodeQueryParams?: boolean
	/**
	 * Safe to send twice. POST and PATCH default to `false`, so the default
	 * retry policy retries them only on `429`; `true` gives them the full policy.
	 */
	idempotent?: boolean
	/**
	 * Replaces the client's `checkResponse` for this endpoint; `false` skips it.
	 * `defineEndpoint` types `data` as the parsed `resSchema` output.
	 */
	checkResponse?:
		| ((
				// biome-ignore lint/suspicious/noExplicitAny: typed per endpoint by defineEndpoint
				data: any,
				context: CheckResponseContext
		  ) => void | Promise<void>)
		| false
}

export interface ApiWrapperResponse<T> {
	data: T
	requestBodySizeMb: number
	responseSizeMb: number
	responseTimeMs: number
	httpStatus: number
	retryCount: number
	/** Response headers of the final attempt, keyed by lowercase name. */
	headers: Record<string, string>
}

export type RetryContext = {
	error?: unknown
	response?: Response
	retryCount: number
	maxRetries: number
	endpoint?: string
	method?: HttpMethod
	url?: string
	/** The endpoint's `idempotent`, else `false` for POST and PATCH and `true` otherwise. */
	idempotent?: boolean
}

export type OnRetryContext = RetryContext & {
	delayMs: number
	nextAttempt: number
	/** Outgoing request headers for the next attempt. */
	headers: Record<string, string>
	signal?: AbortSignal
	meta?: RequestMeta
}

export type RetryInterceptorResult =
	| {
			/** Replaces outgoing headers for the next attempt (e.g. refreshed auth). */
			headers?: Record<string, string>
			/** Overrides the retry wait in ms (e.g. `0` for an immediate 401 refresh). */
			delayMs?: number
	  }
	| void
	| undefined

export type RequestInterceptorResult =
	| {
			headers?: Record<string, string>
			body?: unknown
	  }
	| void
	| undefined

export type OnRequestContext = {
	endpoint: string
	method: HttpMethod
	url: string
	headers: Record<string, string>
	body: unknown
	meta?: RequestMeta
}

export type OnResponseContext = {
	endpoint: string
	method: HttpMethod
	url: string
	response: Response
	attempt: number
	meta?: RequestMeta
}

export type ActionCache = {
	<T>(
		key: string,
		fn: () => Promise<T> | T,
		options?: { ttlMs?: number }
	): Promise<T>
	get<T>(key: string): T | undefined
	set<T>(key: string, value: T, options?: { ttlMs?: number }): void
	invalidate(key: string): void
	clear(): void
}

export type ActionInvokeOptions = {
	signal?: AbortSignal
	meta?: RequestMeta
}

// biome-ignore lint/suspicious/noExplicitAny: TApi defaults to any so plain ApiAction stays open
export type ActionContext<TInput, TApi = any> = {
	input: TInput
	api: TApi
	signal?: AbortSignal
	meta?: RequestMeta
	logger?: Pick<Console, 'debug' | 'error'>
	cache: ActionCache
}

// biome-ignore lint/suspicious/noExplicitAny: variance-friendly bounds
export interface ApiAction<TInput = any, TOutput = any> {
	handler: (ctx: ActionContext<TInput>) => Promise<TOutput> | TOutput
	/** Validates the caller's input at runtime; `handler` receives the parsed output. */
	readonly input?: z.ZodType
	/** When true, the action accepts only optional `{ signal, meta }`; input is always `undefined`. */
	readonly noRuntimeInput?: boolean
}

type ActionDefinition<TInput, TOutput, TApi> = {
	handler: (ctx: ActionContext<TInput, TApi>) => Promise<TOutput> | TOutput
}

type SchemaActionDefinition<TSchema extends z.ZodType, TOutput, TApi> = {
	input: TSchema
	handler: (
		ctx: ActionContext<z.output<TSchema>, TApi>
	) => Promise<TOutput> | TOutput
}

export type DefineAction<TApi> = {
	/** Input validated by a Zod schema: callers pass `z.input`, the handler gets `z.output`. */
	<TSchema extends z.ZodType, TOutput>(
		def: SchemaActionDefinition<TSchema, TOutput, TApi>
	): ApiAction<z.input<TSchema>, TOutput>
	<TOutput>(
		def: ActionDefinition<undefined, TOutput, TApi>
	): ApiAction<undefined, TOutput>
	<TInput>(): <TOutput>(
		def: ActionDefinition<TInput, TOutput, TApi>
	) => ApiAction<TInput, TOutput>
}

// biome-ignore lint/suspicious/noExplicitAny: variance-friendly inference
type ActionInput<A> = A extends ApiAction<infer I, any> ? I : never
// biome-ignore lint/suspicious/noExplicitAny: variance-friendly inference
export type ActionOutput<A> = A extends ApiAction<any, infer O> ? O : never

export type ActionArgs<A> = [ActionInput<A>] extends [undefined]
	? [options?: ActionInvokeOptions]
	: AcceptsEmptyObject<ActionInput<A>> extends true
		? [input?: ActionInput<A>, options?: ActionInvokeOptions]
		: AcceptsUndefined<ActionInput<A>> extends true
			? [input?: ActionInput<A>, options?: ActionInvokeOptions]
			: [input: ActionInput<A>, options?: ActionInvokeOptions]

// Tail-recursive (accumulator) to stay under TypeScript's recursion limit.
type CharsOf<
	S extends string,
	Acc extends string = never
> = S extends `${infer C}${infer Rest}` ? CharsOf<Rest, Acc | C> : Acc
type IdentStart =
	CharsOf<'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_'>
type WordChar = IdentStart | CharsOf<'0123456789'>
type TakeWord<
	S extends string,
	Acc extends string = ''
> = S extends `${infer C}${infer Rest}`
	? C extends WordChar
		? TakeWord<Rest, `${Acc}${C}`>
		: Acc
	: Acc

/**
 * `:name` placeholders in a literal path, matching the runtime rule (a letter
 * or `_`, then word characters, so ports like `:8080` don't count).
 * `never` for non-literal paths.
 */
export type PathParamNames<TPath> = TPath extends string
	? string extends TPath
		? never
		: TPath extends `${string}:${infer Rest}`
			?
					| (Rest extends `${IdentStart}${string}` ? TakeWord<Rest> : never)
					| PathParamNames<Rest>
			: never
	: never

type EndpointPathParamNames<TEndpoint extends ApiEndpoint> = PathParamNames<
	TEndpoint['path']
>

// `unknown extends T` guards `z.unknown()` / `z.any()` so they stay required.
type AcceptsEmptyObject<T> = unknown extends T
	? false
	: Record<never, never> extends T
		? true
		: false

type AcceptsUndefined<T> = unknown extends T
	? false
	: undefined extends T
		? true
		: false

type IsRequiredObjectSchema<S> = S extends z.ZodType
	? AcceptsEmptyObject<z.input<S>> extends true
		? false
		: AcceptsUndefined<z.input<S>> extends true
			? false
			: true
	: false

type IsRequiredBodySchema<S> = S extends z.ZodType
	? AcceptsUndefined<z.input<S>> extends true
		? false
		: true
	: false

type SchemaInputKeys<TEndpoint extends ApiEndpoint> =
	| (IsRequiredBodySchema<TEndpoint['reqBodySchema']> extends true
			? 'reqBody'
			: never)
	| (IsRequiredObjectSchema<TEndpoint['reqQuerySchema']> extends true
			? 'reqQuery'
			: never)
	| (IsRequiredObjectSchema<TEndpoint['reqHeadersSchema']> extends true
			? 'reqHeaders'
			: never)
	| (TEndpoint['reqParamsSchema'] extends z.ZodType
			? IsRequiredObjectSchema<TEndpoint['reqParamsSchema']> extends true
				? 'reqParams'
				: [EndpointPathParamNames<TEndpoint>] extends [never]
					? never
					: 'reqParams'
			: [EndpointPathParamNames<TEndpoint>] extends [never]
				? never
				: 'reqParams')

// Callers pass what the schemas accept (`z.input`): fields with `.default()`
// are optional and transforms take their pre-transform type.
type SchemaInputs<TEndpoint extends ApiEndpoint> = {
	reqBody: TEndpoint['reqBodySchema'] extends z.ZodType
		? z.input<TEndpoint['reqBodySchema']>
		: unknown
	reqParams: TEndpoint['reqParamsSchema'] extends z.ZodType
		? z.input<TEndpoint['reqParamsSchema']>
		: [EndpointPathParamNames<TEndpoint>] extends [never]
			? PathParams
			: Record<EndpointPathParamNames<TEndpoint>, string | number>
	reqQuery: TEndpoint['reqQuerySchema'] extends z.ZodType
		? z.input<TEndpoint['reqQuerySchema']>
		: QueryParams
	reqHeaders: TEndpoint['reqHeadersSchema'] extends z.ZodType
		? z.input<TEndpoint['reqHeadersSchema']>
		: Record<string, string>
}

type Prettify<T> = { [K in keyof T]: T[K] } & {}

type HasStaticPathWithoutParams<TEndpoint extends ApiEndpoint> =
	TEndpoint['reqParamsSchema'] extends z.ZodType
		? false
		: TEndpoint['path'] extends string
			? string extends TEndpoint['path']
				? false
				: [EndpointPathParamNames<TEndpoint>] extends [never]
					? true
					: false
			: false

type DisallowedInputKeys<TEndpoint extends ApiEndpoint> =
	| (TEndpoint['method'] extends 'GET' | 'HEAD' ? 'reqBody' : never)
	| (HasStaticPathWithoutParams<TEndpoint> extends true ? 'reqParams' : never)

type AllowedSchemaInputs<TEndpoint extends ApiEndpoint> = Omit<
	SchemaInputs<TEndpoint>,
	DisallowedInputKeys<TEndpoint>
>

type CommonRequestOptions = {
	url?: string
	signal?: AbortSignal
	timeoutMs?: number
	totalTimeoutMs?: number
	retries?: number
	fetch?: FetchLike
	meta?: RequestMeta
}

export type RequestInput<TEndpoint extends ApiEndpoint> = Prettify<
	Pick<
		AllowedSchemaInputs<TEndpoint>,
		Extract<SchemaInputKeys<TEndpoint>, keyof AllowedSchemaInputs<TEndpoint>>
	> &
		Partial<Omit<AllowedSchemaInputs<TEndpoint>, SchemaInputKeys<TEndpoint>>> &
		CommonRequestOptions
>

type RequestArgs<TEndpoint extends ApiEndpoint> =
	Extract<
		SchemaInputKeys<TEndpoint>,
		keyof AllowedSchemaInputs<TEndpoint>
	> extends never
		? [input?: RequestInput<TEndpoint>]
		: [input: RequestInput<TEndpoint>]

export type ApiClient<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction> = Record<never, never>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = {
	request: [keyof A] extends [never]
		? <K extends keyof T>(
				endpointKey: K,
				...args: RequestArgs<T[K]>
			) => Promise<ApiWrapperResponse<EndpointResponse<T[K]>>>
		: {
				<K extends keyof T>(
					endpointKey: K,
					...args: RequestArgs<T[K]>
				): Promise<ApiWrapperResponse<EndpointResponse<T[K]>>>
				<K extends keyof A>(
					actionKey: K,
					...args: ActionArgs<A[K]>
				): Promise<ActionOutput<A[K]>>
			}
	cache: ActionCache
	/**
	 * Derives a lightweight scoped client over the same endpoints and actions,
	 * merging `defaultHeaders`, `meta`, `signal`, `use`, `useAttempt`, and `baseApiUrls`.
	 */
	with: (
		overrides: ClientOverrides
	) => ApiClient<T, A, TErrorSchemas, TErrorSchema>
	/**
	 * The same endpoints and actions, resolving to `Result` instead of throwing
	 * `ApiError`s. Narrow on `result.error.category` or `isHttpResponseError(result.error, status)`.
	 * Other errors (bugs in hooks or middleware) still throw.
	 */
	safe: {
		[K in keyof T]: (
			...args: RequestArgs<T[K]>
		) => Promise<
			Result<
				ApiWrapperResponse<EndpointResponse<T[K]>>,
				ApiClientError<EndpointHttpError<T[K], TErrorSchemas, TErrorSchema>>
			>
		>
	} & ([keyof A] extends [never]
		? unknown
		: {
				[K in keyof A]: (
					...args: ActionArgs<A[K]>
				) => Promise<Result<ActionOutput<A[K]>, ApiClientError>>
			})
} & {
	[K in keyof T]: (
		...args: RequestArgs<T[K]>
	) => Promise<ApiWrapperResponse<EndpointResponse<T[K]>>>
} & ([keyof A] extends [never]
		? unknown
		: {
				[K in keyof A]: (
					...args: ActionArgs<A[K]>
				) => Promise<ActionOutput<A[K]>>
			})

/**
 * Any client, for helpers that accept whichever client they're given. Call
 * endpoints through `request` or `safe`; results are `unknown`.
 */
export type AnyApiClient = {
	// Method syntax keeps the key parameter bivariant, so any client fits.
	// biome-ignore lint/suspicious/noExplicitAny: accepts every client's argument shapes
	request(key: string, ...args: any[]): Promise<unknown>
	cache: ActionCache
	with(overrides: ClientOverrides): AnyApiClient
	// biome-ignore lint/suspicious/noExplicitAny: accepts every client's argument shapes
	safe: Record<string, (...args: any[]) => Promise<Result<unknown, ApiError>>>
}

/** Parsed response data of an endpoint definition (`z.output` of `resSchema`). */
export type EndpointResponse<TEndpoint extends ApiEndpoint> = z.output<
	TEndpoint['resSchema']
>

/** Request input for an endpoint definition (`reqBody`, `reqParams`, …). */
export type EndpointRequest<TEndpoint extends ApiEndpoint> =
	RequestInput<TEndpoint>

type ClientReservedKeys = 'request' | 'cache' | 'safe' | 'with'

/** Endpoint and action keys of a client (excludes `request`, `cache`, `safe`). */
export type ClientMethodKey<TClient> = Exclude<
	keyof TClient,
	ClientReservedKeys
>

/** Response data of a client method: `InferResponse<typeof api, 'usersGet'>`. */
export type InferResponse<
	TClient,
	K extends ClientMethodKey<TClient>
> = TClient[K] extends (...args: never[]) => Promise<infer R>
	? R extends ApiWrapperResponse<infer D>
		? D
		: R
	: never

/** First argument of a client method: `InferRequest<typeof api, 'usersGet'>`. */
export type InferRequest<
	TClient,
	K extends ClientMethodKey<TClient>
> = TClient[K] extends (...args: infer P) => unknown
	? NonNullable<P[0]> extends infer I
		? I extends Record<string, unknown>
			? Prettify<I>
			: I
		: never
	: never

export type ActionsFactoryHelpers<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction> = Record<never, never>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = {
	api: ApiClient<T, A, TErrorSchemas, TErrorSchema>
	defineAction: DefineAction<ApiClient<T, A, TErrorSchemas, TErrorSchema>>
}

/** Any fetch-compatible function; avoids Bun's `typeof fetch` extras like `preconnect`. */
export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit
) => Promise<Response>

export type ApiMiddlewareContext = {
	/** The client's `name`, when set. */
	client?: string
	/** The endpoint key, e.g. `usersGet`. */
	endpoint: string
	/** The endpoint's path template when it is a string (e.g. `'/users/:userId'`). */
	path?: string
	method: HttpMethod
	/** Full URL including the query string. */
	url: string
	/** Outgoing headers. Mutate or replace before `next()` to update outgoing headers. */
	headers: Record<string, string>
	/** Outgoing request body before serialization, when present. */
	body?: unknown
	/**
	 * Populated after parsing/unwrapping/formatting and before `resSchema` strips
	 * unknown keys, for dev/inspection middleware.
	 */
	rawResponse?: unknown
	/** Effective abort signal for the request (caller signal, scoped signal, and `totalTimeoutMs`). */
	signal?: AbortSignal
	meta?: RequestMeta
}

/**
 * Wraps one logical request: `onRequest`, every retry attempt, validation and
 * `checkResponse`. Call `next()` to continue; errors it throws are redacted
 * `ApiError`s, and `onError`/`logger.error` run only if an `ApiError` escapes
 * the outermost middleware.
 */
export type ApiMiddleware = (
	context: ApiMiddlewareContext,
	next: () => Promise<ApiWrapperResponse<unknown>>
) => Promise<ApiWrapperResponse<unknown>>

export type ApiAttemptContext = {
	/** The client's `name`, when set. */
	client?: string
	/** The endpoint key, e.g. `usersGet`. */
	endpoint: string
	/** The endpoint's path template when it is a string (e.g. `'/users/:userId'`). */
	path?: string
	method: HttpMethod
	/** Full URL including the query string. */
	url: string
	/** Outgoing headers for this attempt. Mutate or replace before `next()`. */
	headers: Record<string, string>
	/** Outgoing request body before serialization, when present. */
	body?: unknown
	/** 0-based attempt index (`0` for the first try, `1` for the first retry, …). */
	attempt: number
	maxRetries: number
	/** Combined abort signal for this attempt (caller/scoped signal, `totalTimeoutMs`, and `timeoutMs`). */
	signal: AbortSignal
	meta?: RequestMeta
}

/**
 * Wraps a single HTTP attempt around `fetch`, inside the retry loop. Runs per
 * attempt and finishes before retry backoff sleeps — ideal for rate limiting
 * (e.g. `PQueue`), circuit breakers, or per-attempt request signing.
 */
export type ApiAttemptMiddleware = (
	context: ApiAttemptContext,
	next: () => Promise<Response>
) => Promise<Response>

export type ClientOverrides = {
	name?: string
	/** Overrides the default base URL (mutually exclusive with `baseApiUrls`). */
	baseUrl?: BaseApiUrl
	/** Shallow-merged into the parent client's `baseApiUrls` (mutually exclusive with `baseUrl`). */
	baseApiUrls?: Record<string, BaseApiUrl>
	defaultBaseApiUrl?: string
	/** Layered on top of the parent's `defaultHeaders` (child wins per header key, case-insensitive). */
	defaultHeaders?: DefaultHeaders
	/** Default `AbortSignal` applied to every call on the derived client (combined with per-call `signal`). */
	signal?: AbortSignal
	/** Shallow-merged with the parent's `meta` and per-call `meta`. */
	meta?: Partial<RequestMeta>
	responseFormat?: ResponseFormat
	timeoutMs?: number
	totalTimeoutMs?: number
	retries?: number
	retryDelayMs?: number | ((attempt: number, context: RetryContext) => number)
	maxRetryDelayMs?: number
	shouldRetry?: (context: RetryContext) => boolean
	logger?: Pick<Console, 'debug' | 'error'>
	fetch?: FetchLike
	/** Appended after the parent's `use` middleware (parent stays outermost). */
	use?: readonly ApiMiddleware[]
	/** Appended after the parent's `useAttempt` middleware (parent stays outermost). */
	useAttempt?: readonly ApiAttemptMiddleware[]
	unwrapResponse?: UnwrapResponseFn
	checkResponse?: (
		data: unknown,
		context: CheckResponseContext
	) => void | Promise<void>
	onRequest?: (
		context: OnRequestContext
	) => RequestInterceptorResult | Promise<RequestInterceptorResult>
	onResponse?: (context: OnResponseContext) => void | Promise<void>
	onError?: (error: ApiClientError) => void | Promise<void>
	onRetry?: (
		context: OnRetryContext
	) => RetryInterceptorResult | Promise<RetryInterceptorResult>
	redact?: (context: ApiErrorContext) => ApiErrorContext
	/**
	 * Share the parent client's `cache` (default `true`). Pass `false` for an
	 * isolated cache when deriving a client for a different tenant or test.
	 */
	shareCache?: boolean
}

export type CheckResponseContext = {
	endpoint: string
	method: HttpMethod
	url: string
	httpStatus: number
	attempt: number
	meta?: RequestMeta
}

export type DefaultHeadersContext = {
	signal?: AbortSignal
	meta?: RequestMeta
}

export type DefaultHeaders =
	| Record<string, string>
	| ((
			context: DefaultHeadersContext
	  ) => Record<string, string> | Promise<Record<string, string>>)

/** Checks each endpoint's literal `baseApiUrl` against the client's configured keys. */
export type ValidEndpointBaseUrls<
	T extends Record<string, ApiEndpoint>,
	TAllowed extends string
> = {
	[K in keyof T]: T[K]['baseApiUrl'] extends infer B
		? [B] extends [undefined]
			? T[K]
			: string extends B
				? T[K]
				: B extends TAllowed
					? T[K]
					: Omit<T[K], 'baseApiUrl'> & { baseApiUrl: TAllowed }
		: T[K]
}

export type BaseUrlOptions<
	TBaseUrls extends Record<string, BaseApiUrl> = Record<string, BaseApiUrl>
> =
	| {
			/** Shorthand for `baseApiUrls: { default: baseUrl }` on single-host APIs. */
			baseUrl: BaseApiUrl
			baseApiUrls?: never
			defaultBaseApiUrl?: never
	  }
	| {
			baseUrl?: never
			baseApiUrls: TBaseUrls
			defaultBaseApiUrl?: NoInfer<keyof TBaseUrls & string>
	  }

type ApiClientCommonConfig<
	T extends Record<string, ApiEndpoint>,
	TBaseUrls extends Record<string, BaseApiUrl>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = {
	name?: string
	endpoints: T & ValidEndpointBaseUrls<T, NoInfer<keyof TBaseUrls & string>>
	/** Static headers, or a function resolved on every request (e.g. auth from a secret store). */
	defaultHeaders?: DefaultHeaders
	/** Default metadata shallow-merged into every call's `meta`. */
	meta?: Partial<RequestMeta>
	/** Default response reading mode across endpoints (default: `'auto'`). */
	responseFormat?: ResponseFormat
	timeoutMs?: number
	/** Cumulative deadline across all attempts, retry waits, and middleware waits. */
	totalTimeoutMs?: number
	retries?: number
	retryDelayMs?: number | ((attempt: number, context: RetryContext) => number)
	maxRetryDelayMs?: number
	shouldRetry?: (context: RetryContext) => boolean
	logger?: Pick<Console, 'debug' | 'error'>
	fetch?: FetchLike
	/** Middleware around each whole request, in array order (first is outermost). */
	use?: readonly ApiMiddleware[]
	/** Middleware around each individual HTTP attempt, inside the retry loop. */
	useAttempt?: readonly ApiAttemptMiddleware[]
	/** Default Zod schema for HTTP error responses across endpoints (non-matching bodies degrade to `parsedBody: undefined`). */
	errorSchema?: TErrorSchema
	/** Status-keyed Zod schemas for HTTP error responses across endpoints (overridden per status by endpoint `errorSchemas`). */
	errorSchemas?: TErrorSchemas
	/**
	 * Runs after body reading and before `resFormatter`/`resSchema` on every
	 * attempt. Use it to unwrap API envelopes (`{ success, result, errors }`)
	 * and throw on HTTP-200 error payloads before `resSchema` runs.
	 */
	unwrapResponse?: UnwrapResponseFn
	/**
	 * Runs after `resSchema` validation on every attempt. Throw to reject the
	 * response; non-`ApiError` throws become `ApiResponseError`, which the
	 * default retry policy does not retry.
	 */
	checkResponse?: (
		data: unknown,
		context: CheckResponseContext
	) => void | Promise<void>
	onRequest?: (
		context: OnRequestContext
	) => RequestInterceptorResult | Promise<RequestInterceptorResult>
	onResponse?: (context: OnResponseContext) => void | Promise<void>
	onError?: (error: ApiClientError) => void | Promise<void>
	onRetry?: (
		context: OnRetryContext
	) => RetryInterceptorResult | Promise<RetryInterceptorResult>
	redact?: (context: ApiErrorContext) => ApiErrorContext
}

export type ApiClientConfig<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction> = Record<never, never>,
	TBaseUrls extends Record<string, BaseApiUrl> = Record<string, BaseApiUrl>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = BaseUrlOptions<TBaseUrls> &
	ApiClientCommonConfig<T, TBaseUrls, TErrorSchemas, TErrorSchema> & {
		actions?:
			| A
			| ((
					helpers: ActionsFactoryHelpers<
						T,
						Record<never, never>,
						TErrorSchemas,
						TErrorSchema
					>
			  ) => A)
	}

export type ApiClientConfigNoActions<
	T extends Record<string, ApiEndpoint>,
	TBaseUrls extends Record<string, BaseApiUrl> = Record<'default', BaseApiUrl>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = BaseUrlOptions<TBaseUrls> &
	ApiClientCommonConfig<T, TBaseUrls, TErrorSchemas, TErrorSchema> & {
		actions?: undefined
	}

export type ApiClientConfigWithActions<
	T extends Record<string, ApiEndpoint>,
	A extends Record<string, ApiAction>,
	TBaseUrls extends Record<string, BaseApiUrl> = Record<'default', BaseApiUrl>,
	TErrorSchemas extends ErrorSchemas | undefined = undefined,
	TErrorSchema extends z.ZodType | undefined = undefined
> = BaseUrlOptions<TBaseUrls> &
	ApiClientCommonConfig<T, TBaseUrls, TErrorSchemas, TErrorSchema> & {
		actions:
			| A
			| ((
					helpers: ActionsFactoryHelpers<
						T,
						Record<never, never>,
						TErrorSchemas,
						TErrorSchema
					>
			  ) => A)
	}

export type {
	ApiRequestMeta,
	RequestMeta,
	BaseApiUrl,
	HttpMethod,
	PathParams,
	QueryParams,
	RequestBodyFormat,
	ResponseFormat,
	ApiErrorContext
} from './shared'

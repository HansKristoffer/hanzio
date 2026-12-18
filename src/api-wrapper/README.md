# hanzio/api-wrapper

Typed HTTP clients from Zod schemas: `createApiClient` validates requests and
responses, retries with exponential backoff, and throws structured errors.

Building a new wrapper with an AI agent? [SKILL.md](./SKILL.md) has the
step-by-step workflow and folder conventions. It ships with the package: copy
`node_modules/hanzio/src/api-wrapper/SKILL.md` to
`.claude/skills/hanzio-api-wrapper/SKILL.md` (or `.agents/skills/…`), or point
your agent at it.

## Quick Start

```ts
import { createApiClient, defineEndpoint } from 'hanzio/api-wrapper'
import { z } from 'zod'

const usersGet = defineEndpoint({
	method: 'GET',
	path: '/users/:userId',
	resSchema: z.object({ id: z.number(), name: z.string(), email: z.string() })
})

export const exampleApi = createApiClient({
	name: 'exampleApi',
	baseUrl: 'https://api.example.com',
	defaultHeaders: () => ({ Authorization: `Bearer ${getSecret('EXAMPLE_TOKEN')}` }),
	endpoints: { usersGet }
})
```

Use `baseUrl` for single-host APIs, or `baseApiUrls` + `defaultBaseApiUrl` when endpoints target multiple hosts.

## Defining Endpoints

`defineEndpoint` infers and checks everything from the definition:

- **Path params:** a literal `path` types its `:params`, so `reqParams` is
  required and checked even without a `reqParamsSchema`
  (`'/users/:userId'` → `{ userId: string | number }`). If you also pass
  `reqParamsSchema`, its keys must cover the `:params` in `path`. Inline
  endpoints inside `createApiClient` also preserve literal paths.
- **Request types are schema inputs:** callers pass what the schema accepts
  (`z.input`), so fields with `.default()` are optional and
  `z.string().transform(Number)` takes a string. When every field of
  `reqQuerySchema` or `reqHeadersSchema` is optional or defaulted, callers can
  omit `reqQuery` / `reqHeaders` (and Zod defaults still run). The response is
  the parsed output (`z.output`).
- **HTTP method checks:** `GET` and `HEAD` endpoints reject `reqBodySchema` and
  `reqBodyFormat`.
- **Base URL checks:** a literal `baseApiUrl` on an endpoint is checked against
  the client's `baseApiUrls` keys at compile time and client creation time.
- **`resFormatter` is checked:** it must return what `resSchema` parses.

`satisfies ApiEndpoint` still works, but it widens `path` and `baseApiUrl` to
`string` and leaves `resFormatter` unchecked.

`idempotent: true` marks a POST or PATCH endpoint as safe to send twice, so
the default retry policy retries it like a GET (see `retries` below).

Object and array bodies are sent as JSON unless you set another
`Content-Type`; `reqBodyFormat: 'form-data'` sends `FormData` and
`reqBodyFormat: 'urlencoded'` sends `URLSearchParams` with
`application/x-www-form-urlencoded`.

Responses are parsed as JSON for `application/json`, `text/json` and `+json`
subtypes (`application/vnd.api+json`, `application/problem+json`), as
`undefined` for `204`/`205` empty responses, and as text otherwise. Set
`responseFormat: 'json'` for APIs that serve JSON as `text/plain`, or `'blob'`
/ `'arrayBuffer'` for binary downloads like PDFs.

## Calling Endpoints

`createApiClient` returns a client with both a generic `request` method and
per-endpoint methods for autocomplete.

```ts
await exampleApi.request('usersGet', { reqParams: { userId: 'u1' } })
await exampleApi.usersGet({ reqParams: { userId: 'u1' } })
```

When a schema has required fields for `reqParams`, `reqBody`, `reqQuery`, or
`reqHeaders` (or the path has `:params`), the corresponding input field is
**required at the type level**. Endpoint and action names can't be `request`,
`cache`, `safe` or `with`; the client reserves them.

### Handling Errors Without try/catch

`api.safe` has the same endpoints and actions but resolves to a
`Result<..., ApiClientError>` instead of throwing `ApiError`s. `error.category`
is a discriminated union, so checking it narrows `error` to the matching
subclass (`HttpResponseError`, `ResponseValidationError`, etc.). Other errors,
such as bugs in hooks or middleware, still throw.

```ts
const result = await exampleApi.safe.usersGet({ reqParams: { userId: 'u1' } })
if (!result.ok) {
	if (result.error.category === 'client_error' && result.error.status === 404) {
		return null
	}
	throw result.error
}
result.data.data // parsed response
```

### Type Helpers

```ts
import type {
	AnyApiClient,
	EndpointRequest,
	EndpointResponse,
	InferRequest,
	InferResponse
} from 'hanzio/api-wrapper'

type User = InferResponse<typeof exampleApi, 'usersGet'> // response data
type UsersGetInput = InferRequest<typeof exampleApi, 'usersGet'>
type Same = EndpointResponse<typeof usersGet> // from the endpoint definition
type Input = EndpointRequest<typeof usersGet>

// Helpers that take whichever client they're given:
async function ping(api: AnyApiClient) {
	return api.safe.health?.()
}
```

### Typed `meta`

`meta` is `Record<string, unknown>` by default. Augment `ApiRequestMeta` once
to type it on every call, action, hook, middleware and error context:

```ts
declare module 'hanzio/api-wrapper' {
	interface ApiRequestMeta {
		traceId: string
		tenantId?: string
	}
}

await exampleApi.usersGet({ reqParams: { userId: 'u1' }, meta: { traceId } })
```

### Query Parameters

`reqQuery` values may be strings, numbers, booleans, or arrays of those. Arrays
repeat the key, and `null`/`undefined` values are skipped:

```ts
await api.search({ reqQuery: { tag: ['a', 'b'], q: undefined } })
// GET /search?tag=a&tag=b
```

Values are URL-encoded unless the endpoint sets `doNotEncodeQueryParams: true`.
APIs that expect `tag=a,b` or `tag[]=a` need the value joined or the key renamed
in `reqQuery` before the call.

### Per-Call Overrides

Every `RequestInput` accepts these extra options:

| Option | Description |
| --- | --- |
| `signal` | `AbortSignal` to cancel the request from the caller. |
| `timeoutMs` | Override the per-attempt timeout for this call. |
| `totalTimeoutMs` | Override the cumulative deadline across all attempts, retry waits, and middleware waits. |
| `retries` | Override the retry count for this call. |
| `fetch` | Override the fetch implementation for this call. |
| `meta` | Arbitrary metadata forwarded to hooks and error context. |
| `url` | Bypass `baseApiUrls`/`path` and call this absolute URL. |

```ts
const controller = new AbortController()
const result = await api.usersGet({
	reqParams: { userId: 'u1' },
	signal: controller.signal,
	timeoutMs: 5000,
	retries: 0,
	meta: { traceId: 'abc-123' }
})
```

### Response Shape

```ts
type ApiWrapperResponse<T> = {
	data: T              // validated response body
	httpStatus: number
	retryCount: number
	responseTimeMs: number
	responseSizeMb: number
	requestBodySizeMb: number
	headers: Record<string, string> // final attempt, lowercase names
}
```

## Client Configuration

In addition to `baseApiUrls`, `defaultHeaders`, and `endpoints`, `createApiClient`
accepts:

| Option | Description |
| --- | --- |
| `name` | Prefix used in error/log context, e.g. `exampleApi.usersGet`. |
| `baseUrl` | Single base URL (`string \| () => string`), shorthand for `baseApiUrls: { default: baseUrl }`. |
| `baseApiUrls` | Named base URLs for multi-host APIs. Keys are checked against `defaultBaseApiUrl` and each endpoint's `baseApiUrl`. |
| `defaultBaseApiUrl` | Key in `baseApiUrls` to use when an endpoint doesn't specify one. |
| `defaultHeaders` | Static headers, or a (sync or async) function `({ signal, meta }) => headers` resolved on every request, e.g. `() => ({ Authorization: \`Bearer ${getSecret('TOKEN')}\` })`. |
| `meta` | Default metadata shallow-merged into every call's `meta`. |
| `responseFormat` | Default response reading mode: `'auto'` (default), `'json'`, `'text'`, `'blob'`, or `'arrayBuffer'`. Endpoints can override it. |
| `timeoutMs` | Default per-attempt timeout (uses `AbortController`). Covers the response body, so a server that sends headers and then stalls times out too. |
| `totalTimeoutMs` | Cumulative deadline across all attempts, retry sleeps, `defaultHeaders`, and middleware waits. Aborts in-flight work with `RequestTimeoutError`, and skips a retry immediately (surfacing the last error) if the next retry delay would outlast the remaining budget. |
| `retries` | Default retry count (default `3`). POST and PATCH are retried only on `429` unless the endpoint sets `idempotent: true`: a POST that timed out after the server did the work would otherwise be sent twice. |
| `retryDelayMs` | Delay between retries. `number \| (attempt, ctx) => number`, where `attempt` is `0` before the first retry and `ctx` is `RetryContext` (including `response` and `error` for headers like `X-RateLimit-Reset`). Default: exponential backoff with full jitter, a random delay in `[0, 300 * 2^attempt]` ms, capped at `maxRetryDelayMs`. |
| `maxRetryDelayMs` | Upper bound on retry delay (default `30000`). Caps the default backoff, `retryDelayMs`, and `Retry-After` headers on `429`/`503` responses. |
| `shouldRetry` | `(ctx) => boolean` to override the default retry policy, including the POST/PATCH rule. `ctx.idempotent` is the endpoint's flag, else `false` for POST and PATCH. |
| `fetch` | Custom fetch implementation, typed as `FetchLike` (`(input, init?) => Promise<Response>`), so plain functions work without Bun's `preconnect`. |
| `use` | Middleware around each whole request (see [Middleware](#middleware)). |
| `useAttempt` | Middleware around each individual HTTP attempt, inside the retry loop (see [Per-Attempt Middleware](#per-attempt-middleware)). |
| `errorSchema` | Default Zod schema for HTTP error responses across endpoints (populates `HttpResponseError.parsedBody`; non-matching bodies degrade to `undefined`). |
| `errorSchemas` | Status-keyed Zod schemas (`{ 401: AuthError, ... }`) for HTTP error responses across endpoints; overridden per status by endpoint `errorSchemas`. |
| `unwrapResponse` | `(data, ctx) => unknown` run **before** `resFormatter` and `resSchema`. Unwraps shared envelopes (`{ success, result, errors }`) and turns throws into `ApiResponseError` before schema validation runs. Endpoints can replace it or set `false` to skip it. |
| `checkResponse` | `(data, ctx) => void` run **after** `resSchema` validation on every attempt. Throw to reject a response that is an error in disguise (see [Envelopes and Rejecting 200 Responses](#envelopes-and-rejecting-200-responses)). Endpoints can replace or skip it. |
| `logger` | `Pick<Console, 'debug' \| 'error'>`. Each failed request is logged once with a categorized summary (see [Debugging Failed Requests](#debugging-failed-requests)). |
| `onRequest` | Hook that runs once per request, before the first attempt. May return `{ headers, body }`; returned `headers` **replace** the outgoing headers, so spread `context.headers` to add one. For auth, prefer a `defaultHeaders` function. |
| `onResponse` | Hook that runs after each response is received (called per attempt). |
| `onRetry` | Hook called before each retry with `{ delayMs, nextAttempt, headers, signal, meta, ... }`. May return `{ headers?, delayMs? }` to refresh auth headers or override the retry wait (e.g. `delayMs: 0` on a 401 refresh). |
| `onError` | Hook called once when an `ApiClientError` is about to be thrown (narrows on `error.category`). |
| `redact` | Optional `(context: ApiErrorContext) => ApiErrorContext` applied before `logger` / `onError` and before errors store context. Built-in redaction scrubs sensitive headers (`authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, …), sensitive query params, and nested secret keys in request bodies and validation errors. |

The default retry policy retries network errors, timeouts and `5xx`/`429`
responses, and **does not retry** validation, abort, config, or `4xx` errors.
Requests that are not idempotent (POST and PATCH without `idempotent: true`)
are retried only on `429`. A retried response's body is cancelled before the
wait, so its connection is released. `Retry-After` headers on `429`/`503` are
respected up to `maxRetryDelayMs`. Aborting the caller's `signal` while waiting
between retries throws `RequestAbortedError` immediately.

### Scoped & Derived Clients (`client.with`)

Derive a lightweight client from an existing one without rebuilding endpoints
or actions — for per-tenant auth/hosts, per-request `signal`/`meta`, or test
overrides (`fetch`, `retryDelayMs: 0`):

```ts
const tenantApi = shopApi.with({
	baseUrl: tenant.apiUrl,
	defaultHeaders: { Authorization: `Bearer ${tenant.token}` },
	meta: { tenantId: tenant.id },
	shareCache: false
})

// In tests, reuse the real client with a mock transport:
const testApi = exampleApi.with({ fetch: mockFetch, retryDelayMs: 0 })
```

`defaultHeaders` layer case-insensitively on top of the parent, `meta` merges
shallowly, `signal` combines via `anySignal`, `use`/`useAttempt` append inside
the parent's middleware, and `baseApiUrls` shallow-merges. `cache` is shared by
default (so per-request `api.with({ signal, meta })` keeps cached entries warm);
pass `shareCache: false` for a fresh cache.

### Middleware

`use` takes middleware that wraps one logical request: `onRequest`, every
retry attempt, validation and `checkResponse`. They run in array order (the
first is outermost), see the final `ApiWrapperResponse` (`httpStatus`,
`retryCount`, sizes, timing), and see redacted `ApiError`s **before** `onError`
and `logger.error` run. A middleware that recovers from an error (for example,
refreshing a token on 401 and calling `next()` again) suppresses false error
reports; if an `ApiError` escapes the outermost middleware, `onError` and
`logger.error` fire once. Input validation and config errors are thrown before
middleware runs. Middleware applies to endpoint calls made inside actions too.

```ts
import type { ApiMiddleware } from 'hanzio/api-wrapper'

const timing: ApiMiddleware = async (ctx, next) => {
	const result = await next()
	metrics.histogram('api.duration', result.responseTimeMs, {
		endpoint: `${ctx.client}.${ctx.endpoint}`,
		retries: result.retryCount
	})
	return result
}

const api = createApiClient({ name: 'stream', use: [timing], ...config })
```

`ctx` is `{ client?, endpoint, path?, method, url, headers, body?, rawResponse?, signal?, meta? }`, where
`endpoint` is the endpoint key, `path` is the path template when static, `signal` is the effective abort signal (caller signal, scoped signal, and `totalTimeoutMs`), and `client` is the client's `name`. Mutating or replacing `ctx.headers` before calling `next()` updates the outgoing request.

### Per-Attempt Middleware

`useAttempt` wraps each individual HTTP attempt around `fetch`, inside the retry
loop. Because it completes before retry backoff sleeps and receives the
attempt's combined `signal`, it fits per-attempt rate limiting (such as `PQueue`
from `hanzio/p-queue`), circuit breakers, and per-attempt request signing:

```ts
import PQueue from 'hanzio/p-queue'

const queue = new PQueue({ concurrency: 4, intervalCap: 10, interval: 1000 })

const api = createApiClient({
	...config,
	useAttempt: [(ctx, next) => queue.add(() => next(), { signal: ctx.signal })]
})
```

### OpenTelemetry

`otelMiddleware` creates one CLIENT span per logical request (covering every
retry, validation and `checkResponse`), named `client.endpoint`, with the
standard HTTP attributes (`http.request.method`, `url.full`, `url.template`,
`server.address`, `http.response.status_code`, `http.request.resend_count`,
`error.type` — including low-level network codes like `ECONNREFUSED`) plus
`api.error.category`. Failures get `recordException` and an ERROR status. It's
started as the active span, so auto-instrumented fetch attempts become child
spans.

hanzio does not depend on OpenTelemetry: `otelMiddleware` accepts any object
shaped like a tracer, and you pass your own `@opentelemetry/api` tracer.

```ts
import { context, propagation, trace } from '@opentelemetry/api'
import { createApiClient, otelMiddleware } from 'hanzio/api-wrapper'

const api = createApiClient({
	name: 'stream',
	use: [
		otelMiddleware(trace.getTracer('app'), {
			// Only needed when fetch isn't auto-instrumented:
			inject: (headers) => propagation.inject(context.active(), headers)
		})
	],
	...config
})
```

| Option | Description |
| --- | --- |
| `spanName` | `(ctx) => string`. Default `client.endpoint`. |
| `attributes` | `(ctx) => attributes` added when the span starts. |
| `includeQuery` | Default `true`: `url.full` keeps the query with sensitive values (`api_key`, `token`, `signature`, …) redacted. `false` drops the query string. |
| `inject` | Adds trace-context headers (`traceparent`) to the request. |

## Debugging Failed Requests

Every failed request is logged once through `logger.error(message, attributes)`
with a headline that says where it failed, the request line, and the details
needed to fix it:

```
✗ github.usersGet failed: output validation failed: the response doesn't match resSchema
  GET https://api.github.com/users/1 · HTTP 200 · application/json · attempt 1 (not retried) · 212ms
  [1] age: Invalid input: expected number, received string
      value: "old"
  [2] user_id: Invalid input: expected number, received undefined
      available keys: userId, name, age
      hint: did you mean "userId"? Otherwise try .optional()
  response: {"userId":1,"name":"Ada","age":"old"}
  fix: update resSchema (or resFormatter), or mark changed fields optional

✗ github.usersGet failed: server error (HTTP 503): the API failed while handling the request
  GET https://api.github.com/users/1 · attempt 4/4 · 2381ms · request id req_42
  response: {"message":"Service Unavailable"}

✗ github.usersCreate failed: input validation failed: the caller's body doesn't match reqBodySchema (nothing was sent)
  POST /users · 1ms
  [1] email: Invalid email address
      value: "nope"
```

| Category | Headline | Details |
| --- | --- | --- |
| `server_error` | `server error (HTTP 5xx): the API failed while handling the request` | response body (HTML `<title>` when HTML), request id |
| `client_error` | `request rejected (HTTP 4xx): …` with a hint for 401/403, 404 and 429 | response body, request id |
| `input_validation` | `input validation failed: the caller's body doesn't match reqBodySchema (nothing was sent)` | each issue with path and redacted value |
| `output_validation` | `output validation failed: …` (detects invalid JSON, `resFormatter` throws, HTML pages, and JSON sent as `text/plain`) | grouped issues with sibling keys & hints, status, content-type, raw response preview |
| `response_rejected` | `response rejected: …` | status, request id, redacted response preview |
| `network` / `timeout` / `aborted` / `config` / `action` | what happened (including `ECONNREFUSED` / `ENOTFOUND` on network errors) | cause for actions |

The attributes are flat and primitive (`category`, `endpoint`, `method`,
`url`, `status`, `contentType`, `attempt`, `maxRetries`, `elapsedMs`,
`requestId`, `networkCode`, `issueCount`, `issues`, `target`, `timeoutMs`), so
structured loggers can filter on them. Every `ApiError` also has
`error.category`, and `describeApiError(error)` / `apiErrorLogAttributes(error)`
are exported for your own error handlers.

Logs never contain credentials. Sensitive headers, nested body keys, validation
values, `set-cookie` response headers, and sensitive query parameters are
redacted automatically (see `redact`). Debug logs (`API request`) only include
the endpoint, method, redacted URL and attempt number.

### Envelopes and Rejecting 200 Responses

Many APIs wrap every response in an envelope (`{ success: true, result: T,
errors: [] }`) and return HTTP 200 even on failure (`{ success: false, result:
null, errors: [...] }`).

Use **`unwrapResponse`** on `createApiClient` to check the envelope and extract
the payload **before** `resSchema` runs. Error envelopes become
`ApiResponseError` instead of failing `resSchema` on `result: null`, and every
endpoint can keep a clean `resSchema: User`:

```ts
const api = createApiClient({
	baseUrl: 'https://api.example.com',
	unwrapResponse: (raw) => {
		const body = raw as {
			success?: boolean
			result?: unknown
			errors?: { message: string }[]
		}
		if (body && body.success === false) {
			throw new Error(body.errors?.map((e) => e.message).join(', '))
		}
		return body?.result
	},
	endpoints: { usersGet } // resSchema is just User, not Envelope(User)
})
```

An endpoint without an envelope sets `unwrapResponse: false` (or its own
function).

For checks that need the **parsed** `resSchema` output, use **`checkResponse`**,
which runs after `resSchema` validation on every attempt. Anything thrown by
`unwrapResponse` or `checkResponse` becomes an `ApiResponseError` carrying the
request context, `status`, `requestId` and `data`. Neither is retried by
default; a custom `shouldRetry` can opt in:

```ts
const api = createApiClient({
	...config,
	shouldRetry: (ctx) =>
		isApiResponseError(ctx.error) || defaultShouldRetry(ctx)
})
```

## Exploring Undocumented APIs

`hanzio/api-wrapper/dev` helps you build a wrapper against an API without an
OpenAPI spec or complete docs. Keep it out of production code.

Start with `createApiProbe`. It calls routes by path without any endpoint
definitions, never retries, and refuses `POST`, `PUT`, `PATCH` and `DELETE`
unless you pass `allowMutations: true`. HTTP errors come back as
`{ ok: false, status, error }` instead of throwing, so one failing route
doesn't stop the run.

```ts
import { createApiProbe } from 'hanzio/api-wrapper/dev'

const probe = createApiProbe({
	baseUrl: 'https://api.erp.example',
	headers: { Authorization: `Bearer ${token}` }
})

const list = await probe.get('/v1/orders', { query: { limit: 5 } })
await probe.get('/v1/orders/:id', { params: { id: 'ord_123' } })

console.log(probe.report())
console.log(JSON.stringify(probe.inspector.suggestFixture('ordersList'), null, 2))
```

`probe.report()` prints one redacted section per route. Each section shows the
status counts, notable response headers (`Link`, `Location`, rate limits,
totals), any detected envelope and pagination fields, and failures with a body
preview. It ends with a `defineEndpoint` stub named after the route
(`ordersList`, `ordersGet`, `ordersCreate`). The stub adds comments that say
what the samples showed:

```txt
### ordersList · GET /v1/orders
1 call · 200 · application/json · 1 sample merged
headers: link: <https://api.erp.example/v1/orders?cursor=abc>; rel="next" · x-ratelimit-remaining: 98
envelope: data (array) + meta → client unwrapResponse, or model the wrapper in resSchema
pagination: meta.next_cursor, meta.has_more, Link rel="next" header → paginate(...)

export const ordersList = defineEndpoint({
	method: 'GET',
	path: '/v1/orders',
	reqQuerySchema: z.object({
		limit: z.number()
	}),
	resSchema: z.object({
		data: z.array(
			z.object({
				status: z.string(), // values: "open", "closed"
				total: z.string(), // numeric string, e.g. "149.50"
				created_at: z.string(), // ISO datetime, e.g. "2026-11-28T14:22:00Z"
				note: z.unknown().nullable() // only null observed
			})
		),
		...
```

The comments never print values of sensitive keys such as `token` or
`password`. `suggestFixture` redacts those keys too, but it keeps other
personal data, so anonymize a fixture before you commit it.

Once the endpoints exist, add `inspectMiddleware` to the real client while you
develop. It logs each redacted request, lists `unmodeled keys` that the server
sent and your `resSchema` stripped, and has the same `report`,
`suggestEndpoint`, `suggestSchema` and `suggestFixture` helpers:

```ts
import { inspectMiddleware } from 'hanzio/api-wrapper/dev'

const inspector = inspectMiddleware({ curl: true })
const api = createApiClient({ ...config, use: [inspector] })

await api.ordersList()
console.log(inspector.report('ordersList'))
```

`inferZodSchema` and `inferZodSchemaFromSamples` turn pasted JSON into schema
code. They merge samples and array items into `.optional()`, `.nullable()`,
`.nullish()` and `z.union([...])`, and turn objects keyed by ids or dates into
`z.record(...)`. Pass `{ comments: true }` for the field hints.

```ts
inferZodSchema([{ id: 1, note: null }, { id: 2, note: 'rush', tag: 'vip' }])
```

## Testing

`hanzio/api-wrapper/testing` has a test-runner-agnostic fetch mock to pass as
the client's `fetch` option, so tests never replace `globalThis.fetch`.
`calls` records every `Request`, with bodies still readable. It is assignable
to `typeof fetch` (it has a no-op `preconnect`).

```ts
import { createMockFetch, jsonResponse } from 'hanzio/api-wrapper/testing'

const fetch = createMockFetch((request, callIndex) =>
	request.url.endsWith('/users/1')
		? jsonResponse({ id: 1, name: 'Ada' })
		: jsonResponse({ error: 'not found' }, { status: 404 })
)
const api = createApiClient({ ...config, fetch })

await api.usersGet({ reqParams: { userId: '1' } })
expect(fetch.calls[0]?.headers.get('authorization')).toBe('Bearer token')
```

Or pass the responses in the order they should be served. A `Response` body
reads once, so a plain `Response` serves one call; pass `() => Response` to
build a fresh one. A request past the end throws, naming its method, URL and
call index.

```ts
const fetch = createMockFetch([
	jsonResponse({}, { status: 503 }),
	() => jsonResponse({ id: 1, name: 'Ada' })
])
```

## Classifying Mutations

`classifyApiWrite` wraps a single write endpoint call through `api.safe` into a
three-state `WriteClassification` (`applied | rejected | unknown`):

- Passes `{ retries: 0 }` (and `signal` when defined) to `send`; keep `send` to
  one endpoint call (not a multi-step action whose later step could fail
  `input_validation` or `config` after an earlier write already went out).
- Routes `2xx` (`retryCount === 0`) to `classifyResponse`, first-attempt
  `input_validation`/`config` to `rejected` (via `classifyPreExecutionError`),
  and first-attempt `client_error`/`response_rejected` to `classifyRejectedError`
  (default `unknown`).
- Maps any retried call (`retryCount > 0` or `error.context.attempt > 0`),
  `server_error`, `output_validation`, `network`, `timeout`, `aborted`,
  `action`, `unknown`, and thrown errors to `unknown` without calling classifiers.

```ts
import {
	classifyApiWrite,
	isHttpResponseError,
	type WriteClassification
} from 'hanzio/api-wrapper'

const outcome = await classifyApiWrite({
	signal,
	send: (options) => api.safe.createCharge({ reqBody: input, ...options }),
	classifyResponse: (res): WriteClassification<Charge, Rejection> =>
		res.data.status === 'approved'
			? { classification: 'applied', value: res.data }
			: { classification: 'rejected', rejection: { code: res.data.reason } },
	classifyRejectedError: (error) =>
		isHttpResponseError(error, [400, 422])
			? { classification: 'rejected', rejection: { code: 'invalid_request' } }
			: { classification: 'unknown', reason: 'client_error', error },
	classifyPreExecutionError: (error) => ({ code: error.category })
})
```

## Pagination

`paginate(fetchPage, getNext, { maxPages?, signal? })` is an async generator
that works with any cursor type. `fetchPage` receives `undefined` first, then
whatever `getNext` returned; iteration stops when `getNext` returns `null` or
`undefined`. Pages are fetched lazily, so `break` stops further requests.
`signal` is checked before each page (forward it to the request as well to
cancel the in-flight one).

```ts
import { paginate } from 'hanzio/api-wrapper'

// Cursor-based
for await (const res of paginate(
	(cursor?: string) => api.eventsList({ reqQuery: { cursor } }),
	(res) => res.data.next_cursor
)) {
	for (const event of res.data.items) handle(event)
}

// Page numbers, collected into one array (`initialCursor` infers `page: number`)
const pages = await Array.fromAsync(
	paginate(
		(page) => api.usersList({ reqQuery: { page } }),
		(res) =>
			res.data.current_page < res.data.last_page
				? res.data.current_page + 1
				: null,
		{ initialCursor: 1, maxPages: 50 }
	)
)
const users = pages.flatMap((res) => res.data.data)
```

## Errors

All errors thrown by the client extend `ApiError`, which carries an
`ApiErrorContext` with everything needed to diagnose the failure:

```ts
type ApiErrorContext = {
	endpoint: string       // e.g. "exampleApi.usersGet"
	method: HttpMethod
	url: string            // full URL with query string
	attempt: number
	maxRetries: number
	elapsedMs: number
	requestHeaders?: Record<string, string>
	requestBody?: unknown
	meta?: Record<string, unknown>
}
```

| Class | Thrown when |
| --- | --- |
| `HttpResponseError` | Response status >= 400. Exposes `status`, `body`, `bodyJson` (auto-parsed), `parsedBody` (validated against matching `errorSchemas[status]` / `errorSchema`), `parseBody(schema)` (typed, non-throwing), `responseHeaders`, `contentType`, `requestId`. |
| `ResponseValidationError` | Response failed `resSchema`, wasn't valid JSON (`invalidJson`), or `resFormatter` threw (`formatterFailed`). Exposes `issues: FormattedZodIssue[]`, `rawResponse`, `status`, `contentType`, `responseHeaders`, `requestId`. |
| `RequestValidationError` | Caller-supplied `reqBody`/`reqQuery`/`reqParams`/`reqHeaders` failed schema validation. Exposes `target`, `issues`, `rawInput`. |
| `RequestTimeoutError` | Internal `timeoutMs` exceeded. Exposes `timeoutMs`. |
| `RequestAbortedError` | The caller's `signal` aborted the request or the wait before a retry. |
| `NetworkError` | `fetch` itself threw (DNS, TCP, TLS, etc.). Exposes `code` (e.g. `ECONNREFUSED`, `ENOTFOUND`) when available on `cause`. |
| `ConfigError` | Misconfiguration: empty/unknown base URL, unknown endpoint, missing path parameter, `GET`/`HEAD` with `reqBodySchema`, invalid action input, or plain-object body without JSON content type. |
| `ApiResponseError` | `unwrapResponse` or `checkResponse` rejected a response. Exposes `data`, `status`, `responseHeaders`, `requestId`; the original throw is the `cause`. |
| `ActionError` | A composite action handler threw a non-`ApiError`. Wraps the original cause. `ApiError` subclasses thrown inside actions propagate unchanged. |

Type guards are exported for all of them: `isApiError`, `isHttpResponseError`,
`isResponseValidationError`, `isRequestValidationError`,
`isRequestTimeoutError`, `isRequestAbortedError`, `isNetworkError`,
`isConfigError`, `isApiResponseError`, `isActionError`.

`isNonRetryableApiError` returns `true` for errors that the default retry
policy will not retry (`HttpResponseError`, `ResponseValidationError`,
`ApiResponseError`, `RequestValidationError`, `ConfigError`,
`RequestAbortedError`).

Every `ApiError` implements `toJSON()` so loggers (Sentry, Datadog) capture the
full structured payload, not just the message.

### Zod Validation Errors

`ResponseValidationError` and `RequestValidationError` produce multi-line
messages that point straight at the schema fix:

```
Response validation failed (GET https://api.example.com/things/1):
  [1] id: Expected number, received string
      (expected number, received string)
      value: "oops"
  [2] tags[1]: Expected string, received number
      value: 42
  [3] nested.count: Expected number, received string
      value: "not-a-number"
```

For programmatic handling, use the `issues` field:

```ts
try {
	await api.getThing({ reqParams: { id: 1 } })
} catch (err) {
	if (isResponseValidationError(err)) {
		for (const issue of err.issues) {
			// issue.path        -> "nested.count"
			// issue.expected    -> "number"
			// issue.received    -> "string"
			// issue.value       -> "not-a-number"
			// issue.valuePreview, issue.code, issue.message, issue.extra
		}
	}
}
```

### Typed Error Schemas

Declare a client-wide `errorSchema` (for API error envelopes like RFC 7807 or
Stripe) and/or status-keyed `errorSchemas` on the client or endpoint.
`HttpResponseError.parsedBody` is populated automatically, and
`isHttpResponseError(err, status)` narrows both `status` and `parsedBody`. If a
response doesn't match the schema (such as an HTML `502` from a gateway),
`parsedBody` degrades to `undefined` without replacing `HttpResponseError`.

```ts
const createOrder = defineEndpoint({
	method: 'POST',
	path: '/orders',
	resSchema: z.object({ id: z.string() }),
	errorSchemas: {
		409: z.object({ existingId: z.string() }),
		422: z.object({ fields: z.record(z.string(), z.string()) })
	}
})

const result = await api.safe.createOrder()
if (!result.ok) {
	if (isHttpResponseError(result.error, 409)) {
		return result.error.parsedBody?.existingId // string | undefined
	}
	throw result.error
}
```

### Example: handling errors

```ts
import {
	isHttpResponseError,
	isResponseValidationError,
	isRequestTimeoutError
} from 'hanzio/api-wrapper'

try {
	await api.usersGet({ reqParams: { userId: 'u1' } })
} catch (err) {
	if (isHttpResponseError(err, 404)) return null
	if (isHttpResponseError(err, [400, 422])) {
		const problem = err.parseBody(ValidationProblemSchema)
		console.error(err.status, problem ?? err.bodyJson, err.requestId)
	} else if (isHttpResponseError(err)) {
		console.error(err.status, err.bodyJson, err.requestId, err.context)
	} else if (isResponseValidationError(err)) {
		console.error('Schema drift:', err.issues, err.context)
	} else if (isRequestTimeoutError(err)) {
		console.error(`Timed out after ${err.timeoutMs}ms`)
	} else {
		throw err
	}
}
```

## Composite Actions

When a flow spans multiple endpoints (e.g. login then fetch profile, or
fetch + transform), define it as an **action** next to your endpoints instead
of writing a wrapper file. Actions are invoked with the same `api.x(...)`
ergonomics as endpoints and have access to the full client inside their
handler.

Use the **factory form** of `actions` so the `api` inside your handlers is
fully typed against your endpoints:

```ts
import { createApiClient } from 'hanzio/api-wrapper'

const api = createApiClient({
	baseApiUrls: { default: 'https://api.example.com' },
	endpoints: { login, usersGet },
	actions: ({ defineAction }) => ({
		loginAndGetMe: defineAction<{ email: string; password: string }>()({
			handler: async ({ input, api, signal }) => {
				// `api` is typed as ApiClient<typeof endpoints>
				const auth = await api.login({ reqBody: input, signal })
				const me = await api.usersGet({
					reqParams: { userId: auth.data.userId },
					reqHeaders: { Authorization: `Bearer ${auth.data.token}` },
					signal
				})
				return { id: me.data.id, name: me.data.name }
			}
		})
	})
})

const me = await api.loginAndGetMe({ email, password })
// also: await api.request('loginAndGetMe', { email, password })
```

The factory receives `{ api, defineAction }`. `defineAction` returned by the
factory is bound to your endpoints, so `ctx.api` (and `ctx.input`,
`ctx.cache`, etc.) are all properly typed. There is also a top-level
`defineAction` import for ad-hoc usage outside `createApiClient`, but its
`ctx.api` is typed as `any`, so prefer the factory form.

### `defineAction`

Pass an `input` schema to validate action input at runtime. Callers pass the
schema's input type, the handler receives the parsed output, and invalid input
throws `RequestValidationError` (target `input`, category `input_validation`)
before the handler runs. Without a schema, the input type is a
TypeScript-only contract.

**Examples:**

```ts
// Validated input
defineAction({
	input: z.object({ id: z.coerce.number() }),
	handler: ({ input }) => input.id // number
})

// Typed-only input
defineAction<{ id: number }>()({
	handler: ({ input }) => input.id
})

// No input
defineAction({
	handler: () => 'ok'
})
```

`ctx` provides:

| Field | Description |
| --- | --- |
| `input` | The caller input: parsed by the `input` schema, or typed via the generic on `defineAction`. |
| `api` | The client's typed endpoints, automatically scoped with the action's `signal` and `meta` so inner calls inherit cancellation and metadata without manual threading. Calls inside the handler benefit from the same hooks/retries/errors as direct calls. |
| `signal` | Caller's (and scoped client's) `AbortSignal`. Inner `api.*` calls inherit it automatically; pass it into non-client async work. |
| `meta` | Arbitrary metadata passed by the caller. |
| `logger` | Same logger as the client. |
| `cache` | A shared cache (see below). |

The action's **return type is inferred from the handler**. Errors thrown
inside the handler that are already `ApiError` subclasses propagate as-is;
anything else is wrapped in `ActionError`.

Per-call options:

```ts
await api.loginAndGetMe({ email, password }, { signal, meta })
```

Action names must not collide with endpoint names. A `ConfigError` is
thrown at `createApiClient` time if they do.

### Sharing Auth (and Anything Else) Across Actions

`ctx.cache` is a shared key/value cache scoped to the client. The first
`cache(key, fn)` call runs `fn`; subsequent callers get the cached value.
Concurrent callers requesting the same key share a single in-flight promise,
so login isn't fired twice.

```ts
createApiClient({
	baseUrl: 'https://api.example.com',
	endpoints: { login, usersGet },
	actions: ({ defineAction }) => ({
		getUserAuthed: defineAction<{ id: number }>()({
			handler: async ({ input, api, cache, signal }) => {
				const token = await cache(
					'authToken',
					async () => {
						const res = await api.login({
							reqBody: { email, password },
							signal
						})
						return res.data.token
					},
					{ ttlMs: 50 * 60 * 1000 } // optional; without it, lives for the client
				)

				try {
					return await api.usersGet({
						reqParams: { userId: input.id },
						reqHeaders: { Authorization: `Bearer ${token}` },
						signal
					})
				} catch (err) {
					if (isHttpResponseError(err) && err.status === 401) {
						cache.invalidate('authToken')
						// then retry, or rethrow to let the caller handle it
					}
					throw err
				}
			}
		})
	})
})
```

Cache API:

| Method | Description |
| --- | --- |
| `cache(key, fn, { ttlMs? })` | Get-or-compute. De-duplicates concurrent callers. Rejected promises are **not** cached. |
| `cache.get(key)` | Synchronous read; `undefined` if missing or expired. |
| `cache.set(key, value, { ttlMs? })` | Write a value directly. |
| `cache.invalidate(key)` | Drop an entry; next `cache(key, fn)` re-runs `fn`. |
| `cache.clear()` | Drop everything. |

The cache is also exposed on the client itself as `api.cache` for use outside
of action handlers (e.g. clearing auth on logout).

### Sharing a login across clients

`ctx.cache` lives for one client. When every request builds its own client
(one per tenant or per connection, from stored credentials), use
`ConnectionAuthCache` from `hanzio/api-wrapper/connection-auth` instead: one
module-level cache shares a single token exchange per connection across all
of them. It needs `node:crypto` (Bun, Node, Deno, or Workers with
`nodejs_compat`), so it is not part of `hanzio/api-wrapper`.

```ts
import { createApiClient } from 'hanzio/api-wrapper'
import {
	ConnectionAuthCache,
	connectionAuthMiddleware
} from 'hanzio/api-wrapper/connection-auth'

const authCache = new ConnectionAuthCache() // keeps at most 1,000 connections

export function createShopClient(connection: { id: string; apiKey: string; secret: string }) {
	const auth = authCache.bind({
		connectionId: connection.id,
		authInputs: [connection.apiKey, connection.secret],
		refreshMarginMs: 60_000,
		exchange: () => login(connection) // resolves { token, expiresAt }
	})

	return createApiClient({
		name: 'shop',
		baseUrl: 'https://shop.example.com',
		use: [connectionAuthMiddleware(auth)],
		endpoints
	})
}
```

`connectionAuthMiddleware(auth, { header?, format?, refreshOnStatus? })`
attaches the token before each request and, on a 401, rejects that exact token
generation, fetches a fresh token, and retries once without triggering false
`onError` / `logger.error` reports when the retry succeeds.

- Concurrent callers share one exchange, and aborting one caller's wait leaves
  it running for the others.
- Changing any `authInputs` value (a rotated secret) retires the old token: a
  client still using the old credentials can finish its request but cannot
  store its token. The inputs are kept only as an HMAC under a random key.
- `reject(token)` drops a token the API refused, unless a newer login has
  already replaced it. `get({ fresh: true })` always exchanges, for an explicit
  credential check, and never falls back to the old token when it fails.
- `clear()` forgets everything, including exchanges still in flight.

`connectionAuthContract` in [`hanzio/testing`](../testing/README.md#connection-auth-contract)
runs these races against your client.

## Endpoint Configuration Reference

| Option | Required | Description |
| --- | --- | --- |
| `method` | Yes | HTTP method: `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `HEAD`, `OPTIONS`. |
| `path` | Yes | URL path with `:param` placeholders for path params. Joined to the base URL with exactly one `/`. |
| `resSchema` | Yes | Zod schema to validate the response. |
| `reqBodySchema` | No | Zod schema for request body. |
| `reqParamsSchema` | No | Zod schema for path parameters. |
| `reqQuerySchema` | No | Zod schema for query parameters. |
| `reqHeadersSchema` | No | Zod schema for request-specific headers. |
| `reqBodyFormat` | No | `json`, `form-data`, or `urlencoded`. Object and array bodies default to JSON when no `Content-Type` is set. |
| `responseFormat` | No | `auto` (default), `json`, `text`, `blob`, or `arrayBuffer`. Overrides the client's `responseFormat`. |
| `baseApiUrl` | No | Key in `baseApiUrls` for a non-default base URL (checked at compile time and client creation time). |
| `defaultHeaders` | No | Endpoint-specific headers. |
| `timeoutMs` | No | Per-endpoint timeout override in ms (overridden by per-call `timeoutMs`). |
| `totalTimeoutMs` | No | Per-endpoint cumulative deadline across all attempts and retry waits (overridden by per-call `totalTimeoutMs`). |
| `retries` | No | Per-endpoint retry count override (overridden by per-call `retries`). |
| `errorSchema` | No | Replaces the client's `errorSchema` for this endpoint; `false` skips it. |
| `errorSchemas` | No | Status-keyed Zod schemas for HTTP error responses (`{ 409: ..., 422: ... }`). |
| `idempotent` | No | Set `true` on POST/PATCH endpoints safe to retry on 5xx/timeouts. |
| `unwrapResponse` | No | Replaces the client's `unwrapResponse` (before `resFormatter`/`resSchema`); `false` skips it. |
| `resFormatter` | No | `(data, headers) => …` transforms the response before validation (sync or async). `headers` is keyed by lowercase name. |
| `checkResponse` | No | Replaces the client's `checkResponse` (after `resSchema`); `false` skips it. |
| `reqDefaultQueryParams` | No | Default query parameters, overridden per key by `reqQuery`. |
| `doNotEncodeQueryParams` | No | Skip URL encoding for query params. |

## Common Patterns

### Response Formatter

Use `resFormatter` when the raw API response does not match the schema you want
callers to receive.

```ts
export const endpoint = defineEndpoint({
	method: 'GET',
	path: '/data',
	resSchema: z.object({ items: z.array(z.string()) }),
	resFormatter: (data) => {
		const raw = data as { results: { name: string }[] }
		return {
			items: raw.results.map((result) => result.name)
		}
	}
})
```

### Result In Headers

Some calls return their result only in headers. `resFormatter` receives the
response headers (lowercase names) and an empty body as `''`; a missing header
fails `resSchema` as a `ResponseValidationError`. Cloudflare Stream's Tus
"create upload":

```ts
export const tusUploadPost = defineEndpoint({
	method: 'POST',
	path: '', // the base URL itself, e.g. .../accounts/:id/stream
	reqDefaultQueryParams: { direct_user: 'true' },
	defaultHeaders: { 'Tus-Resumable': '1.0.0' },
	reqHeadersSchema: z.object({
		'Upload-Length': z.string(),
		'Upload-Metadata': z.string()
	}),
	resSchema: z.object({ tusEndpoint: z.string(), videoId: z.string() }),
	resFormatter: (_body, headers) => ({
		// `!` is safe: `resSchema` still rejects a missing header.
		tusEndpoint: headers.location!,
		videoId: headers['stream-media-id']!
	}),
	checkResponse: false // no `{ success, errors }` envelope to check
})
```

To read a header alongside the body (`etag`, rate limits), use the response's
`headers` instead.

### Optional And Nullable Fields

```ts
const Schema = z.object({
	required_field: z.string(),
	optional_field: z.string().optional(),
	nullable_field: z.string().nullable(),
	optional_nullable: z.string().nullish()
})
```

### Array Responses

```ts
const resSchema = z.array(
	z.object({
		id: z.number(),
		name: z.string()
	})
)
```

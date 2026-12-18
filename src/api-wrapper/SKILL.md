---
name: hanzio-api-wrapper
description: Building typed HTTP API wrappers with createApiClient, defineEndpoint and Zod in hanzio/api-wrapper — including probing and inferring schemas for poorly documented APIs with hanzio/api-wrapper/dev.
---

# AI Agent Guide: Building API Wrappers

This guide is for AI assistants building HTTP API wrappers with
`hanzio/api-wrapper`. The full API reference (configuration, errors, actions,
retries, pagination, dev tools) lives in [README.md](./README.md).

## Folder Structure

```txt
src/api-wrapper/{api-name}/
├── index.ts
├── types.ts
├── {endpointName}.ts
├── {anotherEndpoint}.ts
└── utils/
    ├── {utilName}.ts
    └── ...
```

### Naming Conventions

- Folder name: lowercase, kebab-case (`github-api`, `stripe`, `shipmondo`).
- Endpoint files: camelCase and action-oriented (`topicsGet.ts`, `usersCreate.ts`, `ordersUpdate.ts`).
- Utility files: camelCase and descriptive (`paginateResults.ts`, `ordersGetAll.ts`).

## Step-By-Step Process

### Step 1: Gather Information

Start from whatever the user has:

1. cURL commands or Chrome DevTools Network logs (method, URL, headers, query, payload, response).
2. Sample JSON responses (prefer multiple real records over one happy-path sample).
3. API documentation or OpenAPI specs (when available).
4. Live credentials, when docs are missing or outdated. Probe read-only first (see [Working With Poorly Documented APIs](#working-with-poorly-documented-apis)).

### Step 2: Create The Index File

Import `createApiClient` and `defineEndpoint` from `hanzio/api-wrapper`; the
root `hanzio` entry does not export them. Use `baseUrl` for single-host APIs
and `baseApiUrls` only when endpoints hit multiple hosts. When the token comes
from a secret store (such as `hanzio/secrets`), create the client at module
level and resolve the header lazily via a `defaultHeaders` function; take
credentials as parameters only when callers supply them per connection.

```ts
import { createApiClient } from 'hanzio/api-wrapper'
import { endpointOne } from './endpointOne'
import { endpointTwo } from './endpointTwo'

export const exampleApi = createApiClient({
	name: 'exampleApi',
	baseUrl: 'https://api.example.com',
	defaultHeaders: () => ({
		Authorization: `Bearer ${getSecret('EXAMPLE_API_TOKEN')}`
	}),
	endpoints: {
		endpointOne,
		endpointTwo
	}
})

export type ExampleApi = typeof exampleApi
```

Client-level options to decide up front:

- **Envelopes (`{ success, result, errors }` or `{ data }`):** add
  `unwrapResponse` on the client so error payloads throw `ApiResponseError`
  *before* `resSchema` runs and every endpoint keeps a clean `resSchema: Item`.
  Endpoints without the envelope set `unwrapResponse: false`.
- **Post-validation checks:** use `checkResponse` when a check needs the parsed
  `resSchema` output.
- **Result in response headers** (e.g. `Location`): read them in
  `resFormatter(body, headers)` (headers are lowercase).
- **Observability:** pass `logger` so failures log with category, status,
  sibling keys and fix hints. If the app uses OpenTelemetry, add
  `use: [otelMiddleware(trace.getTracer('app'))]`.
- **Per-tenant / test specialization:** define the client once and derive
  scoped instances with `client.with({ baseUrl, defaultHeaders, meta, signal, fetch, retryDelayMs: 0 })`
  (pass `shareCache: false` for isolated caches).
- **Typed error payloads:** declare a client-wide `errorSchema` and/or
  per-status `errorSchemas` (`{ 409: ConflictSchema }`) so
  `isHttpResponseError(err, 409)` narrows `err.parsedBody` automatically.
- **Rate limits & shared auth:** put `PQueue` in `useAttempt` so concurrency
  slots release during retry backoff, and use `connectionAuthMiddleware(auth)`
  from `hanzio/api-wrapper/connection-auth` in `use` for automatic 401 refresh.
- **Latency budgets:** set `totalTimeoutMs` alongside per-attempt `timeoutMs`
  when a call must fail within a cumulative deadline across retries.

### Step 3: Create Shared Types

When two or more endpoints share schemas, extract them to `types.ts` and infer
TypeScript types from the schemas instead of duplicating them:

```ts
import { z } from 'zod'

export const ListQueryInput = z.object({
	page: z.number().optional(),
	page_size: z.number().optional()
})
export type ListQueryInput = z.infer<typeof ListQueryInput>

export const ListQueryOutput = <T extends z.ZodType>(itemSchema: T) =>
	z.object({
		data: z.array(itemSchema),
		current_page: z.number(),
		last_page: z.number(),
		per_page: z.number(),
		total: z.number()
	})
export type ListQueryOutput<T extends z.ZodType> = z.infer<
	ReturnType<typeof ListQueryOutput<T>>
>
```

### Step 4: Create Endpoint Files

Give each endpoint its own file with request/response schemas and
`defineEndpoint`:

```ts
import { defineEndpoint } from 'hanzio/api-wrapper'
import { z } from 'zod'

export const UserResponse = z.object({
	id: z.number(),
	name: z.string(),
	email: z.string()
})

export const usersGet = defineEndpoint({
	method: 'GET',
	path: '/users/:userId',
	reqQuerySchema: z.object({ includeInactive: z.boolean().optional() }),
	resSchema: UserResponse
})
```

Always use `defineEndpoint`, never `satisfies ApiEndpoint`:

- Literal `path` types `:params` automatically; if you add `reqParamsSchema`,
  its keys are verified against `:params` at compile time.
- `GET` and `HEAD` reject `reqBodySchema` / `reqBodyFormat`.
- All-optional `reqQuerySchema` / `reqHeadersSchema` let callers omit
  `reqQuery` / `reqHeaders` while still applying Zod `.default(...)` values.
- `resFormatter` and `checkResponse` are typed against `resSchema`.
- Literal `baseApiUrl` is verified against `baseApiUrls`.

Per-endpoint knobs to use when needed:

- `idempotent: true` on `POST`/`PATCH` endpoints that are safe to retry (e.g.
  idempotency key, upsert, or read-only search POST).
- `timeoutMs` / `retries` for slow export endpoints or non-retryable calls.
- `reqBodyFormat: 'urlencoded'` for `application/x-www-form-urlencoded` (OAuth,
  legacy ERPs) and `'form-data'` for multipart uploads.
- `responseFormat: 'json'` for APIs that return JSON with `text/plain` or a
  missing `Content-Type`; `'blob'` or `'arrayBuffer'` for PDFs and binary files.
- `resSchema: z.undefined()` for `204 No Content` `DELETE` endpoints.

### Step 5: Create Utility Functions

Place pagination or multi-step helpers in `utils/`. Use `paginate` with
`initialCursor` for page-number/offset APIs so the cursor type is inferred:

```ts
import { paginate } from 'hanzio/api-wrapper'
import type { ExampleApi } from '../index'

export const usersGetAll = async (api: ExampleApi) => {
	const pages = await Array.fromAsync(
		paginate(
			(page) => api.usersList({ reqQuery: { page } }),
			(res) =>
				res.data.current_page < res.data.last_page
					? res.data.current_page + 1
					: null,
			{ initialCursor: 1 }
		)
	)
	return pages.flatMap((res) => res.data.data)
}
```

## Working With Poorly Documented APIs

When API docs are incomplete, outdated, or missing, do not guess strict schemas
from a single example.

### 1. Probe, Read the Report, Build

Work from live responses, never from guesses. This loop is done when every
route you probed has an endpoint file and a passing test, and the scratch
probe is deleted.

1. **Probe read-only.** Write a scratch script outside `src/` (for example
   `scratch/probe-vendor.ts`) with `createApiProbe`. Call each list route, then
   two or three detail records with different ids, so optional and null fields
   show up in the merge. Use `:param` templates, so every id lands on the same
   route:

   ```ts
   import { createApiProbe } from 'hanzio/api-wrapper/dev'

   const probe = createApiProbe({
   	baseUrl: 'https://api.vendor.example',
   	headers: { Authorization: `Bearer ${process.env.VENDOR_TOKEN}` }
   })

   const list = await probe.get('/v1/orders', { query: { limit: 5 } })
   for (const id of ['ord_1', 'ord_2', 'ord_3']) {
   	await probe.get('/v1/orders/:id', { params: { id } })
   }
   console.log(probe.report())
   ```

   The probe refuses `POST`/`PUT`/`PATCH`/`DELETE`. Pass
   `allowMutations: true` only after the user confirms a write against the live
   API. Failed calls return `{ ok: false, status, error }` and show up in the
   report, so a 401 or 404 won't end the run.

2. **Read `probe.report()`.** Each route section ends in a `defineEndpoint`
   stub. Act on each line of the report:

   | Report line | Do this |
   | --- | --- |
   | `envelope: data (array) + meta` | Client-level `unwrapResponse`, or a shared wrapper schema in `types.ts` |
   | `pagination: …` | A `paginate` helper in `utils/` driven by the named field or `Link` header |
   | `headers: location: …` | Read it in `resFormatter(body, headers)` |
   | `failed: 401 …` | Fix auth before you model anything else |
   | `// values: "open", "closed"` | Open enum: `z.enum([...]).or(z.string())` |
   | `// numeric string, e.g. "149.50"` | `z.coerce.number()` for amounts; keep `z.string()` for ids |
   | `// ISO datetime` / `// ISO date` | Keep `z.string()`, or `z.iso.datetime()` when every sample matched |
   | `// only null observed` | Best-guess type with `.nullish()` |
   | `z.record(z.string(), …)` | The keys are data (ids, dates). Keep the record |

3. **Write endpoints and tests.** One file per endpoint, starting from the
   stub. Build fixtures with
   `JSON.stringify(probe.inspector.suggestFixture('ordersList'), null, 2)`.
   Secrets are already redacted, so replace names, emails and addresses with
   fake ones. Serve the fixtures to the client with `createMockFetch`.

4. **Verify and clean up.** Run `typecheck` and the wrapper's tests until both
   pass, then delete the scratch probe.

For a client that already exists, add `inspectMiddleware()` to `use` instead.
It has the same `report()` and also lists `unmodeled keys` that your
`resSchema` stripped. If the user pastes JSON, run
`inferZodSchemaFromSamples([a, b], { comments: true })`.

### Imports Cheat Sheet

| Import from | For |
| --- | --- |
| `hanzio/api-wrapper` | `createApiClient`, `defineEndpoint`, `defineAction`, `paginate`, errors (`isHttpResponseError`, `describeApiError`), `otelMiddleware`, type helpers |
| `hanzio/api-wrapper/testing` | `createMockFetch`, `jsonResponse` |
| `hanzio/api-wrapper/dev` | `createApiProbe`, `inspectMiddleware`, `inferZodSchema`, `inferZodSchemaFromSamples` (dev only, never in shipped code) |
| `hanzio/api-wrapper/connection-auth` | `ConnectionAuthCache` and `connectionAuthMiddleware` for logins shared across clients |

The root `hanzio` entry exports none of these. Option names and types are in
[README.md](./README.md#endpoint-configuration-reference); let `typecheck`
catch a wrong one.

### 2. Defensive Zod Patterns for Undocumented APIs

- **Prefer `z.object(...)` over `z.strictObject(...)`:** `z.object` strips
  unknown keys by default, so new vendor fields won't break production. Use
  `z.looseObject(...)` only when callers need passthrough fields.
- **Mark uncertain fields `.nullish()`:** undocumented APIs frequently alternate
  between omitting a field and returning `null`.
- **Use open enums for vendor status strings:** `z.enum(['open', 'closed']).or(z.string())`
  preserves autocomplete for known states without failing when the vendor adds
  a new status.
- **Coerce inconsistent types:** use `z.coerce.number()` when an API returns
  numeric strings (`"42.50"`), or `z.union([z.string(), z.number()])` for IDs
  that vary by endpoint.
- **Read validation errors closely:** `describeApiError` shows `available keys`
  (and case/snake_case typo hints), detects HTML login pages vs JSON served as
  `text/plain`, and previews the redacted raw response.

### 3. Common Quirks Checklist

| API quirk | How to handle it |
| --- | --- |
| `{ success: false, result: null, errors }` on HTTP 200 | Client-level `unwrapResponse` (runs before `resSchema`) |
| JSON body with `Content-Type: text/plain` | `responseFormat: 'json'` on endpoint or client |
| `application/vnd.api+json` / `application/problem+json` | Handled automatically |
| `204 No Content` on `DELETE` | `resSchema: z.undefined()` (handled automatically) |
| PDF / image / binary download | `responseFormat: 'blob'` (`z.instanceof(Blob)`) or `'arrayBuffer'` |
| `application/x-www-form-urlencoded` POST | `reqBodyFormat: 'urlencoded'` |
| `next_cursor` / `has_more` / `Link: rel="next"` | `paginate` with the cursor; `initialCursor` for page numbers |
| Slow report / export endpoint | Per-endpoint `timeoutMs` and `retries` |
| Shared OAuth/session login across per-tenant clients | `ConnectionAuthCache` + `connectionAuthMiddleware(auth)` from `hanzio/api-wrapper/connection-auth` |

## Checklist

- [ ] Create folder with API name in kebab-case.
- [ ] Create `index.ts` with `createApiClient` (`baseUrl` for one host, `baseApiUrls` for multiple) and export `export type FooApi = typeof fooApi`.
- [ ] Resolve secrets lazily via a `defaultHeaders` function.
- [ ] Add `unwrapResponse` if the API wraps responses in an envelope or returns errors inside HTTP 200.
- [ ] Create `types.ts` for shared schemas when used by two or more endpoints.
- [ ] Create one file per endpoint using `defineEndpoint` (never `satisfies ApiEndpoint`).
- [ ] Mark `idempotent: true` on `POST`/`PATCH` endpoints that are safe to retry.
- [ ] Set `responseFormat` / `reqBodyFormat` / per-endpoint `timeoutMs` where the API deviates from standard JSON.
- [ ] For poorly documented APIs, probe read-only with `createApiProbe`, build from `probe.report()`, and delete the scratch probe.
- [ ] Test with `createMockFetch` from `hanzio/api-wrapper/testing` passed as `fetch`; don't replace `globalThis.fetch`.

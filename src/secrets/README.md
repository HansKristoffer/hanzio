---
description: Typed secret sets with per-key declarations, Infisical HTTP/CLI loading, CI checks, and runtime isolation.
---

# hanzio secrets

Declare secrets in one map with per-key requirements, defaults, schemas, and
Infisical scope, then await a validated snapshot before starting the app.

```ts
import { z } from 'zod'
import { defineSecretSet, secret } from 'hanzio/secrets'

const secrets = await defineSecretSet(
	{
		DATABASE_URL: secret.required({ schema: z.url() }),
		PORT: secret.optional({ default: '3000', schema: z.coerce.number().int().positive() }),
		RESEND_API_KEY: secret.requiredIn(['staging', 'prod']),
		FEEDREPLY_BASE_URL: secret.optional({ default: 'https://feedreply.app' }),
		S3_ENDPOINT: secret.required({ infisical: false }),
		SENTRY_DSN: secret.optional()
	},
	{
		organizationId: 'infisical-organization-id',
		projectId: 'infisical-project-id',
		secretPath: '/backend'
	}
)

secrets.get('DATABASE_URL')        // string
secrets.get('PORT')                // number
secrets.get('FEEDREPLY_BASE_URL')  // string
secrets.get('RESEND_API_KEY')      // string | undefined
secrets.require('RESEND_API_KEY')  // string (throws MISSING_SECRETS if unset)
```

For tiny scripts (like `prisma.config.ts`), the array shorthand declares every
key as `secret.required()`:

```ts
const secrets = await defineSecretSet(['DATABASE_URL'], {
	organizationId: 'infisical-organization-id',
	projectId: 'infisical-project-id'
})

secrets.get('DATABASE_URL') // string
```

## Per-key declarations

- `secret.required({ infisical?, schema? })`: required in every environment.
- `secret.optional({ default?, infisical?, schema? })`: optional in every
  environment. Supplying a `default` narrows `get(key)` from `T | undefined`
  to `T`, records `'default'` in `sources()`, and still lets `reload()` pick up
  newly added Infisical values. The default stays inside the set and is never
  written to `process.env`, so code that reads `process.env` itself (such as a
  dev-only override) still sees the key as unset.
- `secret.requiredIn(envs, { infisical?, schema? })`: required when the resolved
  environment matches `envs` (such as `['staging', 'prod']`), optional
  otherwise. Use `require(key)` at call sites that need a value or fail with
  `SecretLoadError('MISSING_SECRETS', ...)`.
- `infisical`: defaults to `true`. Set `false` for host-injected variables (such
  as Railway `S3_*`) or an environment list (such as `['prod']`) when `dev`
  comes from local config. Runtime `load()` still loads and validates them as
  declared, while Infisical loaders and `hanzio-secrets check` skip environments
  not covered by `infisical`. `infisical: ['staging', 'prod']` says "from
  `.env` in dev, from Infisical when deployed"; `false` would skip Infisical in
  every environment.
- Empty and whitespace-only values count as missing wherever they come from
  (`process.env`, Infisical, a loader): a required key fails, an optional key
  is `undefined` or its default. Other values are never trimmed.
- `schema`: any object with `parseAsync(value: string)` (including Zod schemas).
  Missing optional/`requiredIn` keys stay `undefined` without calling the
  schema. Parsed values are returned by `get(key)`, `require(key)`, and
  `values()`, while `process.env` mirroring always writes raw strings. Outputs
  must be structured-cloneable; validation errors name only the failing keys and
  never leak values or schema messages.

## Import-safe specs and lazy sets

`defineSecretSpec` produces pure, frozen metadata with zero I/O so it can be
imported by typechecking, build tooling, tests, and `secrets.config.ts`:

```ts
// src/secrets.ts
import { createSecretSet, defineSecretSpec, processEnvLoader, secret } from 'hanzio/secrets'

export const apiSecretsSpec = defineSecretSpec(
	{
		DATABASE_URL: secret.required(),
		RESEND_API_KEY: secret.requiredIn(['staging', 'prod'])
	},
	{
		name: 'api',
		organizationId: 'infisical-organization-id',
		projectId: 'infisical-project-id',
		secretPath: '/backend'
	}
)

export const secrets = createSecretSet(apiSecretsSpec, {
	loader: process.env.NODE_ENV === 'test' ? processEnvLoader : undefined
})

// src/start.ts
await secrets.load()
```

`defineSecretSpec` checks `siteUrl`, `secretPath` and `auth` right away, but
`organizationId` and `projectId` only when a set loads from Infisical or
`hanzio-secrets check` runs. An id can come from the deploy, such as
`projectId: process.env.INFISICAL_PROJECT_ID ?? ''`, and stay empty in a
checkout where `.env` sets every key.

`createSecretSet` and `defineSecretSet` accept a `SecretSpec`, a shape object,
or an array of key names. Reading before `load()` throws `CONFIGURATION`.
`load()` is idempotent after success, shares concurrent loads, and retries after
failure; `reload()` refreshes and retains the last good snapshot on failure.

Every `SecretSet` and `LazySecretSet` exposes a read-only `spec` property
(`{ name?, keys, infisical }`, never values). `spec.infisical` is preserved even
when a conditional `loader` (such as `processEnvLoader` in tests) overrides
Infisical at runtime, so `hanzio-secrets check` can import `secrets` directly.

To wrap `createSecretSet` without losing its types, take `SecretSetInput` and
forward `SecretSetArgs`. `SecretSetOptions<typeof spec>` names the options for
one input.

```ts
import { createSecretSet, type SecretSetArgs, type SecretSetInput } from 'hanzio/secrets'

export function createAppSecretSet<const Input extends SecretSetInput>(
	input: Input,
	...options: SecretSetArgs<Input>
) {
	return createSecretSet(input, ...options)
}
```

## Backends that read secrets at import

Prisma, Better Auth and similar libraries read their secrets when they load,
so a backend has to load its set before anything imports them:

1. Put the spec in its own module (`secretSpec.ts`) with `defineSecretSpec`.
   It does no I/O, so `secrets.config.ts`, scripts and tests can import it.
2. Load the set in another module (`secrets.ts`):
   `export const secrets = await defineSecretSet(secretSpec)`.
3. Make that module the entry point's first import, so every later import sees
   loaded secrets.
4. In tests, replace `secrets.ts` (for example with `mock.module` in a Bun
   preload) so unit tests never reach Infisical.

## Checking Infisical in CI

`hanzio/secrets/check` and the `hanzio-secrets` CLI verify that declared secrets
exist in Infisical across environments. By default they use metadata-only
listing (`listInfisicalSecretKeys`, calling `GET /api/v4/secrets` with
`viewSecretValue=false&expandSecretReferences=false&includeImports=true`), so CI
PR runners only need Infisical's `describeSecret` RBAC permission on `staging`
and `prod`, never `readValue`.

```ts
// secrets.config.ts
import { defineSecretsConfig } from 'hanzio/secrets/check'
import { secrets as apiSecrets } from './apps/api/src/secrets'
import { workerSecretsSpec } from './apps/worker/src/secrets'

export default defineSecretsConfig({
	environments: ['dev', 'staging', 'prod'],
	checkValues: ['dev'], // verify empty strings & per-key schemas in dev (requires readValue)
	sets: [
		{ name: 'api', spec: apiSecrets },
		{ name: 'worker', spec: workerSecretsSpec }
	]
})
```

```sh
# Metadata-only check across configured environments (values checked in dev per config)
npx hanzio-secrets check

# Check specific environments, force value/schema checks, or list unused Infisical keys
npx hanzio-secrets check --env prod
npx hanzio-secrets check --env dev --check-values
npx hanzio-secrets check --unused
```

Each environment prints one line: how many required keys Infisical has, and
which optional keys are set or missing.

```text
✅ api/prod: 2 required key(s) present, 1/2 optional key(s) set (missing: SENTRY_DSN) (metadata)
```

- `checkValues: true` (or `--check-values`) fetches plaintext values in memory to
  catch empty or whitespace-only strings and per-key schema failures (values
  are never logged or returned).
- `--env` naming an environment that no set checks is an error that lists the
  environments the config does check.
- `--unused` reports extra keys present in Infisical that no checked spec
  declares for that `(projectId, secretPath, environment)` folder, or says
  there are none. It is informational and does not fail the command.
- Universal Auth logins and CLI organization exchanges are reused across all
  `(projectId, environment)` targets within one check run.
- Use `listInfisicalSecretKeys(options)` from `hanzio/secrets` directly when
  building custom tooling.
- The bin has a `node` shebang. A `secrets.config.ts` runs under Bun when `bun`
  is on PATH, so its imports resolve as they do in your app; without Bun,
  Node 22.18+ loads it and a failure says to install Bun.
- With isolated installs (`linker = "isolated"` in `bunfig.toml`), the
  `hanzio-secrets` bin exists only in packages that depend on `hanzio`
  directly. Add `hanzio` to the root `package.json` to run it from the
  repository root.

## Authentication and scope

`auth` supports three modes:

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Uses HTTP when both client credentials are nonempty; otherwise uses the signed-in CLI session. |
| `http` | Requires both client credentials when remote loading is needed; never falls back to the CLI. |
| `cli` | Uses the signed-in CLI session even when client credentials exist. |

Credentials come from `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`
(overridable with `clientIdEnvKey` / `clientSecretEnvKey`). When neither is set,
`auto` and `http` read `~/.infisical/universal-auth.json`
(`INFISICAL_UNIVERSAL_AUTH_FILE` overrides the path):
`{ "clientId", "clientSecret", "siteUrl" }`, matched to `siteUrl`.

For local development, sign in with the Infisical CLI for your `siteUrl`
(default `https://eu.infisical.com`):

```sh
infisical login --domain=https://eu.infisical.com
```

CLI reads run `infisical user get token --plain`, exchange the session through
`/api/v3/auth/select-organization` when the active organization differs, and
fetch secrets over HTTP (with imports and reference expansion). Concurrent sets
within a process share one CLI read, and `~/.infisical/hanzio-cli.lock` queues
reads across processes. An expired session or login prompt fails within 5
seconds with `AUTHENTICATION`.

## Environments

Selection order is the explicit `environment` option, `SECRETS_ENV`, then
`NODE_ENV`:

- `dev` / `development` -> `'dev'`
- `staging` -> `'staging'`
- `prod` / `production` -> `'prod'`
- Unset / `test` `NODE_ENV` (with `SECRETS_ENV` unset) -> `'dev'`
- Custom Infisical environment: `environment: { slug: 'preview-123' }`

Explicit unknown values and empty `SECRETS_ENV` fail with `CONFIGURATION`.
`environment` also accepts a callback resolved once on the first successful
load. Call `getSecretEnvironment()` to read the resolved standard environment
from `SECRETS_ENV` and `NODE_ENV`.

## Overrides, isolation, and reload

Genuine `process.env` overrides take precedence over loaders and defaults. By
default, loaded raw strings are mirrored to `process.env` and tracked in memory
so `reload()` and other sets never mistake a mirror for a genuine override.
Defaults are never mirrored. Pass `writeToProcessEnv: false` to keep values
inside the set (recommended for multi-organization processes and frontend
builds).

Pass `readFromProcessEnv: false` to load every key from Infisical (or the
`loader`) even when it is set locally, for example a script that reads
production data next to a local `.env`. It also turns `writeToProcessEnv` off
unless you set it, so the local values stay as they were:

```ts
const prod = await defineSecretSet(secretSpec, {
	environment: 'prod',
	readFromProcessEnv: false
})
```

To skip the set altogether, `loadInfisicalSecrets` takes a spec's Infisical
options as they are: `loadInfisicalSecrets({ ...spec.infisical, keys,
environment })`.

Concurrent `load()` and `reload()` calls share one load while each caller keeps
its own `timeoutMs` (default 60,000) and `signal`. Transient Infisical HTTP
failures (network errors, 10s per-attempt timeouts, 429, 5xx) retry with
jittered exponential backoff until the deadline.

`values()`, `sources()`, and `get(key)` return copies so callers cannot mutate
cached snapshots.

## Sources, logs, and errors

Successful loads log `Loaded secrets` to stderr with environment, count,
duration, and source counts (built-in labels: `process.env`, `default`,
`Infisical HTTP`, `Infisical HTTP (identity file)`, `Infisical CLI session (...)`,
`Cloudflare Worker bindings`). Pass `logger: false` to silence logs, or a custom
`{ info, error, warn? }` logger.

All failures throw `SecretLoadError` with a stable `code` (`CONFIGURATION`,
`AUTHENTICATION`, `HTTP`, `CLI`, `VALIDATION`, `MISSING_SECRETS`, `TIMEOUT`,
`ABORTED`, `LOADER`) and sanitized messages containing only key names, IDs, and
paths, never values, tokens, or raw responses.

## Explicit loaders and Cloudflare Workers

Use `hanzio/secrets/worker` for a runtime-neutral entry point with no Node/Bun
built-ins, Zod, or Infisical dependencies:

```ts
import {
	cloudflareWorkerEnvLoader,
	defineSecretSet,
	secret
} from 'hanzio/secrets/worker'

export default {
	async fetch(_request: Request, env: { APP_SECRET: string }) {
		const secrets = await defineSecretSet(
			{
				APP_SECRET: secret.required(),
				FEATURE_MODE: secret.optional({ default: 'standard' })
			},
			{
				loader: cloudflareWorkerEnvLoader(env),
				environment: 'prod',
				logger: false
			}
		)

		return new Response(secrets.get('FEATURE_MODE'))
	}
}
```

Available loaders:

- `infisicalLoader({ organizationId, projectId, clientId, clientSecret, ... })`
- `processEnvLoader`
- `cloudflareWorkerEnvLoader(bindings)` (strings, finite numbers, booleans, and
  plain JSON become strings; KV/D1/R2/resource bindings read as missing)

## Vite and public configuration

Import Vite helpers from `hanzio/secrets/vite`. By default, `getViteDefine` and
`viteSecretSetPlugin` accept only sets whose declared keys all start with
`VITE_`. Mixed sets require an explicit `publicKeys` allowlist. Optional keys
without a value are omitted from the bundle, and Vite built-in constants
(`MODE`, `BASE_URL`, `PROD`, `DEV`, `SSR`) cannot be overridden.

```ts
import { defineConfig } from 'vite'
import { readPublicConfig, secret, viteSecretSetPlugin } from 'hanzio/secrets/vite'

const publicConfig = readPublicConfig(
	{
		VITE_API_URL: secret.required(),
		VITE_SENTRY_DSN: secret.optional(),
		VITE_POSTHOG_HOST: secret.optional({ default: 'https://eu.i.posthog.com' })
	},
	process.env
)

export default defineConfig({
	plugins: [viteSecretSetPlugin(publicConfig)]
})
```

`readPublicConfig` is synchronous, runtime-neutral (also exported from
`hanzio/secrets/worker`), and accepts a `SecretSpec`, shape object, or key array.
It never fetches secrets or writes `process.env`.

## Migrating to 6.0

- Replace `defineSecretSet(requiredKeys, { optional, schema })` with per-key
  declarations (`secret.required()`, `secret.optional({ default?, schema? })`,
  `secret.requiredIn(envs, { schema? })`) or `defineSecretSpec(shape, options)`.
  The `['KEY_A', 'KEY_B']` array shorthand still works for all-required sets.
- Replace `set.secret(key)` and `set.optional(key)` with `set.get(key)`, use
  `set.require(key)` to assert optional/`requiredIn` keys, and replace
  `set.secrets()` / `set.parsed()` with `set.values()`.
- Update `readPublicConfig` callers from `(keys, env, { optional })` to a shape
  object or `SecretSpec`, and switch to `.get()` / `.require()` / `.values()`.
- `getViteDefine` / `viteSecretSetPlugin` check all declared keys in
  `set.spec.keys` (including unset optional keys) for the `VITE_` prefix unless
  `publicKeys` is passed.

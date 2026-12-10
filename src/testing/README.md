---
description: bun:test helpers - restorable module mocks, a deep Prisma mock, a minimal window shim, and a race contract for API clients that share logins.
---

# hanzio/testing

For `bun:test`. The module can be imported outside Bun; `bun:test` is only
loaded when a helper that needs it runs.

```ts
import {
	connectionAuthContract,
	createPrismaMock,
	installWindowShim,
	ModuleMocker,
	mockCallArg,
	noopLogger
} from 'hanzio/testing'
```

## Restorable module mocks

Bun's `mock.module` replaces a module for the whole test run, and
`mock.restore()` does not undo it, so a stub in one file leaks into every file
that runs after it. `ModuleMocker` spreads the real exports under your
overrides and `clear()` puts the originals back.

```ts
const moduleMocker = new ModuleMocker()
await moduleMocker.mock(path.resolve(import.meta.dir, '../lib/posthog.ts'), () => ({
	captureException: mock()
}))
afterAll(() => moduleMocker.clear())
```

Bun resolves a specifier from the file that registers the mock, which would be
hanzio's: a relative path points into hanzio, and under isolated installs a
package name can find another copy or none. Pass your source root, and the
mocker resolves package names from there and other paths relative to it:

```ts
const moduleMocker = new ModuleMocker(path.resolve(import.meta.dir, '..'))
await moduleMocker.mock('lib/posthog.ts', () => ({ captureException: mock() }))
await moduleMocker.mock('ai', () => ({ generateText: mock() }))
```

An override the real module does not export throws (`lib/posthog.ts has no
export "captureExeption" (has: captureException, …)`), because Bun would drop
it and leave the real export in place. Type the overrides against the real module with
`moduleMocker.mock<typeof import('../lib/posthog')>(…)`.

`replace(specifier, factory)` registers `factory` as the whole module without
importing the real one, for modules that do I/O at import time. It throws when
the specifier does not resolve. `clear()` does not undo it; `replace` resolves
to a function that does, still without importing the real module: the next
import loads it. A module that imported the stub before the restore keeps it.

```ts
const restoreDb = await moduleMocker.replace('lib/db.ts', () => ({ db: fakeDb }))
afterAll(restoreDb)
```

Or give the constructor a resolver for your own shorthand:

```ts
const moduleMocker = new ModuleMocker((specifier) =>
	specifier.startsWith('@/') ? path.resolve(srcDir, specifier.slice(2)) : specifier
)
```

## Prisma

`createPrismaMock<Client>(mock)` builds a client where every model method is a
Bun mock created on first access. Register it in place of the module that
exports your client, spreading that module's other exports so they keep
working for every file in the run:

```ts
import { mock } from 'bun:test'
import * as prismaClientExports from '@prisma/client'
import type { prisma } from '../lib/prisma'

export const prismaMock = createPrismaMock<typeof prisma>(mock)
mock.module(path.resolve(import.meta.dir, '../lib/prisma/index.ts'), () => ({
	...prismaClientExports,
	prisma: prismaMock
}))

beforeEach(() => prismaMock.$reset())
prismaMock.user.findUnique.mockResolvedValue({ id: 'u1' })
```

Model and method names are checked against the client type; arguments and
return values are not. Methods that return a promise take `mockResolvedValue`;
sync client methods such as `$on` and `$extends` take `mockReturnValue`. Every
root property is either a delegate of mocks or a single mock, so a nested
client API such as `$metrics.json()` cannot be mocked through it; assign your
own object instead (`prismaMock.$metrics = { json: mock() } as never`).

## Window shim

`installWindowShim(href?)` installs a minimal `window` (`location`,
`localStorage`, no-op event listeners) for code that only probes for one, and
returns a reset for `afterEach` (with `.restore()` to restore the previous
`globalThis.window` or delete it when none existed). Tests may assign a partial
`window`; the shim keeps the `location`, `localStorage`, listeners and any extra
own properties from it, because libraries such as axios and PostHog read them at
import time. Assign `undefined` or `null` to simulate server rendering: `window`
reads as that value until the reset puts the shim back. It deliberately
installs no `document`, which Vue and PrismJS would treat as a full DOM.

```ts
// test-setup.ts, preloaded through bunfig.toml
afterEach(installWindowShim())
```

Pass `keep` for properties every reset should put back, which also stay when a
test assigns a partial `window` without them:

```ts
afterEach(installWindowShim('http://localhost/', { keep: { performance } }))
```

`createTestStorage()` is the in-memory `Storage` it uses.

## Connection auth contract

`connectionAuthContract` registers the race tests every API client built on
`ConnectionAuthCache` ([`hanzio/api-wrapper/connection-auth`](../api-wrapper/README.md#sharing-a-login-across-clients))
must pass, run through the real client and transport: shared refreshes,
rotated credentials, late 401s, aborted waiters and failed fresh logins.

```ts
await connectionAuthContract({
	reset: () => authCache.clear(),
	create: (fetch, variant) => new ShopApi(credentialsFor(variant), fetch),
	identityChanges: ['apiKey', 'secret'],
	isLogin: (url) => url.endsWith('/oauth/token'),
	loginResponse: (token) => Response.json({ access_token: token, expires_in: 3600 }),
	readResponse: () => Response.json({ items: [] }),
	tokenHeader: 'authorization'
})
```

`create(fetch, variant)` builds a client. `variant` is one of
`identityChanges` (must force a new login), `'settings'` (must reuse it),
`'connection'` (another connection) or `'secret'` (a rotated secret). `read()`
makes one request and, on a 401, calls `reject` and retries once; if the retry
also returns 401, `read()` must reject with an error carrying `{ status: 401 }`.
`login()` forces a fresh login. `tokenHeader` is matched case-insensitively, and
`'authorization'` expects `Bearer <token>`.

## Small helpers

```ts
const input = mockCallArg<CreateUserInput>(createUser) // call 0, argument 0
mockCallArg<boolean>(createUser, 1, 1) // call 1, argument 1, throws if missing
mockCallArg<CreateUserInput>(createUser, -1) // the last call, like calls.at(-1)

runJob({ logger: noopLogger }) // trace…fatal discard; bind/child return itself
```

## Engine and schema test helpers

Synchronous, runtime-neutral (Bun and Node 22) helpers with zero `zod` import. They call `.toJSONSchema()`, `.safeEncode()`, and `.safeDecode()` directly on schemas passed by the caller.

- `Equal`, `Expect`, `IsAny`, `NoAny`: compile-time type-test assertions.
- `seededRandom(seed)`: deterministic PRNG returning floats in `[0, 1)`.
- `roundTripFailures(codec, samples, { equals? })`: checks `safeDecode(safeEncode(x))` against `x` using `node:util`'s `isDeepStrictEqual` by default (reporting failures when encode/decode fails or throws, e.g. on unidirectional `.transform()`).
- `assertJsonSchemaSafe(schema, label?)`: calls `toJSONSchema({ io: 'input' })` and `toJSONSchema({ io: 'output' })`, throwing with the failing direction (e.g. `.transform()` on `output`).
- `forEachRegistered(registry, fixtures, visit)`: pairs every registry key with a total fixture map (`NoExtraKeys` at compile time and exact parity at runtime).
- `transitionGraphProblems({ initial, transitions, terminal? })`: checks any transition table (including `createStateMachine(...).config.stateTransitions`) for unreachable states, unknown targets, and outgoing edges from terminal states.

```ts
import {
	assertJsonSchemaSafe,
	forEachRegistered,
	roundTripFailures,
	seededRandom,
	transitionGraphProblems,
	type Equal,
	type Expect
} from 'hanzio/testing'

type _Check = Expect<Equal<1, 1>>
const next = seededRandom(42)
assertJsonSchemaSafe(WireSchema, 'WireSchema')
expect(roundTripFailures(DateCodec, [new Date(0)])).toEqual([])
forEachRegistered(registry, fixtures, (key, entry, fixture) => {
	// run contract test per registered kind
})
expect(
	transitionGraphProblems({
		initial: 'draft',
		transitions: machine.config.stateTransitions,
		terminal: ['paid', 'void']
	})
).toEqual([])
```

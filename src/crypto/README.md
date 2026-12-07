---
description: Web Crypto helpers - base64/hex encoding, constant-time compare, random tokens, SHA-256, HMAC and webhook signatures, AES-GCM sealing.
---

# hanzio/crypto

Built only on `globalThis.crypto` (Web Crypto), so it runs in browsers, Workers,
Bun and Node ≥ 19. On Node 18, `globalThis.crypto` may be missing; fix that with
`globalThis.crypto ??= (await import('node:crypto')).webcrypto`. Nothing here
imports `node:crypto`. Hashing and HMAC are async because Web Crypto is; for
synchronous versions on Node or Bun, see [`hanzio/crypto/node`](#synchronous-helpers-hanziocryptonode).

```ts
import {
	createSealer,
	randomToken,
	safeEqual,
	sha256Hex,
	verifyHmacSignature,
	verifySvixSignature
} from 'hanzio/crypto'
```

## Encoding

| Function | Notes |
| --- | --- |
| `encodeBase64(bytes)` / `decodeBase64(value)` | standard alphabet, padded output; decoding accepts missing padding |
| `encodeBase64Url(bytes)` / `decodeBase64Url(value)` | URL-safe, unpadded output; decoding accepts padding |
| `bytesToHex(bytes)` / `hexToBytes(value)` | lowercase output; decoding accepts either case |
| `utf8Encode(string)` / `utf8Decode(bytes)` | invalid UTF-8 decodes to U+FFFD |

`bytes` may be a `Uint8Array` or an `ArrayBuffer`. Decoders throw a `TypeError` on
invalid input, and the message never contains the input.

## Compare and random

```ts
safeEqual(providedToken, expectedToken) // string | BytesLike, strings compared as UTF-8
randomToken() // 32 random bytes as base64url (43 chars)
randomToken(16) // 22 chars
randomHex(16) // 32 lowercase hex chars (default 32 bytes → 64 chars)
randomBytes(12) // Uint8Array
```

`safeEqual` always loops over the longer input and never exits early, so timing
can reveal the **lengths** of the inputs but not where they differ. That is fine
for comparing against fixed-length secrets or digests. If the length itself is
sensitive, hash both sides first (`safeEqual(await sha256(a), await sha256(b))`).

## Hashing and HMAC

```ts
await sha256('abc') // Uint8Array
await sha256Hex('abc') // 'ba7816bf…'

await hmacSign(secret, body) // hex HMAC-SHA-256
await hmacSign(secret, body, { algorithm: 'SHA-512', encoding: 'base64url' })

// Meta / GitHub style: `x-hub-signature-256: sha256=<hex>`
await verifyHmacSignature(appSecret, rawBody, request.headers.get('x-hub-signature-256') ?? '', {
	prefix: 'sha256='
})

// Twilio: `X-Twilio-Signature` is base64 HMAC-SHA-1 over the full URL followed by
// each POST field's name and value, sorted by name
const form = new URLSearchParams(rawBody)
const signed = request.url + [...form.keys()].sort().map((name) => name + form.get(name)).join('')
await verifyHmacSignature(env.TWILIO_AUTH_TOKEN, signed, request.headers.get('x-twilio-signature') ?? '', {
	algorithm: 'SHA-1',
	encoding: 'base64'
})
```

| Option | Default | Values |
| --- | --- | --- |
| `algorithm` | `'SHA-256'` | `'SHA-256' \| 'SHA-384' \| 'SHA-512' \| 'SHA-1'` |
| `encoding` | `'hex'` | `'hex' \| 'base64' \| 'base64url'` |
| `prefix` (verify only) | none | stripped before decoding; if it is missing, the result is `false` |

`'SHA-1'` exists only to verify legacy webhook senders, such as Twilio and
Intercom or GitHub's `x-hub-signature: sha1=<hex>`. Don't use it to sign
anything new.

`verifyHmacSignature` decodes the signature and checks it with
`crypto.subtle.verify`, which compares in constant time. A malformed, truncated
or wrongly prefixed signature returns `false`. Configuration errors throw: an
empty secret, or an unknown algorithm or encoding.

## Svix / Standard Webhooks

Resend, Clerk and other Svix-based providers sign
`${id}.${timestamp}.${body}` with HMAC-SHA-256, using the base64 key inside the
`whsec_` secret.

```ts
const ok = await verifySvixSignature({
	secret: env.RESEND_WEBHOOK_SECRET, // 'whsec_…'
	payload: rawBody, // the exact raw body, not re-serialized JSON
	headers: request.headers, // Headers or a plain record
	toleranceSec: 300, // default
	now: Date.now() // default, in milliseconds
})
```

- Reads the `svix-id`, `svix-timestamp` and `svix-signature` headers. If they are
  missing, it reads `webhook-id`, `webhook-timestamp` and `webhook-signature`.
  Header lookup ignores case, also for plain records and Node `IncomingHttpHeaders`
  (reading the first element of array values).
- The signature header is a space-separated list. Every `v1,<base64>` entry is
  checked, so verification keeps working while the provider rotates the secret.
- Returns `false` for missing headers, a non-integer timestamp, a timestamp more
  than `toleranceSec` from `now` in either direction, or no matching signature.
  An invalid secret throws a `TypeError`; an invalid `toleranceSec` or `now`
  throws a `RangeError`.

## Sealing (AES-256-GCM)

```ts
const sealer = createSealer({
	secret: env.APP_SECRET,
	info: 'myapp.oauth-tokens.v1' // use a different value for each purpose
})

const sealed = await sealer.sealJson({ accessToken }) // 'enc:v1:…'
const tokens = await sealer.openJson<{ accessToken: string }>(sealed)

await sealer.seal('plain text')
await sealer.open(sealed)
```

- The key is derived from `secret` with HKDF-SHA-256 (`salt`, default empty;
  `info`, default `'hanzio.sealer.aes-256-gcm.v1'`). Derivation runs once per
  sealer, and the resulting `CryptoKey` cannot be exported.
- Each value gets a random 96-bit IV.
- The envelope is `enc:v1:<b64url(iv)>.<b64url(tag)>.<b64url(ciphertext)>`.
- `open` throws a `SealerError` with one of these codes:
  - `'malformed'`
  - `'unsupported_version'`, for `enc:vN:` values other than v1
  - `'decrypt_failed'`, for a wrong key, salt or info, or tampered data

  Error messages never contain the secret or the plaintext.
- `sealJson` stores `JSON.stringify(value)`. It throws for `undefined` and for
  functions.
- `fallbacks: [{ secret?, salt?, info? }]`: older contexts `open` also tries, so
  values sealed before a rename or a secret rotation stay readable. `seal`
  always uses the primary `secret`, `salt` and `info`. A fallback without a
  `secret` property uses the primary secret. One whose `secret` is `undefined`
  or empty is skipped, so it can read an optional env key. Note that fallback
  entries do **not** inherit `salt` or `info` from the primary options — they
  reset to their defaults unless explicitly set on the fallback entry:

  ```ts
  const sealer = createSealer({
  	secret: process.env.APP_SECRET,
  	info: 'app.credentials.v1',
  	fallbacks: [{ secret: process.env.APP_SECRET_PREVIOUS, info: 'app.credentials.v1' }]
  })
  ```

- `needsReseal(sealed)` is `true` when only a fallback opens the value, so a
  background job can seal it again under the primary context and the fallback
  can be dropped later. It is also `true` for an unsealed value that
  `passthroughUnsealed` lets through, and it throws like `open` for anything
  `open` cannot read. The async sealer returns a promise, the sync one a
  boolean.

  ```ts
  if (await sealer.needsReseal(row.credentials)) {
  	await save(row.id, await sealer.sealJson(await sealer.openJson(row.credentials)))
  }
  ```

- `passthroughUnsealed: true`: `open` and `openJson` return a value that was
  never sealed (`{}`, a legacy plaintext) unchanged instead of throwing.
  Malformed `enc:v1:` values and other envelope versions still throw.

## Synchronous helpers (`hanzio/crypto/node`)

For code that cannot await (formatters, getters, Prisma result extensions,
stored-hash lookups), `hanzio/crypto/node` has synchronous twins on
`node:crypto`. They take the same arguments, throw for the same bad ones, and
return the same strings as the async helpers.

```ts
import { hmacSignSync, sha256HexSync } from 'hanzio/crypto/node'

sha256HexSync(apiKey) // === await sha256Hex(apiKey)
hmacSignSync(secret, body, { encoding: 'base64url' }) // === await hmacSign(secret, body, { encoding: 'base64url' })
```

### Synchronous sealing

`createSealerSync` takes the same options and writes the same envelope as
`createSealer`. Either sealer opens what the other sealed.

```ts
import { createSealerSync } from 'hanzio/crypto/node'

const secrets = createSealerSync({
	secret: getSecret('APP_SECRET'),
	salt: 'lullu.secret-json.salt.v1',
	info: 'lullu.secret-json.aes-256-gcm.v1',
	fallbacks: [{ salt: 'hellu.secret-json.salt.v1', info: 'hellu.secret-json.aes-256-gcm.v1' }],
	passthroughUnsealed: true
})

const stored = secrets.sealJson(credentials)
const credentials = secrets.openJson<Credentials>(row.credentials)
```

The envelope and key derivation match lullu/hellu's `secret-json.ts`, so values
already stored keep opening without re-encryption, as long as three inputs
match: the secret as UTF-8 bytes, `salt`, and `info`.

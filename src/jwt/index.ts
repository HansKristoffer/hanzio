import {
	decodeBase64Url,
	encodeBase64Url,
	utf8Decode,
	utf8Encode
} from '../crypto/encoding'
import { getSubtleCrypto } from '../crypto/hash'
import type { Result } from '../promise'
import { isRecord } from '../guard'

export type JWTPayload = Record<string, unknown>

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512'

export type JwtHeader = {
	alg: string
	typ?: string | undefined
} & Record<string, unknown>

export type JwtSignOptions = {
	/** Seconds from now until `exp`. */
	expiresIn?: number | undefined
	/** Seconds from now until `nbf`. */
	notBefore?: number | undefined
	issuer?: string | undefined
	audience?: string | readonly string[] | undefined
	/** Default: `'HS256'` */
	algorithm?: JwtAlgorithm | undefined
}

export type JwtVerifyOptions = {
	/** Clock skew tolerance for `exp`/`nbf`, in seconds. Default: 0 */
	leewaySec?: number | undefined
	/** Required `iss` value. */
	issuer?: string | undefined
	/** Required `aud` value (matches a string `aud` or an entry of an array `aud`). */
	audience?: string | undefined
	/** Accepted header `alg` values. Default: all of HS256/HS384/HS512. */
	algorithms?: readonly JwtAlgorithm[] | undefined
}

export type JwtVerifyErrorCode =
	| 'malformed'
	| 'unsupported_alg'
	| 'invalid_signature'
	| 'expired'
	| 'not_yet_valid'
	| 'invalid_issuer'
	| 'invalid_audience'

export class JwtVerifyError extends Error {
	readonly code: JwtVerifyErrorCode

	constructor(code: JwtVerifyErrorCode) {
		super(`JWT verification failed: ${code}`)
		this.name = 'JwtVerifyError'
		this.code = code
	}
}

const HASHES: Record<JwtAlgorithm, string> = {
	HS256: 'SHA-256',
	HS384: 'SHA-384',
	HS512: 'SHA-512'
}
const ALGORITHMS: readonly JwtAlgorithm[] = ['HS256', 'HS384', 'HS512']
const BASE64URL = /^[A-Za-z0-9_-]*$/
const KEY_CACHE_LIMIT = 100

/**
 * Signs `payload` as a compact JWS. `iat` is always set to now.
 * Claims derived from `options` (`exp`, `nbf`, `iss`, `aud`) override the same
 * claims in `payload`; payload claims are kept when the option is not given.
 */
export async function jwtSign<Payload extends object = JWTPayload>(
	payload: Payload,
	secret: string,
	options: JwtSignOptions = {}
): Promise<string> {
	if (typeof secret !== 'string' || secret.length === 0) {
		throw new TypeError('JWT secret must not be empty')
	}
	const {
		expiresIn,
		notBefore,
		issuer,
		audience,
		algorithm = 'HS256'
	} = options
	if (!Object.hasOwn(HASHES, algorithm)) {
		throw new TypeError(`Unsupported JWT algorithm: ${algorithm}`)
	}

	const now = Math.floor(Date.now() / 1000)
	const claims: JWTPayload = { ...(payload as JWTPayload), iat: now }
	if (expiresIn !== undefined) claims.exp = now + toSeconds(expiresIn)
	if (notBefore !== undefined) claims.nbf = now + toSeconds(notBefore)
	if (issuer !== undefined) claims.iss = issuer
	if (audience !== undefined) claims.aud = audience

	const data = `${encodeJson({ alg: algorithm, typ: 'JWT' })}.${encodeJson(claims)}`
	const key = await getKey(secret, algorithm)
	const signature = await getSubtleCrypto().sign('HMAC', key, utf8Encode(data))

	return `${data}.${encodeBase64Url(signature)}`
}

/** Verifies a token. Returns `null` for any failure; use `jwtVerifyResult` for the reason. */
export async function jwtVerify<Payload extends object = JWTPayload>(
	token: string,
	secret: string,
	options?: JwtVerifyOptions
): Promise<Payload | null> {
	try {
		const result = await jwtVerifyResult<Payload>(token, secret, options)
		return result.ok ? result.data : null
	} catch {
		return null
	}
}

/**
 * Verifies signature, `exp`/`nbf` and optional `iss`/`aud`.
 * Token problems are returned as a failed `Result`; configuration problems
 * (no Web Crypto, empty secret, invalid `leewaySec`) throw.
 */
export async function jwtVerifyResult<Payload extends object = JWTPayload>(
	token: string,
	secret: string,
	options: JwtVerifyOptions = {}
): Promise<Result<Payload, JwtVerifyError>> {
	if (typeof secret !== 'string' || secret.length === 0) {
		throw new TypeError('JWT secret must not be empty')
	}
	const { leewaySec = 0, issuer, audience, algorithms = ALGORITHMS } = options
	if (!Number.isFinite(leewaySec) || leewaySec < 0) {
		throw new TypeError(
			`Expected a non-negative finite leewaySec, got ${leewaySec}`
		)
	}

	const decoded = jwtDecode<JWTPayload>(token)
	if (!decoded) return fail('malformed')

	const { alg } = decoded.header
	// Only header algs that are both known HMAC algs and explicitly allowed; never 'none'.
	if (
		!Object.hasOwn(HASHES, alg) ||
		!algorithms.includes(alg as JwtAlgorithm)
	) {
		return fail('unsupported_alg')
	}

	const lastDot = token.lastIndexOf('.')
	let signature: Uint8Array<ArrayBuffer>
	try {
		signature = decodeBase64Url(token.slice(lastDot + 1))
	} catch {
		return fail('malformed')
	}

	const key = await getKey(secret, alg as JwtAlgorithm)
	const isValid = await getSubtleCrypto().verify(
		'HMAC',
		key,
		signature,
		utf8Encode(token.slice(0, lastDot))
	)
	if (!isValid) return fail('invalid_signature')

	const { payload } = decoded
	const { exp, nbf } = payload
	if (exp !== undefined && typeof exp !== 'number') return fail('malformed')
	if (nbf !== undefined && typeof nbf !== 'number') return fail('malformed')

	const now = Math.floor(Date.now() / 1000)
	if (exp !== undefined && now >= exp + leewaySec) return fail('expired')
	if (nbf !== undefined && now + leewaySec < nbf) return fail('not_yet_valid')
	if (issuer !== undefined && payload.iss !== issuer) {
		return fail('invalid_issuer')
	}
	if (audience !== undefined) {
		const { aud } = payload
		const matches = Array.isArray(aud)
			? aud.includes(audience)
			: aud === audience
		if (!matches) return fail('invalid_audience')
	}

	return { ok: true, data: payload as unknown as Payload, error: null }
}

/**
 * Decodes header and payload WITHOUT verifying the signature. Never trust the
 * result for auth. `null` unless the token has three base64url parts, a JSON
 * object payload, and a JSON object header with a string `alg`.
 */
export function jwtDecode<Payload extends object = JWTPayload>(
	token: string
): { header: JwtHeader; payload: Payload } | null {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	const header = decodePart(parts[0] as string)
	const payload = decodePart(parts[1] as string)
	if (!header || typeof header.alg !== 'string' || !payload) return null
	if (!BASE64URL.test(parts[2] as string)) return null
	return {
		header: header as JwtHeader,
		payload: payload as unknown as Payload
	}
}

/**
 * Decodes only the payload, WITHOUT verifying the signature, for clients that
 * read claims such as `exp` from a token they did not sign. The header is not
 * read, so a header without `alg` still decodes. `null` unless the token has
 * three parts and its payload is a JSON object.
 */
export function jwtDecodePayload<Payload extends object = JWTPayload>(
	token: string
): Payload | null {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	return decodePart(parts[1] as string) as Payload | null
}

function fail(code: JwtVerifyErrorCode): Result<never, JwtVerifyError> {
	return { ok: false, data: null, error: new JwtVerifyError(code) }
}

function toSeconds(value: number): number {
	// NaN/Infinity would serialize to `null` and silently drop the claim.
	if (!Number.isFinite(value)) {
		throw new TypeError(`Expected a finite number of seconds, got ${value}`)
	}
	return Math.floor(value)
}

// ponytail: cleared wholesale at KEY_CACHE_LIMIT entries; swap for an LRU if
// an app rotates through more than ~100 secrets.
const keyCache = new Map<string, Promise<CryptoKey>>()

function getKey(secret: string, algorithm: JwtAlgorithm): Promise<CryptoKey> {
	const cacheKey = `${algorithm}:${secret}`
	const cached = keyCache.get(cacheKey)
	if (cached) return cached

	if (keyCache.size >= KEY_CACHE_LIMIT) keyCache.clear()
	const key = getSubtleCrypto().importKey(
		'raw',
		utf8Encode(secret),
		{ name: 'HMAC', hash: HASHES[algorithm] },
		false,
		['sign', 'verify']
	)
	keyCache.set(cacheKey, key)
	// A rejected import must not stay cached, or every later call fails the same way.
	key.catch(() => {
		if (keyCache.get(cacheKey) === key) keyCache.delete(cacheKey)
	})

	return key
}

function encodeJson(value: JWTPayload): string {
	return encodeBase64Url(utf8Encode(JSON.stringify(value)))
}

/** A base64url JSON object, or `null` for anything else. */
function decodePart(value: string): Record<string, unknown> | null {
	if (!BASE64URL.test(value)) return null
	try {
		const decoded: unknown = JSON.parse(utf8Decode(decodeBase64Url(value)))
		return isRecord(decoded) ? decoded : null
	} catch {
		return null
	}
}

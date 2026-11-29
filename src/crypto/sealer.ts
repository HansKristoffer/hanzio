import {
	type BytesLike,
	decodeBase64Url,
	encodeBase64Url,
	toBytes,
	utf8Decode,
	utf8Encode
} from './encoding'
import { getSubtleCrypto, randomBytes } from './hash'

export type SealerOptions = {
	/** High-entropy secret (e.g. `APP_SECRET`). The AES key is derived from it with HKDF-SHA-256. */
	secret: string | BytesLike
	/** HKDF salt. Default: empty */
	salt?: string | undefined
	/** HKDF info; use a distinct value per purpose. Default: `'hanzio.sealer.aes-256-gcm.v1'` */
	info?: string | undefined
	/**
	 * Older contexts that `open` also tries, so values sealed before a rename or
	 * a secret rotation stay readable. `seal` always uses the primary options.
	 * A fallback without a `secret` property uses the primary secret; one whose
	 * `secret` is `undefined` or empty is skipped, so it can read an optional
	 * env key: `{ secret: process.env.APP_SECRET_PREVIOUS, info }`.
	 * Fallback entries do not inherit `salt` or `info` from the primary options:
	 * they reset to the defaults (`''` and `'hanzio.sealer.aes-256-gcm.v1'`)
	 * unless explicitly set on the fallback entry.
	 */
	fallbacks?:
		| readonly {
				secret?: string | BytesLike | undefined
				salt?: string | undefined
				info?: string | undefined
		  }[]
		| undefined
	/**
	 * `open` and `openJson` return a value that was never sealed unchanged
	 * (`{}`, a legacy plaintext) instead of throwing. Malformed envelopes and
	 * other envelope versions still throw.
	 */
	passthroughUnsealed?: boolean | undefined
}

export type Sealer = {
	seal(plaintext: string): Promise<string>
	open(sealed: string): Promise<string>
	sealJson(value: unknown): Promise<string>
	openJson<T = unknown>(sealed: unknown): Promise<T>
	/**
	 * `true` when only a fallback opens `sealed` (or it is an unsealed value
	 * `passthroughUnsealed` lets through), so it should be sealed again. Throws
	 * like `open` for anything `open` cannot read.
	 */
	needsReseal(sealed: unknown): Promise<boolean>
}

export type SealerErrorCode =
	| 'malformed'
	| 'unsupported_version'
	| 'decrypt_failed'

const ERROR_MESSAGES: Record<SealerErrorCode, string> = {
	malformed: 'Malformed sealed value',
	unsupported_version: 'Unsupported sealed value version',
	decrypt_failed: 'Could not open sealed value: wrong key or tampered data'
}

export class SealerError extends Error {
	readonly code: SealerErrorCode

	constructor(code: SealerErrorCode) {
		super(ERROR_MESSAGES[code])
		this.name = 'SealerError'
		this.code = code
	}
}

const PREFIX = 'enc:v1:'
const IV_BYTES = 12
const TAG_BYTES = 16
const DEFAULT_INFO = 'hanzio.sealer.aes-256-gcm.v1'

// The helpers below are shared with the `node:crypto` sealer in `./node`.

/** Every key context `open` tries, primary first. */
export function sealerKeyInputs(options: SealerOptions) {
	// Copy secrets up front so caller buffer mutation cannot affect lazy HKDF derivation.
	const secret = new Uint8Array(toBytes(options.secret))
	if (secret.length === 0) {
		throw new TypeError('Sealer secret must not be empty')
	}
	const contexts = [options, ...(options.fallbacks ?? [])].flatMap(
		(context, index) => {
			if (index === 0) {
				const { salt = '', info = DEFAULT_INFO } = context
				return [{ secret, salt, info }]
			}
			const bytes =
				'secret' in context
					? context.secret === undefined
						? undefined
						: new Uint8Array(toBytes(context.secret))
					: secret
			if (!bytes?.length) return []
			const { salt = '', info = DEFAULT_INFO } = context
			return [{ secret: bytes, salt, info }]
		}
	)
	return { secret, contexts }
}

export function formatEnvelope(
	iv: Uint8Array,
	tag: Uint8Array,
	ciphertext: Uint8Array
): string {
	return `${PREFIX}${encodeBase64Url(iv)}.${encodeBase64Url(tag)}.${encodeBase64Url(ciphertext)}`
}

export type Envelope = {
	iv: Uint8Array<ArrayBuffer>
	tag: Uint8Array<ArrayBuffer>
	ciphertext: Uint8Array<ArrayBuffer>
}

/** `null` means `sealed` was never sealed and `passthroughUnsealed` allows it. */
export function parseEnvelope(
	sealed: unknown,
	passthroughUnsealed = false
): Envelope | null {
	if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) {
		const isEnvelope = typeof sealed === 'string' && /^enc:v\d+:/.test(sealed)
		if (isEnvelope) throw new SealerError('unsupported_version')
		if (passthroughUnsealed) return null
		throw new SealerError('malformed')
	}

	const parts = sealed.slice(PREFIX.length).split('.')
	if (parts.length !== 3) throw new SealerError('malformed')
	const [ivPart, tagPart, ciphertextPart] = parts as [string, string, string]

	let envelope: Envelope
	try {
		envelope = {
			iv: decodeBase64Url(ivPart),
			tag: decodeBase64Url(tagPart),
			ciphertext: decodeBase64Url(ciphertextPart)
		}
	} catch (_error) {
		throw new SealerError('malformed')
	}
	if (envelope.iv.length !== IV_BYTES || envelope.tag.length !== TAG_BYTES) {
		throw new SealerError('malformed')
	}
	return envelope
}

export function jsonToSeal(value: unknown): string {
	const json = JSON.stringify(value)
	if (json === undefined) {
		throw new TypeError('sealJson value is not JSON-serializable')
	}
	return json
}

/**
 * AES-256-GCM sealing with a random 96-bit IV per value. Envelope:
 * `enc:v1:<b64url(iv)>.<b64url(tag)>.<b64url(ciphertext)>`. Async, on Web
 * Crypto; `hanzio/crypto/node` has a synchronous twin with the same envelope.
 */
export function createSealer(options: SealerOptions): Sealer {
	const { contexts } = sealerKeyInputs(options)

	const keys: (Promise<CryptoKey> | undefined)[] = []
	const getKey = (index: number) => {
		let key = keys[index]
		if (!key) {
			const context = contexts[index] as (typeof contexts)[number]
			key = deriveKey(context.secret, context.salt, context.info)
			keys[index] = key
			// A failed derivation is dropped so the next call tries again.
			key.catch(() => {
				if (keys[index] === key) keys[index] = undefined
			})
		}
		return key
	}

	const seal = async (plaintext: string): Promise<string> => {
		const iv = randomBytes(IV_BYTES)
		const encrypted = new Uint8Array(
			await getSubtleCrypto().encrypt(
				{ name: 'AES-GCM', iv },
				await getKey(0),
				utf8Encode(plaintext)
			)
		)
		const tagStart = encrypted.length - TAG_BYTES
		return formatEnvelope(
			iv,
			encrypted.subarray(tagStart),
			encrypted.subarray(0, tagStart)
		)
	}

	/** The plaintext, and the index of the context that opened it. */
	const openEnvelope = async ({
		iv,
		tag,
		ciphertext
	}: Envelope): Promise<{ plaintext: string; contextIndex: number }> => {
		const encrypted = new Uint8Array(ciphertext.length + TAG_BYTES)
		encrypted.set(ciphertext)
		encrypted.set(tag, ciphertext.length)

		for (let index = 0; index < contexts.length; index++) {
			const key = await getKey(index)
			try {
				const plaintext = await getSubtleCrypto().decrypt(
					{ name: 'AES-GCM', iv },
					key,
					encrypted
				)
				return { plaintext: utf8Decode(plaintext), contextIndex: index }
			} catch (_error) {
				// Wrong context for this value: try the next one.
			}
		}
		throw new SealerError('decrypt_failed')
	}

	const open = async (sealed: string): Promise<string> => {
		const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
		return envelope ? (await openEnvelope(envelope)).plaintext : sealed
	}

	return {
		seal,
		open,
		sealJson: async (value) => seal(jsonToSeal(value)),
		async openJson<T = unknown>(sealed: unknown) {
			const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
			return (
				envelope ? JSON.parse((await openEnvelope(envelope)).plaintext) : sealed
			) as T
		},
		async needsReseal(sealed: unknown) {
			const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
			return envelope ? (await openEnvelope(envelope)).contextIndex > 0 : true
		}
	}
}

async function deriveKey(
	secret: Uint8Array<ArrayBuffer>,
	salt: string,
	info: string
): Promise<CryptoKey> {
	const subtle = getSubtleCrypto()
	const baseKey = await subtle.importKey('raw', secret, 'HKDF', false, [
		'deriveKey'
	])
	return subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: utf8Encode(salt),
			info: utf8Encode(info)
		},
		baseKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	)
}

// Synchronous twins of the async `hanzio/crypto` helpers, on `node:crypto`, for
// code that cannot await: formatters, getters, Prisma result extensions, stored
// hashes. Same inputs and output, so sync and async results compare equal, and
// either sealer opens what the other sealed.

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	hkdfSync,
	randomBytes
} from 'node:crypto'
import { type BytesLike, toBytes } from './encoding'
import { type HmacSignOptions, hmacKeyBytes } from './hash'
import {
	type Envelope,
	formatEnvelope,
	jsonToSeal,
	parseEnvelope,
	type SealerOptions,
	SealerError,
	sealerKeyInputs
} from './sealer'

export type {
	HmacAlgorithm,
	HmacSignOptions,
	SignatureEncoding
} from './hash'
export { SealerError, type SealerErrorCode, type SealerOptions } from './sealer'

/** `sha256Hex`, synchronously. */
export function sha256HexSync(data: string | BytesLike): string {
	return createHash('sha256').update(toBytes(data)).digest('hex')
}

/** `hmacSign`, synchronously: same options, same checks, same output. */
export function hmacSignSync(
	secret: string | BytesLike,
	data: string | BytesLike,
	options: HmacSignOptions = {}
): string {
	const { algorithm = 'SHA-256', encoding = 'hex' } = options
	const key = hmacKeyBytes(secret, algorithm, encoding)
	// 'SHA-256' → 'sha256', 'SHA-1' → 'sha1'
	return createHmac(algorithm.replace('-', '').toLowerCase(), key)
		.update(toBytes(data))
		.digest(encoding)
}

export type SealerSync = {
	seal(plaintext: string): string
	open(sealed: string): string
	sealJson(value: unknown): string
	openJson<T = unknown>(sealed: unknown): T
	/** See `Sealer.needsReseal`. */
	needsReseal(sealed: unknown): boolean
}

const ALGORITHM = 'aes-256-gcm'

/**
 * AES-256-GCM sealing with a random 96-bit IV per value, synchronously.
 *
 * @example
 * const secrets = createSealerSync({ secret: process.env.APP_SECRET!, info: 'app.credentials.v1' })
 * const stored = secrets.sealJson({ accessToken })
 * const { accessToken } = secrets.openJson<{ accessToken: string }>(stored)
 */
export function createSealerSync(options: SealerOptions): SealerSync {
	const { contexts } = sealerKeyInputs(options)

	const keys: Buffer[] = []
	const getKey = (index: number) => {
		let key = keys[index]
		if (!key) {
			const { secret, salt, info } = contexts[
				index
			] as (typeof contexts)[number]
			key = Buffer.from(hkdfSync('sha256', secret, salt, info, 32))
			keys[index] = key
		}
		return key
	}

	const seal = (plaintext: string) => {
		const iv = randomBytes(12)
		const cipher = createCipheriv(ALGORITHM, getKey(0), iv)
		const ciphertext = Buffer.concat([
			cipher.update(plaintext, 'utf8'),
			cipher.final()
		])
		return formatEnvelope(iv, cipher.getAuthTag(), ciphertext)
	}

	/** The plaintext, and the index of the context that opened it. */
	const openEnvelope = ({
		iv,
		tag,
		ciphertext
	}: Envelope): { plaintext: string; contextIndex: number } => {
		for (let index = 0; index < contexts.length; index++) {
			const key = getKey(index)
			try {
				const decipher = createDecipheriv(ALGORITHM, key, iv)
				decipher.setAuthTag(tag)
				const plaintext = Buffer.concat([
					decipher.update(ciphertext),
					decipher.final()
				])
				return { plaintext: plaintext.toString('utf8'), contextIndex: index }
			} catch (_error) {
				// Wrong context for this value: try the next one.
			}
		}
		throw new SealerError('decrypt_failed')
	}

	return {
		seal,
		open(sealed) {
			const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
			return envelope ? openEnvelope(envelope).plaintext : sealed
		},
		sealJson: (value) => seal(jsonToSeal(value)),
		openJson<T = unknown>(sealed: unknown) {
			const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
			return (
				envelope ? JSON.parse(openEnvelope(envelope).plaintext) : sealed
			) as T
		},
		needsReseal(sealed) {
			const envelope = parseEnvelope(sealed, options.passthroughUnsealed)
			return envelope ? openEnvelope(envelope).contextIndex > 0 : true
		}
	}
}

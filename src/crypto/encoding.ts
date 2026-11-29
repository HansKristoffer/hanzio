const BYTE_CHUNK_SIZE = 0x8000
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/
const HEX_CHARS = '0123456789abcdef'
const textEncoder = /* @__PURE__ */ new TextEncoder()
const textDecoder = /* @__PURE__ */ new TextDecoder()

export type BytesLike = Uint8Array | ArrayBuffer

export function utf8Encode(value: string): Uint8Array<ArrayBuffer> {
	return textEncoder.encode(value)
}

/** Invalid UTF-8 sequences become U+FFFD (same as `TextDecoder` / `Buffer#toString`). */
export function utf8Decode(bytes: BytesLike): string {
	const view =
		bytes instanceof Uint8Array
			? bytes.buffer instanceof ArrayBuffer
				? (bytes as Uint8Array<ArrayBuffer>)
				: new Uint8Array(bytes)
			: bytes
	return textDecoder.decode(view)
}

/** Standard base64 with `=` padding. */
export function encodeBase64(bytes: BytesLike): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
	let binary = ''
	for (let offset = 0; offset < view.length; offset += BYTE_CHUNK_SIZE) {
		binary += String.fromCharCode(
			...view.subarray(offset, offset + BYTE_CHUNK_SIZE)
		)
	}
	return btoa(binary)
}

function decodeBase64Unchecked(
	value: string,
	errorMessage: string
): Uint8Array<ArrayBuffer> {
	if (value.endsWith('=') && value.length % 4 !== 0) {
		throw new TypeError(errorMessage)
	}
	const remainder = value.length % 4
	if (remainder === 1) throw new TypeError(errorMessage)

	const padded =
		remainder === 0 ? value : value.padEnd(value.length + (4 - remainder), '=')
	const binary = atob(padded)
	const bytes = new Uint8Array(binary.length)
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index)
	}
	return bytes
}

/** Decodes standard base64 (padding optional). Throws `TypeError` on invalid input. */
export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
	if (typeof value !== 'string' || !BASE64.test(value)) {
		throw new TypeError('Invalid base64 string')
	}
	return decodeBase64Unchecked(value, 'Invalid base64 string')
}

/** URL-safe base64 without padding (RFC 4648 §5). */
export function encodeBase64Url(bytes: BytesLike): string {
	return encodeBase64(bytes).replace(/[+/=]/g, (char) =>
		char === '+' ? '-' : char === '/' ? '_' : ''
	)
}

/** Decodes URL-safe base64 (padding optional). Throws `TypeError` on invalid input. */
export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
	if (typeof value !== 'string' || !BASE64URL.test(value)) {
		throw new TypeError('Invalid base64url string')
	}
	const normalized = value.replace(/[-_]/g, (char) =>
		char === '-' ? '+' : '/'
	)
	return decodeBase64Unchecked(normalized, 'Invalid base64url string')
}

/** Lowercase hex. */
export function bytesToHex(bytes: BytesLike): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
	let hex = ''
	for (let index = 0; index < view.length; index += 1) {
		const byte = view[index]!
		hex += HEX_CHARS[byte >>> 4]! + HEX_CHARS[byte & 0x0f]!
	}
	return hex
}

function hexNibble(code: number): number {
	if (code >= 48 && code <= 57) return code - 48
	if (code >= 97 && code <= 102) return code - 87
	if (code >= 65 && code <= 70) return code - 55
	return -1
}

/** Decodes hex (either case). Throws `TypeError` on odd length or non-hex characters. */
export function hexToBytes(value: string): Uint8Array<ArrayBuffer> {
	if (typeof value !== 'string' || value.length % 2 !== 0) {
		throw new TypeError('Invalid hex string')
	}
	const bytes = new Uint8Array(value.length / 2)
	for (let index = 0; index < bytes.length; index += 1) {
		const high = hexNibble(value.charCodeAt(index * 2))
		const low = hexNibble(value.charCodeAt(index * 2 + 1))
		if (high < 0 || low < 0) throw new TypeError('Invalid hex string')
		bytes[index] = (high << 4) | low
	}
	return bytes
}

/** UTF-8 for strings; an `ArrayBuffer`-backed view for bytes (copies only when backed by a `SharedArrayBuffer`). */
export function toBytes(data: string | BytesLike): Uint8Array<ArrayBuffer> {
	if (typeof data === 'string') return utf8Encode(data)
	if (data instanceof Uint8Array) {
		return data.buffer instanceof ArrayBuffer
			? (data as Uint8Array<ArrayBuffer>)
			: new Uint8Array(data)
	}
	if (data instanceof ArrayBuffer) return new Uint8Array(data)
	throw new TypeError(
		`Expected a string, Uint8Array, or ArrayBuffer, got ${data === null ? 'null' : typeof data}`
	)
}

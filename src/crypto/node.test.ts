import { describe, expect, test } from 'bun:test'
import {
	createSealer,
	type HmacAlgorithm,
	hmacSign,
	SealerError,
	type SignatureEncoding,
	sha256Hex
} from '.'
import { createSealerSync, hmacSignSync, sha256HexSync } from './node'

const secret = 'app-secret-with-enough-entropy-0123456789'

describe('createSealerSync', () => {
	test('round-trips strings and JSON with a fresh IV each time', () => {
		const sealer = createSealerSync({ secret })
		const a = sealer.seal('hello æøå')

		expect(a).toMatch(/^enc:v1:[\w-]{16}\.[\w-]{22}\.[\w-]+$/)
		expect(a).not.toBe(sealer.seal('hello æøå'))
		expect(sealer.open(a)).toBe('hello æøå')

		const value = { token: 'abc', nested: [1, null, true] }
		expect(sealer.openJson<typeof value>(sealer.sealJson(value))).toEqual(value)
		expect(() => sealer.sealJson(undefined)).toThrow(TypeError)
	})

	test('opens what the async sealer sealed, and the other way round', async () => {
		const options = { secret, salt: 's', info: 'i' }
		const sync = createSealerSync(options)
		const async = createSealer(options)

		expect(sync.openJson<object>(await async.sealJson({ a: 1 }))).toEqual({
			a: 1
		})
		expect(await async.openJson<object>(sync.sealJson({ b: 2 }))).toEqual({
			b: 2
		})
	})

	test('opens values sealed under a fallback context, seals under the primary', async () => {
		const old = { salt: 'old.salt', info: 'old.info' }
		const renamed = { salt: 'new.salt', info: 'new.info' }
		const sealedBefore = createSealerSync({ secret, ...old }).sealJson('x')

		const sealer = createSealerSync({ secret, ...renamed, fallbacks: [old] })
		expect(sealer.openJson<string>(sealedBefore)).toBe('x')

		const sealedNow = sealer.sealJson('y')
		expect(
			createSealerSync({ secret, ...renamed }).openJson<string>(sealedNow)
		).toBe('y')
		expect(() => createSealerSync({ secret, ...old }).open(sealedNow)).toThrow(
			SealerError
		)

		const asyncSealer = createSealer({ secret, ...renamed, fallbacks: [old] })
		expect(await asyncSealer.openJson<string>(sealedBefore)).toBe('x')
	})

	test('passthroughUnsealed returns values that were never sealed', async () => {
		const sealer = createSealerSync({ secret, passthroughUnsealed: true })
		expect(sealer.openJson<object>({})).toEqual({})
		expect(sealer.openJson<string>('plain')).toBe('plain')
		expect(sealer.open('plain')).toBe('plain')
		expect(() => sealer.open('enc:v2:a.b.c')).toThrow(SealerError)
		expect(() => sealer.open('enc:v1:a.b')).toThrow(SealerError)

		const asyncSealer = createSealer({ secret, passthroughUnsealed: true })
		expect(await asyncSealer.openJson<object>({ a: 1 })).toEqual({ a: 1 })
	})

	test('throws the same error codes as the async sealer', () => {
		const sealed = createSealerSync({ secret }).seal('x')

		const wrongKey = () =>
			createSealerSync({ secret: `${secret}!` }).open(sealed)
		expect(wrongKey).toThrow(SealerError)
		try {
			wrongKey()
		} catch (error) {
			expect((error as SealerError).code).toBe('decrypt_failed')
			expect((error as Error).message).not.toContain(secret)
		}

		const sealer = createSealerSync({ secret })
		for (const [bad, code] of [
			['plain', 'malformed'],
			['enc:v1:a.b', 'malformed'],
			['enc:v2:a.b.c', 'unsupported_version']
		] as const) {
			expect(() => sealer.open(bad)).toThrow(expect.objectContaining({ code }))
		}
		expect(() => createSealerSync({ secret: '' })).toThrow(TypeError)
	})
})

describe.each([
	['createSealer', createSealer],
	['createSealerSync', createSealerSync]
] as const)('%s secret rotation', (_name, create) => {
	const previous = 'previous-secret-with-enough-entropy-0123'
	const info = 'app.credentials.v1'

	test('a fallback with its own secret opens values sealed under it', async () => {
		const sealedBefore = await create({ secret: previous, info }).seal('x')
		const sealer = create({
			secret,
			info,
			fallbacks: [{ secret: previous, info }]
		})

		expect(await sealer.open(sealedBefore)).toBe('x')
		expect(await sealer.needsReseal(sealedBefore)).toBe(true)
		expect(await sealer.needsReseal(await sealer.seal('y'))).toBe(false)
	})

	test('a fallback whose secret is undefined or empty is skipped', async () => {
		const sealedBefore = await create({ secret: previous, info }).seal('x')
		for (const missing of [undefined, '']) {
			const sealer = create({
				secret,
				info,
				fallbacks: [{ secret: missing, info }]
			})
			expect(await sealer.needsReseal(await sealer.seal('y'))).toBe(false)
			await expect(
				Promise.resolve().then(() => sealer.open(sealedBefore))
			).rejects.toThrow(SealerError)
		}
	})

	test('a fallback without a secret uses the primary one', async () => {
		const sealedBefore = await create({ secret, info: 'old' }).seal('x')
		const sealer = create({ secret, info, fallbacks: [{ info: 'old' }] })
		expect(await sealer.open(sealedBefore)).toBe('x')
		expect(await sealer.needsReseal(sealedBefore)).toBe(true)
	})

	test('needsReseal is true for a passthrough value and throws like open otherwise', async () => {
		expect(
			await create({ secret, passthroughUnsealed: true }).needsReseal('plain')
		).toBe(true)
		const sealer = create({ secret })
		await expect(
			Promise.resolve().then(() => sealer.needsReseal('plain'))
		).rejects.toThrow(expect.objectContaining({ code: 'malformed' }))
		const foreign = await create({ secret: previous }).seal('x')
		await expect(
			Promise.resolve().then(() => sealer.needsReseal(foreign))
		).rejects.toThrow(expect.objectContaining({ code: 'decrypt_failed' }))
	})

	test('copies caller secret buffers so later mutation cannot affect derivation', async () => {
		const primaryBuf = new TextEncoder().encode(secret)
		const fallbackBuf = new TextEncoder().encode(previous)
		const sealedBefore = await create({ secret: previous, info }).seal('x')
		const sealer = create({
			secret: primaryBuf,
			info,
			fallbacks: [{ secret: fallbackBuf, info }]
		})
		primaryBuf.fill(0)
		fallbackBuf.fill(0)

		expect(await sealer.open(sealedBefore)).toBe('x')
		const sealedNow = await sealer.seal('y')
		expect(await create({ secret, info }).open(sealedNow)).toBe('y')
	})
})

describe('sha256HexSync and hmacSignSync', () => {
	test('return what the async versions return', async () => {
		const inputs = ['', 'abc', 'hello æøå', new Uint8Array([0, 1, 255])]
		for (const data of inputs) {
			expect(sha256HexSync(data)).toBe(await sha256Hex(data))
		}

		const algorithms: HmacAlgorithm[] = [
			'SHA-1',
			'SHA-256',
			'SHA-384',
			'SHA-512'
		]
		const encodings: SignatureEncoding[] = ['hex', 'base64', 'base64url']
		for (const algorithm of algorithms) {
			for (const encoding of encodings) {
				const options = { algorithm, encoding }
				expect(hmacSignSync('key', 'body æøå', options)).toBe(
					await hmacSign('key', 'body æøå', options)
				)
			}
		}
		const keyBytes = new Uint8Array([1, 2, 3]).buffer
		expect(hmacSignSync(keyBytes, 'x')).toBe(await hmacSign(keyBytes, 'x'))
	})

	test('SHA-1 matches RFC 2202 test case 1', () => {
		const key = new Uint8Array(20).fill(0x0b)
		expect(hmacSignSync(key, 'Hi There', { algorithm: 'SHA-1' })).toBe(
			'b617318655057264e28bc0b6fb378c8ef146be00'
		)
	})

	test('reject the same bad arguments as the async versions', () => {
		expect(() => hmacSignSync('', 'x')).toThrow('HMAC secret must not be empty')
		expect(() =>
			hmacSignSync('k', 'x', { algorithm: 'MD5' as HmacAlgorithm })
		).toThrow('Unsupported HMAC algorithm: MD5')
		expect(() =>
			hmacSignSync('k', 'x', { encoding: 'utf8' as SignatureEncoding })
		).toThrow('Unsupported signature encoding: utf8')
		expect(() => sha256HexSync(1 as unknown as string)).toThrow(TypeError)
	})
})

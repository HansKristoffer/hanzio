import { describe, expect, test } from 'bun:test'
import { createSealer, SealerError } from '.'
import { createSealerSync } from './node'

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

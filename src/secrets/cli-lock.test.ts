import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireCliLock } from './cli-lock'

const lockFile = () =>
	join(mkdtempSync(join(tmpdir(), 'hanzio-lock-')), 'nested', 'cli.lock')
const signal = () => new AbortController().signal

test('concurrent acquisitions take turns', async () => {
	const file = lockFile()
	const order: string[] = []
	const hold = async (name: string) => {
		const release = await acquireCliLock(signal(), file)

		order.push(`${name} in`)
		await new Promise((resolve) => setTimeout(resolve, 30))
		order.push(`${name} out`)
		await release()
	}

	await Promise.all([hold('a'), hold('b')])

	expect(order).toEqual(
		order[0] === 'a in'
			? ['a in', 'a out', 'b in', 'b out']
			: ['b in', 'b out', 'a in', 'a out']
	)
	expect(existsSync(file)).toBe(false)
})

test('takes over a lock left by a dead process without losing new ownership on stale release', async () => {
	const file = lockFile()
	const first = await acquireCliLock(signal(), file)

	// Pretend the holder crashed: its file names a pid that does not exist.
	writeFileSync(file, '2147483646')

	const release = await acquireCliLock(signal(), file)
	const newOwnerToken = readFileSync(file, 'utf8')

	expect(newOwnerToken).toStartWith(`${process.pid}:`)

	// Releasing the superseded lock must not delete the new holder's lock file.
	await first()
	expect(existsSync(file)).toBe(true)
	expect(readFileSync(file, 'utf8')).toBe(newOwnerToken)

	await release()
	expect(existsSync(file)).toBe(false)
})

test('cleans up the lock file when writing the ownership token fails', async () => {
	const file = lockFile()
	const originalOpen = fsPromises.open
	const openSpy = spyOn(fsPromises, 'open').mockImplementation(
		async (...args) => {
			const handle = await originalOpen(...args)

			return Object.assign(handle, {
				writeFile: async () => {
					throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
				}
			})
		}
	)

	try {
		const release = await acquireCliLock(signal(), file)

		await release()
		expect(existsSync(file)).toBe(false)
	} finally {
		openSpy.mockRestore()
	}
})

test('does not unlink a lock acquired by another holder after ENOENT during inspection', async () => {
	const file = lockFile()
	const first = await acquireCliLock(signal(), file)
	const unlinkSpy = spyOn(fsPromises, 'unlink')

	try {
		const waiting = acquireCliLock(signal(), file)

		// Release immediately so the waiter races between EEXIST and inspectLock.
		await first()

		const second = await waiting
		const ownerToken = readFileSync(file, 'utf8')

		expect(ownerToken).toStartWith(`${process.pid}:`)
		// Only first() should have unlinked the lock file before second() releases.
		expect(unlinkSpy).toHaveBeenCalledTimes(1)

		await second()
		expect(existsSync(file)).toBe(false)
	} finally {
		unlinkSpy.mockRestore()
	}
})

test('falls back to unlocked when os.homedir throws', async () => {
	const homeSpy = spyOn(os, 'homedir').mockImplementation(() => {
		throw new Error('no home directory')
	})

	try {
		const release = await acquireCliLock(signal())

		await release()
	} finally {
		homeSpy.mockRestore()
	}
})

test('waiting for the lock ends with the caller signal', async () => {
	const file = lockFile()
	const release = await acquireCliLock(signal(), file)
	const reason = new Error('deadline')

	await expect(acquireCliLock(AbortSignal.timeout(30), file)).rejects.toThrow()
	await expect(acquireCliLock(AbortSignal.abort(reason), file)).rejects.toBe(
		reason
	)
	await release()
})

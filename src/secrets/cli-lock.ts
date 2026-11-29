import { promiseTimeout } from '../promise'

const STALE_LOCK_MS = 30_000
const INITIAL_WAIT_MS = 25
const MAX_WAIT_MS = 250

type CliLockModules = readonly [
	typeof import('node:fs/promises'),
	typeof import('node:os'),
	typeof import('node:path'),
	typeof import('node:crypto')
]

type LockState = 'alive' | 'stale' | 'gone'

let modulesPromise: Promise<CliLockModules> | undefined

function loadCliLockModules(): Promise<CliLockModules> {
	if (!modulesPromise) {
		modulesPromise = Promise.all([
			import('node:fs/promises'),
			import('node:os'),
			import('node:path'),
			import('node:crypto')
		]).catch((error) => {
			modulesPromise = undefined
			throw error
		})
	}

	return modulesPromise
}

/**
 * Hold a machine-wide lock so concurrent processes run the Infisical CLI one
 * at a time; parallel `infisical user get token` runs can hang. Resolves with
 * a release function. A lock older than 30 s, or naming a dead process, is
 * taken over. Waiting ends with the signal's reason.
 */
export async function acquireCliLock(
	signal: AbortSignal,
	file?: string
): Promise<() => Promise<void>> {
	signal.throwIfAborted()

	const [fs, os, path, crypto] = await loadCliLockModules()

	signal.throwIfAborted()

	// The lock only prevents a hang; a missing or read-only home folder
	// (such as a container without HOME) runs the CLI unlocked rather than failing.
	const unlocked = async () => {}
	let lock: string

	try {
		lock = file ?? path.join(os.homedir(), '.infisical', 'hanzio-cli.lock')
		await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 })
	} catch {
		return unlocked
	}

	let waitMs = INITIAL_WAIT_MS

	for (;;) {
		signal.throwIfAborted()

		try {
			const handle = await fs.open(lock, 'wx', 0o600)
			const token = `${process.pid}:${crypto.randomUUID()}`
			let wrote = false

			try {
				await handle.writeFile(token)
				wrote = true
			} finally {
				await handle.close().catch(() => {})

				if (!wrote) {
					await fs.unlink(lock).catch(() => {})
				}
			}

			// A waiter may have taken this lock over as stale already; only remove
			// the file when our ownership token is still in place.
			return async () => {
				try {
					if ((await fs.readFile(lock, 'utf8')) === token) {
						await fs.unlink(lock)
					}
				} catch {
					// Already released or taken over; never fail the load.
				}
			}
		} catch (error) {
			if ((error as { code?: string }).code !== 'EEXIST') {
				return unlocked
			}
		}

		const state = await inspectLock(fs, lock)

		if (state === 'gone') {
			continue
		}

		// ponytail: two waiters can both judge a lock stale and both unlink it;
		// harmless here, since the worst case is two CLI runs at once.
		if (state === 'stale') {
			await fs.unlink(lock).catch(() => {})
			continue
		}

		await promiseTimeout(waitMs * (0.5 + Math.random() * 0.5), { signal })
		waitMs = Math.min(MAX_WAIT_MS, waitMs * 2)
	}
}

async function inspectLock(
	fs: typeof import('node:fs/promises'),
	lock: string
): Promise<LockState> {
	try {
		const [info, text] = await Promise.all([
			fs.stat(lock),
			fs.readFile(lock, 'utf8')
		])

		if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
			return 'stale'
		}

		const pid = Number(text.split(':', 1)[0])

		// An empty file is a lock being written right now.
		if (!Number.isInteger(pid) || pid <= 0) {
			return 'alive'
		}

		process.kill(pid, 0)

		return 'alive'
	} catch (error) {
		const code = (error as { code?: string }).code

		if (code === 'ENOENT') {
			return 'gone'
		}

		// ESRCH: no such process.
		return code === 'ESRCH' ? 'stale' : 'alive'
	}
}

import type { SecretSetLoader } from './core'

/**
 * Reads secrets from a Cloudflare Worker `env` bindings object (or any similar
 * `Record`), for Workers where `process.env` is not populated. Pass the same
 * object you get as `env` in your fetch handler, or values you’d read from
 * `import { env } from "cloudflare:workers"` in your Worker bundle. This
 * package does not import that module.
 */
export function cloudflareWorkerEnvLoader<SecretKey extends string>(
	workerEnv: object
): SecretSetLoader<SecretKey> {
	const env = workerEnv as Record<string, unknown>
	const loader: SecretSetLoader<SecretKey> = async (ctx) => {
		// A null prototype lets secret names safely overlap with object properties.
		const out: Partial<Record<SecretKey, string>> = Object.create(null)

		for (const key of ctx.keys) {
			const str = workerBindingToString(
				Object.hasOwn(env, key) ? env[key] : undefined
			)

			if (str !== undefined) {
				out[key] = str
			}
		}

		return out
	}

	return Object.assign(loader, { source: 'Cloudflare Worker bindings' })
}

// Text, JSON and plain-text variables become strings; schema validation can
// parse them afterwards. KV, D1, R2, Fetcher and other resource bindings are
// class instances, never secrets, so they read as missing rather than "{}".
function workerBindingToString(value: unknown): string | undefined {
	if (typeof value === 'string') {
		return value === '' ? undefined : value
	}

	if (typeof value === 'number') {
		return Number.isFinite(value) ? String(value) : undefined
	}

	if (typeof value === 'boolean') {
		return String(value)
	}

	if (!isPlainJsonContainer(value)) {
		return undefined
	}

	try {
		return JSON.stringify(value)
	} catch {
		// Circular structures and BigInt values have no JSON form.
		return undefined
	}
}

function isPlainJsonContainer(value: unknown): value is object {
	if (Array.isArray(value)) {
		return true
	}

	if (typeof value !== 'object' || value === null) {
		return false
	}

	const prototype = Object.getPrototypeOf(value)

	return prototype === Object.prototype || prototype === null
}

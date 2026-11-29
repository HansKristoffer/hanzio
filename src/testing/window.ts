/** A complete in-memory `Storage` (`localStorage` / `sessionStorage`). */
export function createTestStorage(): Storage {
	const store = new Map<string, string>()
	return {
		get length() {
			return store.size
		},
		clear: () => store.clear(),
		getItem: (key) => store.get(key) ?? null,
		key: (index) => [...store.keys()][index] ?? null,
		removeItem: (key) => {
			store.delete(key)
		},
		setItem: (key, value) => {
			store.set(key, String(value))
		}
	}
}

type ShimLocation = Pick<
	URL,
	| 'href'
	| 'origin'
	| 'protocol'
	| 'host'
	| 'hostname'
	| 'port'
	| 'pathname'
	| 'search'
	| 'hash'
>

type ShimWindow = {
	location: ShimLocation
	addEventListener: (...args: unknown[]) => void
	removeEventListener: (...args: unknown[]) => void
	localStorage: Storage
}

const noop = () => {}

const BASE_KEYS = new Set<PropertyKey>([
	'location',
	'addEventListener',
	'removeEventListener',
	'localStorage'
])

function locationOf(href: string): ShimLocation {
	const url = new URL(href)
	return {
		href: url.href,
		origin: url.origin,
		protocol: url.protocol,
		host: url.host,
		hostname: url.hostname,
		port: url.port,
		pathname: url.pathname,
		search: url.search,
		hash: url.hash
	}
}

function isObject(value: unknown): value is Record<PropertyKey, unknown> {
	return typeof value === 'object' && value !== null
}

function clearExtraProperties(target: Record<PropertyKey, unknown>) {
	for (const key of Reflect.ownKeys(target)) {
		if (!BASE_KEYS.has(key)) delete target[key]
	}
}

/** Clears every extra property, then puts the kept ones back. */
function resetExtraProperties(
	target: Record<PropertyKey, unknown>,
	keep: Readonly<Record<string, unknown>>
) {
	clearExtraProperties(target)
	for (const [key, value] of Object.entries(keep)) {
		Object.defineProperty(target, key, {
			configurable: true,
			enumerable: true,
			writable: true,
			value
		})
	}
}

/**
 * Installs a minimal `globalThis.window` for unit tests of browser-facing code
 * that only probes `window` (`location`, `localStorage`, event listeners), and
 * returns a `reset` to call in `afterEach` (with `.restore()` to put the
 * original `globalThis.window` back).
 *
 * Tests may assign a partial `window`. The shim keeps its own shape and copies
 * `location`, `localStorage`, the listener functions and any extra own
 * properties from the assigned object, because libraries such as axios and
 * PostHog read those at import time. Assign `undefined` or `null` to simulate
 * server rendering; `window` reads as that value until `reset`. It installs no
 * `document`: Vue and PrismJS treat one as a full DOM.
 *
 * `keep` adds properties that every reset puts back and that stay when a test
 * assigns a partial `window` without them, such as the `performance` vue-i18n
 * reads.
 *
 * @example
 * // test-setup.ts, preloaded through bunfig.toml
 * const resetWindow = installWindowShim('http://localhost/', {
 * 	keep: { performance }
 * })
 * afterEach(resetWindow)
 */
export function installWindowShim(
	href = 'http://localhost/',
	options: { keep?: Readonly<Record<string, unknown>> | undefined } = {}
): (() => void) & { restore: () => void } {
	const keep = options.keep ?? {}
	for (const key of Object.keys(keep)) {
		if (BASE_KEYS.has(key))
			throw new Error(
				`installWindowShim: keep.${key} is part of the shim; assign window.${key} in a test instead`
			)
	}
	const previousDescriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		'window'
	)
	const shim: ShimWindow & Record<PropertyKey, unknown> = {
		location: locationOf(href),
		addEventListener: noop,
		removeEventListener: noop,
		localStorage: createTestStorage()
	}
	resetExtraProperties(shim, keep)

	// Set when a test assigns `undefined` or `null` to simulate server rendering.
	let missing: { value: null | undefined } | undefined

	const assign = (value: unknown) => {
		if (value === undefined || value === null) {
			missing = { value }
			return
		}
		if (!isObject(value)) return
		missing = undefined
		if (value === shim) return
		resetExtraProperties(shim, keep)
		if (value.localStorage) shim.localStorage = value.localStorage as Storage
		shim.location =
			isObject(value.location) && typeof value.location.href === 'string'
				? (value.location as ShimLocation)
				: locationOf(href)
		shim.addEventListener =
			typeof value.addEventListener === 'function'
				? (value.addEventListener as ShimWindow['addEventListener'])
				: noop
		shim.removeEventListener =
			typeof value.removeEventListener === 'function'
				? (value.removeEventListener as ShimWindow['removeEventListener'])
				: noop
		for (const key of Reflect.ownKeys(value)) {
			if (BASE_KEYS.has(key)) continue
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (descriptor) {
				Object.defineProperty(shim, key, { ...descriptor, configurable: true })
			}
		}
	}

	const install = () => {
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			enumerable: true,
			get: () => (missing ? missing.value : shim),
			set: assign
		})
	}

	install()
	const reset = () => {
		missing = undefined
		resetExtraProperties(shim, keep)
		shim.location = locationOf(href)
		shim.addEventListener = noop
		shim.removeEventListener = noop
		shim.localStorage = createTestStorage()
		install()
	}

	const restore = () => {
		clearExtraProperties(shim)
		if (previousDescriptor) {
			Object.defineProperty(globalThis, 'window', previousDescriptor)
		} else {
			delete (globalThis as { window?: unknown }).window
		}
	}

	return Object.assign(reset, { restore })
}

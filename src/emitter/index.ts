export type Listener<P> = (payload: P) => void

/** Payload is optional for events typed `void` or `undefined`. */
export type EmitArgs<P> = undefined extends P ? [payload?: P] : [payload: P]

export type Emitter<Events extends object> = {
	/** Adds a listener; returns an unsubscribe function. */
	on<K extends keyof Events>(
		event: K,
		listener: Listener<Events[K]>
	): () => void
	/** Like `on`, but removed before its first call. */
	once<K extends keyof Events>(
		event: K,
		listener: Listener<Events[K]>
	): () => void
	off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): void
	/**
	 * Calls every listener, even if some throw, then rethrows the error (or an
	 * `AggregateError` if several threw). Listeners added during an emit wait
	 * for the next one; listeners removed during an emit are skipped.
	 */
	emit<K extends keyof Events>(event: K, ...args: EmitArgs<Events[K]>): void
	/** Removes all listeners for `event`, or for every event. */
	clear(event?: keyof Events): void
	listenerCount(event: keyof Events): number
}

/** Typed event emitter. Adding the same listener twice keeps one entry. */
export function createEmitter<Events extends object>(): Emitter<Events> {
	// listener -> registered with `once`
	const listeners = new Map<keyof Events, Map<Listener<unknown>, boolean>>()

	const remove = (
		event: keyof Events,
		map: Map<Listener<unknown>, boolean>,
		listener: Listener<unknown>
	) => {
		map.delete(listener)
		if (map.size === 0 && listeners.get(event) === map) {
			listeners.delete(event)
		}
	}

	const add = (
		event: keyof Events,
		listener: Listener<never>,
		once: boolean
	) => {
		let map = listeners.get(event)
		if (!map) {
			map = new Map()
			listeners.set(event, map)
		}
		const fn = listener as Listener<unknown>
		map.set(fn, once)
		return () => remove(event, map, fn)
	}

	return {
		on: (event, listener) => add(event, listener, false),
		once: (event, listener) => add(event, listener, true),
		off(event, listener) {
			const map = listeners.get(event)
			if (map) remove(event, map, listener as Listener<unknown>)
		},
		emit: ((event: keyof Events, payload?: unknown) => {
			const map = listeners.get(event)
			if (!map || map.size === 0) return

			if (map.size === 1) {
				for (const [listener, once] of map) {
					if (once) remove(event, map, listener)
					listener(payload)
					return
				}
			}

			let errors: unknown[] | undefined
			for (const listener of [...map.keys()]) {
				const once = map.get(listener)
				if (once === undefined) continue
				if (once) remove(event, map, listener)
				try {
					listener(payload)
				} catch (error) {
					errors ??= []
					errors.push(error)
				}
			}
			if (!errors) return
			if (errors.length === 1) throw errors[0]
			throw new AggregateError(
				errors,
				`${errors.length} listeners threw for "${String(event)}"`
			)
		}) as Emitter<Events>['emit'],
		clear(event) {
			if (event === undefined) {
				for (const map of listeners.values()) map.clear()
				listeners.clear()
			} else {
				listeners.get(event)?.clear()
				listeners.delete(event)
			}
		},
		listenerCount: (event) => listeners.get(event)?.size ?? 0
	}
}

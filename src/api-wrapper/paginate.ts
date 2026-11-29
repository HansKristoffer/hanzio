export type PaginateOptions<TCursor = unknown> = {
	/** Stop after this many pages (default: no limit). */
	maxPages?: number
	/** Checked before each page fetch; throws `signal.reason` when aborted. */
	signal?: AbortSignal
	/**
	 * Starting cursor passed to the first `fetchPage` call (e.g. `1` for page
	 * numbers or `0` for offsets). When set, `fetchPage` receives `TCursor`
	 * instead of `TCursor | undefined` and infers the type without annotations.
	 */
	initialCursor?: TCursor
}

/**
 * Yields pages until `getNext` returns `null`/`undefined`. Without
 * `initialCursor`, the first call to `fetchPage` gets `undefined`. Pages are
 * fetched lazily, so breaking out of `for await` stops further requests.
 */
export function paginate<TPage, TCursor>(
	fetchPage: (cursor: TCursor) => Promise<TPage>,
	getNext: (page: TPage) => TCursor | null | undefined,
	options: PaginateOptions<TCursor> & { initialCursor: TCursor }
): AsyncGenerator<TPage, void, undefined>
export function paginate<TPage, TCursor>(
	fetchPage: (cursor: TCursor | undefined) => Promise<TPage>,
	getNext: (page: TPage) => TCursor | null | undefined,
	options?: Omit<PaginateOptions<TCursor>, 'initialCursor'>
): AsyncGenerator<TPage, void, undefined>
export async function* paginate<TPage, TCursor>(
	fetchPage: (cursor: TCursor | undefined) => Promise<TPage>,
	getNext: (page: TPage) => TCursor | null | undefined,
	options: PaginateOptions<TCursor> = {}
): AsyncGenerator<TPage, void, undefined> {
	const { maxPages = Number.POSITIVE_INFINITY, signal, initialCursor } = options
	let cursor: TCursor | undefined = initialCursor
	for (let count = 0; count < maxPages; count++) {
		signal?.throwIfAborted()
		const page = await fetchPage(cursor)
		yield page
		const next = getNext(page)
		if (next == null) return
		cursor = next
	}
}

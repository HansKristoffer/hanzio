---
description: Typed persisted values over localStorage/sessionStorage or async stores like React Native AsyncStorage, with fallbacks that never throw.
---

# hanzio/storage

`createStorageItem` wraps one key in `localStorage` (or any store with `getItem` and `setItem`) as a typed value. It never throws:

- A missing, corrupt (bad JSON) or invalid (`parse` throws) value reads as `fallback`. `fallback` is returned by reference, so treat object/array fallbacks as immutable rather than mutating the result of `get()`.
- When the storage throws (quota exceeded, Safari private mode, sandboxed iframes), the latest `set`/`remove` is kept in memory for that item, so reads stay consistent for the session.
- Without an accessible `globalThis.localStorage` (SSR, Node, Bun, blocked access) it uses a shared in-memory store. In SSR, pass a per-request `createMemoryStorage()` so requests do not share state.

```ts
import { z } from 'zod'
import { createStorageItem } from 'hanzio/storage'

const PanelPrefs = z.object({ open: z.boolean(), width: z.number() })

const panelPrefs = createStorageItem({
	key: 'panel-prefs',
	fallback: { open: false, width: 320 },
	parse: PanelPrefs.parse
})

panelPrefs.get() // { open: false, width: 320 }
panelPrefs.set({ open: true, width: 400 })
panelPrefs.remove()

// Another tab changed it (the `storage` event). Returns an unsubscribe function.
const stop = panelPrefs.subscribe((prefs) => console.log(prefs))
```

## Choosing the storage

`storage` is one of:

- a store with `getItem` and `setItem`. Without `removeItem`, `remove()` (and `set` of a value that serializes to nothing) writes the serialized `fallback` instead.
- `null`: don't persist. The value lives in memory for this item only, and `subscribe` never fires.
- a function returning either, called on every access. Reading `sessionStorage` throws in sandboxed iframes and does not exist outside browsers; behind a function, a throw counts as `null`.

```ts
const returnPath = createStorageItem({
	key: 'billing.returnPath',
	fallback: null,
	storage: () => sessionStorage,
	parse: z.string().nullable().parse
})
```

Plain strings, stored without JSON quotes:

```ts
import { createStorageItem, rawStringCodec } from 'hanzio/storage'

const locale = createStorageItem({ key: 'locale', fallback: 'en', ...rawStringCodec })

const theme = createStorageItem({
	key: 'theme',
	fallback: 'light',
	...rawStringCodec,
	// Annotate `raw` next to a spread, or TypeScript can't infer the type.
	parse: (raw: unknown) => (raw === 'dark' ? 'dark' : 'light')
})
```

Other formats take `serialize` and `deserialize`:

```ts
const sendOnEnter = createStorageItem({
	key: 'send-on-enter',
	fallback: false,
	serialize: String,
	deserialize: (raw) => raw === 'true'
})
```

## Async stores

`createAsyncStorageItem` takes the same options, but `storage` is a required `AsyncStorageLike` (with `removeItem`) and the methods return promises. It never rejects.

```ts
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createAsyncStorageItem } from 'hanzio/storage'

const readIds = createAsyncStorageItem({
	key: '@notification_read_session_ids',
	fallback: [],
	storage: AsyncStorage,
	parse: z.array(z.string()).parse
})

await readIds.set([...(await readIds.get()), 'abc'])
```

## API

| Export | Description |
| --- | --- |
| `createStorageItem(options)` | `{ key, get, set, remove, subscribe }` over a store, `null` or a function returning one (default `localStorage`). |
| `createAsyncStorageItem(options)` | `{ key, get, set, remove }` over an `AsyncStorageLike`. |
| `createMemoryStorage()` | A `Map`-backed `SyncStorageLike`, for tests and SSR. |
| `rawStringCodec` | `{ serialize, deserialize }` that store strings as they are; spread it into the options. |

Options: `key`, `fallback`, `storage`, `parse` (validate the deserialized value; throwing means `fallback`), `serialize` (default `JSON.stringify`), `deserialize` (default `JSON.parse`).

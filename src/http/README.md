---
description: SSE keep-alive comments and anti-buffering headers for streaming responses.
---

# hanzio/http

Web-standard (`Response`, `TransformStream`), so it runs in Bun, Node and
Workers.

```ts
import { withSseKeepAlive } from 'hanzio/http'

return withSseKeepAlive(createUIMessageStreamResponse({ stream }))
```

`withSseKeepAlive(response, intervalMs = 15_000)` returns a copy of the
response whose body writes an SSE comment (`:\n\n`) right away and again after
every `intervalMs` without data, so proxy idle timers (Railway, nginx) don't
close a stream that goes quiet. It also drops any `Content-Length` header,
preserves existing `Cache-Control` directives while ensuring `no-cache` and
`no-transform` are present, and sets `X-Accel-Buffering: no` (without setting
the HTTP/2- and HTTP/3-forbidden `Connection` header).

Keep-alive insertion operates at the byte level and assumes idle pauses happen
on SSE event boundaries (after a complete event), not mid-event or mid-UTF-8
sequence.

`createSseKeepAliveTransform(intervalMs, timers?)` is the transform on its own,
for a stream you pipe yourself; `timers` takes fake `setTimeout` /
`clearTimeout` functions in tests. `SSE_KEEPALIVE_COMMENT` is the comment's
bytes.

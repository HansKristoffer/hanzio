---
description: Colorful terminal logger with child contexts, operation timers, banners and ANSI color helpers.
---

# hanzio/cool-console-log

Lightweight terminal logger and ANSI helpers that automatically fall back to plain output when stdout is not a TTY, `NO_COLOR` is set, or `process` is unavailable (browsers, Workers).

```ts
import {
	colorize,
	createCoolLogger,
	logBanner,
	startOperation
} from 'hanzio/cool-console-log'

const logger = createCoolLogger({ minLevel: 'info' })
logger.info('User logged in', { userId: '123' })

const requestLog = logger.child({ requestId: 'req_1' })
requestLog.warn('Slow query', { ms: 420 })

const done = startOperation('user.create')
done() // user.create ✓ · 12.3ms

logBanner('Server Started', 'green')
console.log(colorize('Ready', 'cyan', 'bold'))
```

## Logger

`createCoolLogger(options?)` returns a `CoolLogger` with `debug`, `info`, `warn`, `error` and `child(attributes)` methods. Every level writes to `console[level]` in both colored and plain modes (so `warn` and `error` go to stderr), and plain mode omits the attributes argument when none are provided.

- `minLevel` defaults to `'debug'` in development and `'info'` when `NODE_ENV === 'production'`. Invalid levels throw a `TypeError`.
- `colorsInDevOnly` defaults to `true`. Colors also require `supportsColor()`.
- `onLog(level, message, attributes?)` runs before `minLevel` filtering (useful for forwarding entries to OpenTelemetry).
- `child(attributes)` returns a logger that merges base attributes with call-site attributes (call-site wins).

## Operations and helpers

- `startOperation(name, { devOnly? })` starts a timer and returns `done(success?, error?)`, which calls `logOperationSummary`.
- `logOperationSummary(name, durationMs, success, { devOnly?, error? })` logs `name ✓ · 12.3ms` or `name ✗ · 45.2ms · message`. Silent in production by default (`devOnly: true`).
- `logBanner(text, color?, { devOnly? })` is silent in production by default (`devOnly: true`). Otherwise prints a boxed banner (supporting multi-line text and grapheme-cluster width calculation) when colors are enabled, or `=== text ===` without color support.
- `colorize(text, color, ...modifiers)` wraps `text` in ANSI codes from `terminalColors` in development when `supportsColor()` is `true`, otherwise returns `text` unchanged.
- `supportsColor()` returns `false` when `process` is missing or `NO_COLOR` is set. When `FORCE_COLOR` is non-empty, `'0'` and `'false'` disable color even on a TTY and any other value enables color (an empty `FORCE_COLOR` is treated as unset). Otherwise returns `process.stdout?.isTTY === true`.

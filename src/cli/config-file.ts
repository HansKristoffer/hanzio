// Loads the `<name>.config.{ts,mts,js,mjs}` file behind hanzio's own bins
// (`hanzio-i18n`, `hanzio-secrets`). Not a public export.
//
// The bins have a `node` shebang, so `npx` and `bun run` start them under
// Node. Node strips types but does not resolve imports like a bundler, and
// rejects TypeScript-only syntax such as enums, so a `.ts` config runs under
// Bun whenever Bun is on PATH.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CliError } from './index'

// Set on the Bun child so a `bun` that is not Bun cannot start a loop.
const UNDER_BUN = 'HANZIO_CLI_UNDER_BUN'

const TYPESCRIPT_CONFIG = /\.[cm]?ts$/

// Node resolves a config's imports like a browser: `./src/locales` fails
// because it names neither a file nor an extension. Bun resolves it like a
// bundler. These are the suffixes TypeScript's bundler resolution tries.
const BUNDLER_SUFFIXES = [
	'.ts',
	'.mts',
	'.js',
	'.mjs',
	'/index.ts',
	'/index.mts',
	'/index.js',
	'/index.mjs'
]

const JS_TO_TS: readonly (readonly [RegExp, string])[] = [
	[/\.js$/, '.ts'],
	[/\.mjs$/, '.mts']
]

function resolveLikeBundlers() {
	// Missing under Bun, which needs no help, and under Node before 22.15.
	nodeModule.registerHooks?.({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context)
			} catch (error) {
				const code = (error as { code?: string }).code
				const retry =
					specifier.startsWith('.') &&
					(code === 'ERR_MODULE_NOT_FOUND' ||
						code === 'ERR_UNSUPPORTED_DIR_IMPORT')
				if (!retry) throw error
				for (const [pattern, replacement] of JS_TO_TS) {
					if (!pattern.test(specifier)) continue
					try {
						return nextResolve(specifier.replace(pattern, replacement), context)
					} catch {
						// Fall through to bundler suffixes; the original error is rethrown below.
					}
				}
				for (const suffix of BUNDLER_SUFFIXES) {
					try {
						return nextResolve(specifier + suffix, context)
					} catch {
						// Try the next suffix. The original error is rethrown below.
					}
				}
				throw error
			}
		}
	})
}

/**
 * Run this bin again under Bun and exit with its code. Returns only when the
 * process should load the config itself: already under Bun, or no Bun on PATH.
 */
function runUnderBun(entry: string): void {
	if (process.versions.bun || process.env[UNDER_BUN]) return

	const child = spawnSync(
		'bun',
		[fileURLToPath(entry), ...process.argv.slice(2)],
		{ stdio: 'inherit', env: { ...process.env, [UNDER_BUN]: '1' } }
	)

	if ((child.error as { code?: string } | undefined)?.code === 'ENOENT') return
	if (child.error) throw child.error

	process.exit(child.status ?? 1)
}

export type ConfigFileOptions = {
	/** The bin's name, for messages. */
	readonly bin: string
	/** Names to look for in the current directory, first one preferred. */
	readonly names: readonly string[]
	/** `--config`, if passed. */
	readonly file: string | undefined
	/** The bin's own `import.meta.url`, so it can run again under Bun. */
	readonly entry: string
}

/** Find the config, then import it. A `.ts` config runs under Bun when it can. */
export async function importConfigFile(
	options: ConfigFileOptions
): Promise<{ readonly path: string; readonly config: unknown }> {
	const path = options.file
		? resolve(options.file)
		: options.names.map((name) => resolve(name)).find(existsSync)

	if (options.file !== undefined && path && !existsSync(path)) {
		throw new CliError(`Config file not found: ${path}`)
	}
	if (!path) {
		throw new CliError(
			`No ${options.bin.replace(/^hanzio-/, '')} config found: pass --config or add ${options.names[0]}.`
		)
	}

	const typescript = TYPESCRIPT_CONFIG.test(path) && !process.versions.bun

	if (typescript) runUnderBun(options.entry)

	resolveLikeBundlers()

	try {
		const loaded = (await import(pathToFileURL(path).href)) as {
			default?: unknown
		}

		return { path, config: loaded.default }
	} catch (error) {
		if (!typescript) throw error

		const reason = error instanceof Error ? error.message : String(error)

		throw new CliError(
			`Node ${process.version} could not load ${path}: ${reason}\n${options.bin} runs a TypeScript config under Bun when \`bun\` is on PATH: install Bun (https://bun.sh) and run it again.`
		)
	}
}

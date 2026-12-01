#!/usr/bin/env node
// `hanzio-secrets check` verifies declared secret specs against Infisical.
// Reads `secrets.config.{ts,mts,js,mjs}` (or `--config <file>`) from the
// current directory. A `.ts` config needs Bun or a Node version that strips
// types.

import { existsSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { CliError, type CommandContext, defineCli, defineCommand } from '../cli'
import {
	checkSecretSets,
	type SecretCheckIssue,
	type SecretsConfig,
	type SecretUnusedKeys
} from './check'
import { SecretLoadError } from './errors'
import { normalizeSecretEnvironments } from './spec'

const CONFIG_NAMES = [
	'secrets.config.ts',
	'secrets.config.mts',
	'secrets.config.js',
	'secrets.config.mjs'
]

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
	nodeModule.registerHooks?.({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context)
			} catch (error) {
				const code = (error as { code?: string }).code
				if (
					!specifier.startsWith('.') ||
					(code !== 'ERR_MODULE_NOT_FOUND' &&
						code !== 'ERR_UNSUPPORTED_DIR_IMPORT')
				) {
					throw error
				}
				for (const [pattern, replacement] of JS_TO_TS) {
					if (!pattern.test(specifier)) continue
					try {
						return nextResolve(specifier.replace(pattern, replacement), context)
					} catch {}
				}
				for (const suffix of BUNDLER_SUFFIXES) {
					try {
						return nextResolve(specifier + suffix, context)
					} catch {}
				}
				throw error
			}
		}
	})
}

async function loadConfig(file: string | undefined): Promise<SecretsConfig> {
	const path = file
		? resolve(file)
		: CONFIG_NAMES.map((name) => resolve(name)).find(existsSync)

	if (file !== undefined && path && !existsSync(path)) {
		throw new CliError(`Config file not found: ${path}`)
	}
	if (!path) {
		throw new CliError(
			`No secrets config found: pass --config or add ${CONFIG_NAMES[0]}.`
		)
	}

	resolveLikeBundlers()
	const loaded = (await import(pathToFileURL(path).href)) as {
		default?: unknown
	}
	const cfg = loaded.default as Partial<SecretsConfig> | undefined

	if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.sets)) {
		throw new CliError(
			`${path} must default-export a secrets config with a sets array`
		)
	}

	return cfg as SecretsConfig
}

const formatIssue = (issue: SecretCheckIssue) => {
	const env = issue.environment ? `/${issue.environment}` : ''
	const path =
		issue.secretPath && issue.secretPath !== '/'
			? `, path ${issue.secretPath}`
			: ''
	const location = issue.projectId ? ` (project ${issue.projectId}${path})` : ''

	return `❌ ${issue.set}${env}${location}: ${issue.message}`
}

const formatUnused = (entry: SecretUnusedKeys) => {
	const path = entry.secretPath !== '/' ? ` (${entry.secretPath})` : ''

	return `ℹ️ Unused Infisical key(s) in project ${entry.projectId}/${entry.environment}${path}: ${entry.keys.join(', ')}`
}

const cli = defineCli({
	name: 'hanzio-secrets',
	globals: z.object({
		config: z
			.string()
			.optional()
			.describe('Config file (default: secrets.config.*)')
	}),
	context: (globals) => loadConfig(globals.config),
	commands: {
		check: defineCommand({
			description: 'Verify declared secrets against Infisical',
			input: z.object({
				env: z
					.array(z.string())
					.describe('Environment(s) to check (dev, staging, prod)'),
				checkValues: z
					.boolean()
					.describe('Also verify values and schemas (requires readValue)'),
				unused: z
					.boolean()
					.describe('List extra Infisical keys not declared in any spec'),
				auth: z
					.enum(['auto', 'http', 'cli'])
					.optional()
					.describe('Infisical auth mode')
			}),
			run: async (input, ctx: CommandContext<SecretsConfig>) => {
				const rawEnvs = input.env
					.flatMap((item) => item.split(','))
					.map((item) => item.trim())
					.filter(Boolean)

				const result = await (async () => {
					const environments = rawEnvs.length
						? normalizeSecretEnvironments(rawEnvs, '--env')
						: undefined

					return checkSecretSets(ctx.context, {
						environments,
						checkValues: input.checkValues || undefined,
						unused: input.unused || undefined,
						auth: input.auth
					})
				})().catch((error: unknown) => {
					if (error instanceof SecretLoadError) {
						throw new CliError(error.message)
					}
					throw error
				})

				if (result.issues.length > 0) {
					for (const issue of result.issues) {
						ctx.stderr.write(`${formatIssue(issue)}\n`)
					}
					for (const entry of result.unused) {
						ctx.stderr.write(`${formatUnused(entry)}\n`)
					}
					throw new CliError(`${result.issues.length} secret problem(s)`)
				}

				const lines = [
					...result.summaries.map(
						(s) =>
							`✅ ${s.set}/${s.environment}: ${s.checkedCount} key(s) valid (${s.mode === 'values' ? 'values' : 'metadata'})`
					),
					...result.unused.map(formatUnused)
				]

				return lines.join('\n') || '✅ No secret sets to check'
			}
		})
	}
})

process.exitCode = await cli.run()

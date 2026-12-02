#!/usr/bin/env node
// `hanzio-secrets check` verifies declared secret specs against Infisical.
// Reads `secrets.config.{ts,mts,js,mjs}` (or `--config <file>`) from the
// current directory. A `.ts` config runs under Bun when Bun is on PATH.

import { z } from 'zod'
import { CliError, type CommandContext, defineCli, defineCommand } from '../cli'
import { importConfigFile } from '../cli/config-file'
import {
	checkSecretSets,
	type SecretCheckIssue,
	type SecretCheckSummary,
	type SecretsConfig,
	type SecretUnusedKeys
} from './check'
import { SecretLoadError } from './errors'
import { normalizeSecretEnvironments } from './spec'

async function loadConfig(file: string | undefined): Promise<SecretsConfig> {
	const { path, config } = await importConfigFile({
		bin: 'hanzio-secrets',
		names: [
			'secrets.config.ts',
			'secrets.config.mts',
			'secrets.config.js',
			'secrets.config.mjs'
		],
		file,
		entry: import.meta.url
	})
	const cfg = config as Partial<SecretsConfig> | undefined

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

const formatSummary = (summary: SecretCheckSummary) => {
	const optional =
		summary.optionalPresent.length + summary.optionalMissing.length
	const missing = summary.optionalMissing.length
		? ` (missing: ${summary.optionalMissing.join(', ')})`
		: ''
	const counts = [
		summary.requiredCount > 0 &&
			`${summary.requiredCount} required key(s) ${summary.mode === 'values' ? 'valid' : 'present'}`,
		optional > 0 &&
			`${summary.optionalPresent.length}/${optional} optional key(s) set${missing}`
	].filter(Boolean)

	return `✅ ${summary.set}/${summary.environment}: ${counts.join(', ') || 'no Infisical keys'} (${summary.mode === 'values' ? 'values' : 'metadata'})`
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
					...result.summaries.map(formatSummary),
					...result.unused.map(formatUnused),
					...(input.unused && result.unused.length === 0
						? ['ℹ️ No unused Infisical keys']
						: [])
				]

				return lines.join('\n') || '✅ No secret sets to check'
			}
		})
	}
})

process.exitCode = await cli.run()

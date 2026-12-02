#!/usr/bin/env node
// `hanzio-i18n check` validates translation catalogs; `hanzio-i18n generate`
// writes their key maps. Both read `i18n.config.{ts,mts,js,mjs}` (or
// `--config <file>`) from the current directory. A `.ts` config runs under
// Bun when Bun is on PATH.

import { dirname, relative } from 'node:path'
import { z } from 'zod'
import { CliError, type CommandContext, defineCli, defineCommand } from '../cli'
import { importConfigFile } from '../cli/config-file'
import {
	type CatalogIssue,
	type I18nConfig,
	validateCatalogs,
	writeCatalogTypes
} from './check'

type Loaded = { config: I18nConfig; root: string }

async function loadConfig(file: string | undefined): Promise<Loaded> {
	const { path, config } = await importConfigFile({
		bin: 'hanzio-i18n',
		names: [
			'i18n.config.ts',
			'i18n.config.mts',
			'i18n.config.js',
			'i18n.config.mjs'
		],
		file,
		entry: import.meta.url
	})
	const cfg = config as Partial<I18nConfig> | undefined
	if (
		!cfg ||
		typeof cfg !== 'object' ||
		!Array.isArray(cfg.catalogs) ||
		!Array.isArray(cfg.locales) ||
		typeof cfg.baseLocale !== 'string'
	) {
		throw new CliError(
			`${path} must default-export an i18n config with baseLocale, locales and catalogs`
		)
	}
	return { config: cfg as I18nConfig, root: dirname(path) }
}

function failOnIssues(issues: CatalogIssue[], ctx: CommandContext) {
	if (issues.length === 0) return
	for (const issue of issues) {
		const locale = issue.locale ? `/${issue.locale}` : ''
		ctx.stderr.write(`❌ ${issue.catalog}${locale}: ${issue.message}\n`)
	}
	throw new CliError(`${issues.length} catalog problem(s)`)
}

const cli = defineCli({
	name: 'hanzio-i18n',
	globals: z.object({
		config: z
			.string()
			.optional()
			.describe('Config file (default: i18n.config.*)')
	}),
	context: (globals) => loadConfig(globals.config),
	commands: {
		check: defineCommand({
			description: 'Validate the translation catalogs',
			run: async (_input, ctx: CommandContext<Loaded>) => {
				const { config, root } = ctx.context
				failOnIssues(await validateCatalogs(config, { root }), ctx)
				return config.catalogs
					.map(
						(catalog) =>
							`✅ ${catalog.name}: ${config.locales.length} locale(s) valid`
					)
					.join('\n')
			}
		}),
		generate: defineCommand({
			description: "Write each catalog's generatedTypes",
			run: (_input, ctx: CommandContext<Loaded>) => {
				const { config, root } = ctx.context
				const { written, issues } = writeCatalogTypes(config, { root })
				failOnIssues(issues, ctx)
				return (
					written
						.map((path) => `Generated ${relative(process.cwd(), path)}`)
						.join('\n') || undefined
				)
			}
		})
	}
})

process.exitCode = await cli.run()

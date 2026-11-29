import type { SecretSetLoader, SecretSetLoaderContext } from './core'
import { MAX_SECRET_TIMEOUT_MS } from './deadline'
import { SecretLoadError } from './errors'
import { DEFAULT_INFISICAL_SITE_URL, fetchInfisicalSecrets } from './infisical'
import {
	validateInfisicalProject,
	type InfisicalProjectOptions
} from './infisical-config'

export { cloudflareWorkerEnvLoader } from './worker-loader'

export function infisicalLoader<SecretKey extends string>(
	config: InfisicalProjectOptions & {
		readonly clientId: string
		readonly clientSecret: string
		readonly timeoutMs?: number | undefined
	}
): SecretSetLoader<SecretKey> {
	validateInfisicalProject(config)

	if (
		typeof config.clientId !== 'string' ||
		!config.clientId.trim() ||
		typeof config.clientSecret !== 'string' ||
		!config.clientSecret.trim()
	) {
		throw new SecretLoadError(
			'AUTHENTICATION',
			'Infisical HTTP authentication requires both clientId and clientSecret.'
		)
	}

	const loader: SecretSetLoader<SecretKey> = async (ctx) =>
		fetchInfisicalSecrets({
			keys: ctx.keys,
			projectId: config.projectId,
			organizationId: config.organizationId,
			environment: ctx.environment,
			siteUrl: config.siteUrl ?? DEFAULT_INFISICAL_SITE_URL,
			clientId: config.clientId,
			clientSecret: config.clientSecret,
			secretPath: config.secretPath,
			timeoutMs: config.timeoutMs ?? MAX_SECRET_TIMEOUT_MS,
			signal: ctx.signal,
			reportRetry: ctx.reportRetry
		})

	return Object.assign(loader, { source: 'Infisical HTTP' })
}

export const processEnvLoader = /* @__PURE__ */ Object.assign(
	async function processEnvLoader<SecretKey extends string>(
		_ctx: SecretSetLoaderContext<SecretKey>
	): Promise<Partial<Record<SecretKey, string>>> {
		// The core has already read environment overrides; there is no remote source.
		return {}
	},
	{ source: 'process.env' as const }
)

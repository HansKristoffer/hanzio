import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	cloudflareWorkerEnvLoader,
	createSecretSet,
	defineSecretSet,
	getSecretEnvironment,
	infisicalLoader,
	processEnvLoader,
	type SecretEnvironment,
	type SecretSet
} from '.'
import {
	getViteDefine,
	readPublicConfig as readVitePublicConfig,
	viteSecretSetPlugin
} from './vite'
import {
	cloudflareWorkerEnvLoader as workerEnvLoader,
	createSecretSet as createWorkerSecretSet,
	defineSecretSet as defineWorkerSecretSet,
	readPublicConfig as readWorkerPublicConfig
} from './worker'

describe('secrets: types', () => {
	test('hanzio/secrets entry point inference and exactOptionalPropertyTypes compatibility', () => {
		const _typeCheck = async (isTest: boolean, signal?: AbortSignal) => {
			const env: SecretEnvironment = getSecretEnvironment()
			const sourceLabel: 'process.env' = processEnvLoader.source

			const infisical = {
				organizationId: 'org-a',
				projectId: 'project-a'
			}

			// Conditional undefined values on optional properties work under exactOptionalPropertyTypes.
			const set = await defineSecretSet(['DATABASE_URL', 'PORT'], {
				...infisical,
				optional: ['SENTRY_DSN', 'RESEND_API_KEY'],
				loader: isTest ? processEnvLoader : undefined,
				auth: isTest ? 'http' : undefined,
				siteUrl: isTest ? 'https://eu.infisical.com' : undefined,
				secretPath: isTest ? '/backend' : undefined,
				clientIdEnvKey: isTest ? 'ID' : undefined,
				clientSecretEnvKey: isTest ? 'SECRET' : undefined,
				environment: isTest ? 'staging' : undefined,
				writeToProcessEnv: isTest ? false : undefined,
				logger: isTest ? false : undefined,
				timeoutMs: isTest ? 5_000 : undefined,
				signal,
				schema: z.object({
					DATABASE_URL: z.string(),
					PORT: z.coerce.number(),
					SENTRY_DSN: z.string().optional(),
					RESEND_API_KEY: z.string().optional()
				})
			})

			const dbUrl: string = set.secret('DATABASE_URL')
			const sentry: string | undefined = set.optional('SENTRY_DSN')
			const port: number = set.parsed().PORT
			const requiredOnly: { DATABASE_URL: string; PORT: string } = set.secrets()
			const sources: {
				DATABASE_URL: string
				PORT: string
				SENTRY_DSN?: string
				RESEND_API_KEY?: string
			} = set.sources()

			await set.reload({
				timeoutMs: isTest ? 1_000 : undefined,
				signal
			})

			// @ts-expect-error Optional key is not accepted by secret().
			set.secret('SENTRY_DSN')
			// @ts-expect-error Required key is not accepted by optional().
			set.optional('DATABASE_URL')
			// @ts-expect-error Unknown key is not accepted by secret().
			set.secret('UNKNOWN')
			// @ts-expect-error Optional result may be undefined.
			const _mustBeString: string = set.optional('RESEND_API_KEY')

			// Missing Infisical fields without a definite loader must fail typechecking.
			// @ts-expect-error Loader may be undefined, so organizationId and projectId are required.
			createSecretSet(['DATABASE_URL'], {
				loader: isTest ? processEnvLoader : undefined
			})

			// Custom loader alone requires no Infisical fields.
			const lazy = createSecretSet(['DATABASE_URL'], {
				loader: processEnvLoader
			})
			await lazy.load({ timeoutMs: isTest ? 1_000 : undefined, signal })

			// Explicit infisicalLoader allows optional undefined properties.
			const httpLoader = infisicalLoader<'DATABASE_URL'>({
				...infisical,
				clientId: 'id',
				clientSecret: 'secret',
				siteUrl: isTest ? 'https://eu.infisical.com' : undefined,
				secretPath: isTest ? '/app' : undefined,
				timeoutMs: isTest ? 5_000 : undefined
			})

			return [
				env,
				sourceLabel,
				dbUrl,
				sentry,
				port,
				requiredOnly,
				sources,
				_mustBeString,
				httpLoader
			]
		}

		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('hanzio/secrets/worker accepts Wrangler-style interface Env without index signature', () => {
		interface Env {
			DATABASE_URL: string
			APP_SECRET: string
			KV: { get(key: string): Promise<string | null> }
		}

		interface ImportMetaEnv {
			readonly VITE_API_URL: string
			readonly VITE_SENTRY_DSN?: string
			readonly MODE: string
		}

		const _typeCheck = async (
			workerEnv: Env,
			importMetaEnv: ImportMetaEnv,
			includeOptional: boolean
		) => {
			const set = await defineWorkerSecretSet(['DATABASE_URL', 'APP_SECRET'], {
				loader: workerEnvLoader(workerEnv),
				environment: 'prod',
				logger: false
			})
			const sameFromRoot = createWorkerSecretSet(['DATABASE_URL'], {
				loader: cloudflareWorkerEnvLoader(workerEnv)
			})
			const pub = readWorkerPublicConfig(['VITE_API_URL'], importMetaEnv, {
				optional: includeOptional ? (['VITE_SENTRY_DSN'] as const) : undefined
			})

			// @ts-expect-error Worker entry requires an explicit loader.
			createWorkerSecretSet(['DATABASE_URL'], {})

			const db: string = set.secret('DATABASE_URL')
			const url: string = pub.secret('VITE_API_URL')
			const dsn: string | undefined = pub.optional('VITE_SENTRY_DSN')

			return [set, sameFromRoot, db, url, dsn]
		}

		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('hanzio/secrets/vite enforces NoInfer on publicKeys for both required-only and optional sets', () => {
		interface ImportMetaEnv {
			readonly VITE_API_URL: string
			readonly VITE_OPT?: string
		}

		const _typeCheck = (
			requiredOnly: SecretSet<'VITE_API_URL' | 'PRIVATE_KEY'>,
			withOptional: SecretSet<
				'VITE_API_URL',
				Record<'VITE_API_URL', string>,
				'VITE_OPT'
			>,
			env: ImportMetaEnv,
			explicit: boolean
		) => {
			getViteDefine(requiredOnly, {
				publicKeys: explicit ? ['VITE_API_URL'] : undefined
			})
			viteSecretSetPlugin(withOptional, {
				publicKeys: ['VITE_API_URL', 'VITE_OPT']
			})

			// @ts-expect-error Undeclared key must not widen O on a set without optional keys.
			getViteDefine(requiredOnly, { publicKeys: ['TYPO_KEY'] })
			// @ts-expect-error Undeclared key must not widen K | O on viteSecretSetPlugin.
			viteSecretSetPlugin(requiredOnly, { publicKeys: ['TYPO_KEY'] })
			// @ts-expect-error Undeclared key is rejected even when optional keys exist.
			getViteDefine(withOptional, { publicKeys: ['VITE_API_URL', 'TYPO_KEY'] })

			const pub = readVitePublicConfig(['VITE_API_URL'], env, {
				optional: ['VITE_OPT']
			})

			getViteDefine(pub, { publicKeys: ['VITE_API_URL', 'VITE_OPT'] })
			// @ts-expect-error Undeclared key is rejected for readPublicConfig sources too.
			getViteDefine(pub, { publicKeys: ['NOT_A_KEY'] })
		}

		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	cloudflareWorkerEnvLoader,
	createSecretSet,
	defineSecretSet,
	defineSecretSpec,
	getSecretEnvironment,
	infisicalLoader,
	listInfisicalSecretKeys,
	loadInfisicalSecrets,
	processEnvLoader,
	secret,
	type SecretEnvironment,
	type SecretSet,
	type SecretSetArgs,
	type SecretSetInput,
	type SecretSetOptions
} from '.'
import { checkSecretSets, defineSecretsConfig } from './check'
import {
	getViteDefine,
	readPublicConfig as readVitePublicConfig,
	viteSecretSetPlugin
} from './vite'
import {
	cloudflareWorkerEnvLoader as workerEnvLoader,
	createSecretSet as createWorkerSecretSet,
	defineSecretSet as defineWorkerSecretSet,
	defineSecretSpec as defineWorkerSecretSpec,
	readPublicConfig as readWorkerPublicConfig,
	secret as workerSecret
} from './worker'

describe('secrets: types', () => {
	test('wrappers forward input and options without losing types', () => {
		const _typeCheck = async () => {
			function createAppSecretSet<const Input extends SecretSetInput>(
				input: Input,
				...options: SecretSetArgs<Input>
			) {
				return createSecretSet(input, ...options)
			}

			const spec = defineSecretSpec(
				{
					DATABASE_URL: secret.required(),
					PORT: secret.optional({ schema: z.coerce.number() })
				},
				{ organizationId: 'org-a', projectId: 'project-a' }
			)
			const fromSpec = createAppSecretSet(spec)
			const url: string = fromSpec.get('DATABASE_URL')
			const port: number | undefined = fromSpec.get('PORT')
			// @ts-expect-error Undeclared keys stay rejected through the wrapper.
			fromSpec.get('MISSING')

			const fromKeys = createAppSecretSet(['API_KEY'], {
				loader: processEnvLoader
			})
			const apiKey: string = fromKeys.get('API_KEY')
			// @ts-expect-error Keys without Infisical options still need options.
			createAppSecretSet(['API_KEY'])

			// The options type is nameable for a given input.
			const overrides: SecretSetOptions<typeof spec> = { logger: false }
			const eager: SecretSet<typeof spec.keys> = await defineSecretSet(
				spec,
				overrides
			)

			// A spec's Infisical options pass straight to the low-level loader.
			const loaded: Partial<Record<'DATABASE_URL', string>> =
				await loadInfisicalSecrets({
					...spec.infisical,
					keys: ['DATABASE_URL'],
					environment: 'prod'
				})

			// An id can come from a deploy's environment.
			defineSecretSpec(['DATABASE_URL'], {
				organizationId: 'org-a',
				projectId: process.env.INFISICAL_PROJECT_ID ?? ''
			})
			createSecretSet(spec, { readFromProcessEnv: false })

			return [url, port, apiKey, eager, loaded]
		}

		expect(_typeCheck).toBeFunction()
	})

	test('per-key descriptors, defineSecretSpec, and exactOptionalPropertyTypes compatibility', () => {
		const _typeCheck = async (isTest: boolean, signal?: AbortSignal) => {
			const env: SecretEnvironment = getSecretEnvironment()
			const sourceLabel: 'process.env' = processEnvLoader.source

			const infisical = {
				organizationId: 'org-a',
				projectId: 'project-a'
			}

			const spec = defineSecretSpec(
				{
					DATABASE_URL: secret.required(),
					PORT: secret.optional({
						default: '3000',
						schema: z.coerce.number().int().positive()
					}),
					FEEDREPLY_BASE_URL: secret.optional({
						default: 'https://feedreply.app'
					}),
					SENTRY_DSN: secret.optional(),
					OPTIONAL_PORT: secret.optional({ schema: z.coerce.number() }),
					RESEND_API_KEY: secret.requiredIn(['staging', 'prod']),
					STRIPE_CONFIG: secret.requiredIn(['prod'], {
						schema: z
							.string()
							.transform((raw) => JSON.parse(raw) as { live: boolean })
					}),
					S3_ENDPOINT: secret.required({ infisical: false }),
					R2_ENDPOINT: secret.optional({ infisical: ['prod'] })
				},
				{
					...infisical,
					name: 'api',
					secretPath: '/backend'
				}
			)

			// Spec with Infisical config works with optional overrides (including conditional undefined).
			const set = await defineSecretSet(spec, {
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
				signal
			})

			// Exact inferred return types per key:
			const dbUrl: string = set.get('DATABASE_URL')
			const port: number = set.get('PORT')
			const baseUrl: string = set.get('FEEDREPLY_BASE_URL')
			const sentry: string | undefined = set.get('SENTRY_DSN')
			const optPort: number | undefined = set.get('OPTIONAL_PORT')
			const resend: string | undefined = set.get('RESEND_API_KEY')
			const stripe: { live: boolean } | undefined = set.get('STRIPE_CONFIG')

			// require() narrows optional / requiredIn keys to non-undefined:
			const requiredSentry: string = set.require('SENTRY_DSN')
			const requiredOptPort: number = set.require('OPTIONAL_PORT')
			const requiredResend: string = set.require('RESEND_API_KEY')
			const requiredStripe: { live: boolean } = set.require('STRIPE_CONFIG')

			const allValues: {
				DATABASE_URL: string
				PORT: number
				FEEDREPLY_BASE_URL: string
				SENTRY_DSN: string | undefined
				OPTIONAL_PORT: number | undefined
				RESEND_API_KEY: string | undefined
				STRIPE_CONFIG: { live: boolean } | undefined
				S3_ENDPOINT: string
				R2_ENDPOINT: string | undefined
			} = set.values()

			const sources: {
				DATABASE_URL: string
				PORT: string
				FEEDREPLY_BASE_URL: string
				S3_ENDPOINT: string
				SENTRY_DSN?: string
				OPTIONAL_PORT?: string
				RESEND_API_KEY?: string
				STRIPE_CONFIG?: string
				R2_ENDPOINT?: string
			} = set.sources()

			// Spec metadata is readable on the set:
			const projectId: string | undefined = set.spec.infisical?.projectId

			// @ts-expect-error Optional key without default may be undefined.
			const _badSentry: string = set.get('SENTRY_DSN')
			// @ts-expect-error requiredIn key may be undefined statically.
			const _badResend: string = set.get('RESEND_API_KEY')
			// @ts-expect-error Optional schema key may be undefined.
			const _badOptPort: number = set.get('OPTIONAL_PORT')
			// @ts-expect-error Port is inferred as number, not string.
			const _badPort: string = set.get('PORT')
			// @ts-expect-error Unknown key is rejected by get().
			set.get('UNKNOWN')
			// @ts-expect-error Unknown key is rejected by require().
			set.require('UNKNOWN')
			// @ts-expect-error Invalid environment in requiredIn is rejected.
			secret.requiredIn(['production'])
			// @ts-expect-error Invalid environment in infisical scope is rejected.
			secret.required({ infisical: ['production'] })

			// Array shorthand still infers literal required string keys:
			const shortSet = await defineSecretSet(['DATABASE_URL', 'APP_SECRET'], {
				...infisical
			})
			const shortDb: string = shortSet.get('DATABASE_URL')
			// @ts-expect-error Unknown key rejected on array shorthand set.
			shortSet.get('MISSING')

			// Missing Infisical fields without a definite loader must fail typechecking.
			// @ts-expect-error Loader may be undefined, so organizationId and projectId are required.
			createSecretSet(['DATABASE_URL'], {
				loader: isTest ? processEnvLoader : undefined
			})

			// Bare spec (no Infisical) requires either Infisical options or a definite loader.
			const bareSpec = defineSecretSpec({ DATABASE_URL: secret.required() })
			// @ts-expect-error Bare spec cannot omit options.
			createSecretSet(bareSpec)
			// @ts-expect-error Bare spec with conditional loader needs Infisical fields.
			createSecretSet(bareSpec, {
				loader: isTest ? processEnvLoader : undefined
			})

			// Spec with Infisical allows zero-arg createSecretSet(spec).
			const lazyFromSpec = createSecretSet(spec)
			await lazyFromSpec.load({ timeoutMs: isTest ? 1_000 : undefined, signal })

			// Custom loader alone requires no Infisical fields.
			const lazy = createSecretSet(['DATABASE_URL'], {
				loader: processEnvLoader
			})
			await lazy.load({ timeoutMs: isTest ? 1_000 : undefined, signal })

			// Metadata-only Infisical listing + check API types:
			const listedKeys: readonly string[] = await listInfisicalSecretKeys({
				...infisical,
				environment: 'prod'
			})
			const cfg = defineSecretsConfig({
				environments: ['dev', 'staging', 'prod'],
				checkValues: ['dev'],
				sets: [
					spec,
					lazyFromSpec,
					{ name: 'api', spec: set },
					{ name: 'raw', spec }
				]
			})
			const checkResult = await checkSecretSets(cfg, {
				unused: true,
				environments: ['prod']
			})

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
				port,
				baseUrl,
				sentry,
				optPort,
				resend,
				stripe,
				requiredSentry,
				requiredOptPort,
				requiredResend,
				requiredStripe,
				allValues,
				sources,
				projectId,
				_badSentry,
				_badResend,
				_badOptPort,
				_badPort,
				shortDb,
				listedKeys,
				checkResult,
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

		const _typeCheck = async (workerEnv: Env, importMetaEnv: ImportMetaEnv) => {
			const spec = defineWorkerSecretSpec({
				DATABASE_URL: workerSecret.required(),
				FEATURE: workerSecret.optional({ default: 'v1' })
			})
			const set = await defineWorkerSecretSet(spec, {
				loader: workerEnvLoader(workerEnv),
				environment: 'prod',
				logger: false
			})
			const sameFromRoot = createWorkerSecretSet(['DATABASE_URL'], {
				loader: cloudflareWorkerEnvLoader(workerEnv)
			})
			const pub = readWorkerPublicConfig(
				{
					VITE_API_URL: workerSecret.required(),
					VITE_SENTRY_DSN: workerSecret.optional()
				},
				importMetaEnv
			)

			// @ts-expect-error Worker entry requires an explicit loader.
			createWorkerSecretSet(['DATABASE_URL'], {})

			const db: string = set.get('DATABASE_URL')
			const feature: string = set.get('FEATURE')
			const url: string = pub.get('VITE_API_URL')
			const dsn: string | undefined = pub.get('VITE_SENTRY_DSN')

			return [set, sameFromRoot, db, feature, url, dsn]
		}

		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('hanzio/secrets/vite enforces NoInfer on publicKeys for SecretSet and readPublicConfig', () => {
		interface ImportMetaEnv {
			readonly VITE_API_URL: string
			readonly VITE_OPT?: string
		}

		const requiredShape = {
			VITE_API_URL: secret.required(),
			PRIVATE_KEY: secret.required()
		}
		const mixedShape = {
			VITE_API_URL: secret.required(),
			VITE_OPT: secret.optional()
		}

		const _typeCheck = (
			requiredOnly: SecretSet<typeof requiredShape>,
			withOptional: SecretSet<typeof mixedShape>,
			env: ImportMetaEnv,
			explicit: boolean
		) => {
			getViteDefine(requiredOnly, {
				publicKeys: explicit ? ['VITE_API_URL'] : undefined
			})
			viteSecretSetPlugin(withOptional, {
				publicKeys: ['VITE_API_URL', 'VITE_OPT']
			})

			// @ts-expect-error Undeclared key must not widen on a required-only set.
			getViteDefine(requiredOnly, { publicKeys: ['TYPO_KEY'] })
			// @ts-expect-error Undeclared key must not widen on viteSecretSetPlugin.
			viteSecretSetPlugin(requiredOnly, { publicKeys: ['TYPO_KEY'] })
			// @ts-expect-error Undeclared key is rejected even when optional keys exist.
			getViteDefine(withOptional, { publicKeys: ['VITE_API_URL', 'TYPO_KEY'] })

			const pub = readVitePublicConfig(mixedShape, env)

			getViteDefine(pub, { publicKeys: ['VITE_API_URL', 'VITE_OPT'] })
			// @ts-expect-error Undeclared key is rejected for readPublicConfig sources too.
			getViteDefine(pub, { publicKeys: ['NOT_A_KEY'] })
		}

		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

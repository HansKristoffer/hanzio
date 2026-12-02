import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { z } from 'zod'
import { createSecretSet, defineSecretSpec, processEnvLoader, secret } from '.'
import { checkSecretSets, defineSecretsConfig } from './check'

const ENV_KEYS = [
	'INFISICAL_CLIENT_ID',
	'INFISICAL_CLIENT_SECRET',
	'INFISICAL_UNIVERSAL_AUTH_FILE'
] as const

const originalEnv = Object.fromEntries(
	ENV_KEYS.map((key) => [key, process.env[key]])
)
const originalFetch = globalThis.fetch

beforeEach(() => {
	process.env.INFISICAL_CLIENT_ID = 'ci-client-id'
	process.env.INFISICAL_CLIENT_SECRET = 'ci-client-secret'
	process.env.INFISICAL_UNIVERSAL_AUTH_FILE = '/nonexistent/identity.json'
})

afterEach(() => {
	globalThis.fetch = originalFetch

	for (const key of ENV_KEYS) {
		const value = originalEnv[key]

		if (value === undefined) {
			delete process.env[key]
		} else {
			process.env[key] = value
		}
	}
})

type FolderData = Record<string, string>

function mockInfisical(
	folders: Record<string, FolderData>,
	options: {
		readonly onLogin?: () => void
		readonly onList?: (query: Record<string, string>) => Response | undefined
	} = {}
) {
	let logins = 0
	const listCalls: Record<string, string>[] = []

	globalThis.fetch = mock(async (url: string | URL | Request) => {
		const parsed = new URL(String(url))

		if (parsed.pathname.endsWith('/universal-auth/login')) {
			logins++
			options.onLogin?.()

			return Response.json({ accessToken: `token-${logins}` })
		}

		if (parsed.pathname === '/api/v4/secrets') {
			const query = Object.fromEntries(parsed.searchParams)

			listCalls.push(query)

			const custom = options.onList?.(query)

			if (custom) {
				return custom
			}

			const folderKey = `${query.projectId}:${query.environment}:${query.secretPath}`
			const data = folders[folderKey]

			if (!data) {
				return Response.json({ message: 'Not found' }, { status: 404 })
			}

			const viewValues = query.viewSecretValue === 'true'

			return Response.json({
				secrets: Object.entries(data).map(([secretKey, secretValue]) =>
					viewValues
						? { secretKey, secretValue }
						: { secretKey, secretValueHidden: true }
				)
			})
		}

		throw new Error(`Unexpected request: ${url}`)
	}) as unknown as typeof fetch

	return {
		get logins() {
			return logins
		},
		listCalls
	}
}

describe('checkSecretSets', () => {
	test('defaults to metadata-only checks, respects requiredIn & infisical scopes, and logs in once across targets', async () => {
		const apiSpec = defineSecretSpec(
			{
				DATABASE_URL: secret.required(),
				RESEND_API_KEY: secret.requiredIn(['staging', 'prod']),
				S3_ENDPOINT: secret.required({ infisical: false }),
				R2_ENDPOINT: secret.required({ infisical: ['prod'] }),
				OPTIONAL_KEY: secret.optional()
			},
			{
				name: 'api',
				organizationId: 'org-a',
				projectId: 'proj-api',
				secretPath: '/backend'
			}
		)

		// Even with a conditional processEnvLoader override, spec.infisical is preserved.
		const workerSet = createSecretSet(
			{
				QUEUE_URL: secret.required(),
				ALERT_WEBHOOK: secret.requiredIn(['prod'])
			},
			{
				organizationId: 'org-a',
				projectId: 'proj-worker',
				loader: processEnvLoader
			}
		)

		const http = mockInfisical({
			'proj-api:dev:/backend': { DATABASE_URL: 'dev-db' },
			'proj-api:staging:/backend': {
				DATABASE_URL: 'stg-db',
				RESEND_API_KEY: 're_stg'
			},
			'proj-api:prod:/backend': {
				DATABASE_URL: 'prod-db',
				RESEND_API_KEY: 're_prod',
				R2_ENDPOINT: 'https://r2.prod'
			},
			'proj-worker:dev:/': { QUEUE_URL: 'redis://dev' },
			'proj-worker:staging:/': { QUEUE_URL: 'redis://stg' },
			'proj-worker:prod:/': {
				QUEUE_URL: 'redis://prod',
				ALERT_WEBHOOK: 'https://hooks.prod'
			}
		})

		const config = defineSecretsConfig({
			environments: ['dev', 'staging', 'prod'],
			sets: [apiSpec, { name: 'worker', spec: workerSet }]
		})
		const result = await checkSecretSets(config)

		expect(result.ok).toBe(true)
		expect(result.issues).toEqual([])
		expect(result.summaries).toHaveLength(6)
		// Only one Universal Auth login across all 6 (projectId, environment) targets!
		expect(http.logins).toBe(1)
		expect(http.listCalls).toHaveLength(6)
		for (const call of http.listCalls) {
			expect(call.viewSecretValue).toBe('false')
			expect(call.expandSecretReferences).toBe('false')
			expect(call.includeImports).toBe('true')
		}
	})

	test('reports missing required keys per environment without failing optional or non-Infisical keys', async () => {
		const spec = defineSecretSpec(
			{
				DATABASE_URL: secret.required(),
				RESEND_API_KEY: secret.requiredIn(['staging', 'prod']),
				R2_ENDPOINT: secret.required({ infisical: ['prod'] }),
				HOST_ONLY: secret.required({ infisical: false })
			},
			{
				name: 'api',
				organizationId: 'org-a',
				projectId: 'proj-api'
			}
		)

		mockInfisical({
			'proj-api:dev:/': { DATABASE_URL: 'dev' },
			'proj-api:staging:/': { DATABASE_URL: 'stg' },
			'proj-api:prod:/': { DATABASE_URL: 'prod' }
		})

		const result = await checkSecretSets(
			defineSecretsConfig({
				environments: ['dev', 'staging', 'prod'],
				sets: [spec]
			})
		)

		expect(result.ok).toBe(false)
		expect(result.issues).toEqual([
			{
				set: 'api',
				environment: 'staging',
				projectId: 'proj-api',
				secretPath: '/',
				kind: 'missing',
				keys: ['RESEND_API_KEY'],
				message: 'Missing required Infisical key(s): RESEND_API_KEY'
			},
			{
				set: 'api',
				environment: 'prod',
				projectId: 'proj-api',
				secretPath: '/',
				kind: 'missing',
				keys: ['RESEND_API_KEY', 'R2_ENDPOINT'],
				message:
					'Missing required Infisical key(s): RESEND_API_KEY, R2_ENDPOINT'
			}
		])
	})

	test('checkValues catches empty strings and schema failures without leaking values', async () => {
		const spec = defineSecretSpec(
			{
				DATABASE_URL: secret.required({ schema: z.url() }),
				PORT: secret.required({ schema: z.coerce.number().int().positive() }),
				EMPTY_REQUIRED: secret.required(),
				BLANK_REQUIRED: secret.required(),
				OPTIONAL_URL: secret.optional({ schema: z.url() }),
				BLANK_OPTIONAL: secret.optional()
			},
			{
				name: 'api',
				organizationId: 'org-a',
				projectId: 'proj-api'
			}
		)

		const http = mockInfisical({
			'proj-api:dev:/': {
				DATABASE_URL: 'postgres://valid.example.com/db',
				PORT: 'not-a-secret-port',
				EMPTY_REQUIRED: '',
				BLANK_REQUIRED: ' \n ',
				OPTIONAL_URL: 'not-a-secret-url',
				BLANK_OPTIONAL: '  '
			},
			'proj-api:prod:/': {
				DATABASE_URL: 'ok',
				PORT: 'bad-but-not-checked-in-prod-metadata-mode',
				EMPTY_REQUIRED: '',
				BLANK_REQUIRED: ' '
			}
		})

		const result = await checkSecretSets(
			defineSecretsConfig({
				environments: ['dev', 'prod'],
				checkValues: ['dev'],
				sets: [spec]
			})
		)

		expect(result.ok).toBe(false)
		expect(
			http.listCalls.find((c) => c.environment === 'dev')?.viewSecretValue
		).toBe('true')
		expect(
			http.listCalls.find((c) => c.environment === 'prod')?.viewSecretValue
		).toBe('false')
		expect(result.issues).toEqual([
			{
				set: 'api',
				environment: 'dev',
				projectId: 'proj-api',
				secretPath: '/',
				kind: 'empty',
				keys: ['EMPTY_REQUIRED', 'BLANK_REQUIRED'],
				message:
					'Empty required Infisical key(s): EMPTY_REQUIRED, BLANK_REQUIRED'
			},
			{
				set: 'api',
				environment: 'dev',
				projectId: 'proj-api',
				secretPath: '/',
				kind: 'invalid',
				keys: ['PORT', 'OPTIONAL_URL'],
				message:
					'Schema validation failed for Infisical key(s): PORT, OPTIONAL_URL. Values are omitted.'
			}
		])
		// A blank optional value loads as unset, so the summary counts it missing.
		expect(
			result.summaries.find((summary) => summary.environment === 'dev')
		).toMatchObject({
			optionalPresent: ['OPTIONAL_URL'],
			optionalMissing: ['BLANK_OPTIONAL']
		})
		expect(JSON.stringify(result)).not.toContain('not-a-secret-port')
		expect(JSON.stringify(result)).not.toContain('not-a-secret-url')
	})

	test('unused groups declared keys across monorepo sets sharing one folder and does not fail ok', async () => {
		const apiSpec = defineSecretSpec(
			{
				DATABASE_URL: secret.required(),
				API_ONLY: secret.optional(),
				HOST_ONLY: secret.required({ infisical: false })
			},
			{ name: 'api', organizationId: 'org-a', projectId: 'proj-shared' }
		)
		const workerSpec = defineSecretSpec(
			{
				DATABASE_URL: secret.required(),
				WORKER_ONLY: secret.required()
			},
			{ name: 'worker', organizationId: 'org-a', projectId: 'proj-shared' }
		)

		const http = mockInfisical({
			'proj-shared:prod:/': {
				DATABASE_URL: 'db',
				API_ONLY: 'api',
				WORKER_ONLY: 'worker',
				HOST_ONLY: 'should-be-flagged-unused-in-infisical',
				LEGACY_STALE_KEY: 'old'
			}
		})

		const result = await checkSecretSets(
			defineSecretsConfig({
				environments: ['prod'],
				sets: [apiSpec, workerSpec]
			}),
			{ unused: true }
		)

		expect(result.ok).toBe(true)
		expect(result.issues).toEqual([])
		// Both sets share the exact same folder -> fetched once!
		expect(http.listCalls).toHaveLength(1)
		expect(result.unused).toEqual([
			{
				projectId: 'proj-shared',
				secretPath: '/',
				environment: 'prod',
				keys: ['HOST_ONLY', 'LEGACY_STALE_KEY']
			}
		])
	})

	test('produces sanitized auth guidance mentioning describeSecret / readValue and infisical login', async () => {
		const spec = defineSecretSpec(['DATABASE_URL'], {
			name: 'api',
			organizationId: 'org-a',
			projectId: 'proj-api'
		})

		mockInfisical(
			{},
			{
				onList: () =>
					Response.json({ message: 'private-secret-body' }, { status: 403 })
			}
		)

		const metaResult = await checkSecretSets(
			defineSecretsConfig({ environments: ['prod'], sets: [spec] })
		)

		expect(metaResult.ok).toBe(false)
		expect(metaResult.issues[0]?.kind).toBe('fetch')
		expect(metaResult.issues[0]?.message).toContain('describeSecret')
		expect(metaResult.issues[0]?.message).toContain('infisical login')
		expect(metaResult.issues[0]?.message).not.toContain('private-secret-body')

		const valuesResult = await checkSecretSets(
			defineSecretsConfig({ environments: ['dev'], sets: [spec] }),
			{ checkValues: true }
		)

		expect(valuesResult.ok).toBe(false)
		expect(valuesResult.issues[0]?.message).toContain('readValue')
		expect(valuesResult.issues[0]?.message).toContain('INFISICAL_CLIENT_ID')
	})

	test('skips host-only sets without Infisical config and flags sets missing Infisical config', async () => {
		const hostOnly = defineSecretSpec({
			RAILWAY_URL: secret.required({ infisical: false })
		})
		const missingInfisical = defineSecretSpec({
			DATABASE_URL: secret.required()
		})

		const okResult = await checkSecretSets(
			defineSecretsConfig({
				environments: ['prod'],
				sets: [{ name: 'host', spec: hostOnly }]
			})
		)

		expect(okResult.ok).toBe(true)
		expect(okResult.issues).toEqual([])

		const badResult = await checkSecretSets(
			defineSecretsConfig({
				environments: ['prod'],
				sets: [{ name: 'broken', spec: missingInfisical }]
			})
		)

		expect(badResult.ok).toBe(false)
		expect(badResult.issues[0]).toMatchObject({
			set: 'broken',
			kind: 'configuration'
		})
	})
})

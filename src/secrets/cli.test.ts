import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The bin's help, output and exit codes are public API: these pin them.
const bin = join(import.meta.dir, 'cli.ts')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hanzio-secrets-cli-')))

const folderData: Record<string, Record<string, string>> = {
	'proj-cli:dev:/': {
		DATABASE_URL: 'postgres://localhost/app',
		PORT: '3000',
		EXTRA_OLD_KEY: 'unused'
	},
	'proj-cli:prod:/': {
		DATABASE_URL: 'postgres://prod.example.com/app',
		RESEND_API_KEY: 're_prod_secret_value'
	}
}

const server = createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://127.0.0.1')

	if (url.pathname === '/api/v1/auth/universal-auth/login') {
		res.setHeader('content-type', 'application/json')
		res.end(JSON.stringify({ accessToken: 'cli-test-token' }))

		return
	}

	if (url.pathname === '/api/v4/secrets') {
		const key = `${url.searchParams.get('projectId')}:${url.searchParams.get('environment')}:${url.searchParams.get('secretPath')}`
		const data = folderData[key]

		if (!data) {
			res.statusCode = 404
			res.end(JSON.stringify({ message: 'not found' }))

			return
		}

		const viewValues = url.searchParams.get('viewSecretValue') === 'true'

		res.setHeader('content-type', 'application/json')
		res.end(
			JSON.stringify({
				secrets: Object.entries(data).map(([secretKey, secretValue]) =>
					viewValues
						? { secretKey, secretValue }
						: { secretKey, secretValueHidden: true }
				)
			})
		)

		return
	}

	res.statusCode = 404
	res.end()
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address() as { port: number }
const siteUrl = `http://127.0.0.1:${address.port}`

const secretsEntry = join(import.meta.dir, 'index.ts')
const checkEntry = join(import.meta.dir, 'check.ts')

writeFileSync(
	join(root, 'secrets.config.ts'),
	`import { z } from 'zod'
import { defineSecretSpec, secret } from ${JSON.stringify(secretsEntry)}
import { defineSecretsConfig } from ${JSON.stringify(checkEntry)}

const apiSpec = defineSecretSpec(
	{
		DATABASE_URL: secret.required({ schema: z.url() }),
		PORT: secret.optional({ default: '3000', schema: z.coerce.number().int().positive() }),
		RESEND_API_KEY: secret.requiredIn(['prod']),
		HOST_ONLY: secret.required({ infisical: false })
	},
	{
		name: 'api',
		organizationId: 'org-cli',
		projectId: 'proj-cli',
		siteUrl: ${JSON.stringify(siteUrl)}
	}
)

export default defineSecretsConfig({
	environments: ['dev', 'prod'],
	checkValues: ['dev'],
	sets: [apiSpec]
})
`
)

afterAll(async () => {
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
	rmSync(root, { recursive: true, force: true })
})

async function run(
	args: string[],
	envOverrides: Record<string, string | undefined> = {}
) {
	const proc = Bun.spawn([process.execPath, bin, ...args], {
		cwd: root,
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			...process.env,
			INFISICAL_CLIENT_ID: 'cli-test-id',
			INFISICAL_CLIENT_SECRET: 'cli-test-secret',
			INFISICAL_UNIVERSAL_AUTH_FILE: join(root, 'no-identity.json'),
			...envOverrides
		}
	})
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	])
	const clean = (text: string) => text.replaceAll(root, '<root>')

	return {
		code,
		stdout: clean(stdout),
		stderr: clean(stderr)
	}
}

describe('hanzio-secrets', () => {
	test('help', async () => {
		expect(await run(['--help'])).toEqual({
			code: 0,
			stderr: '',
			stdout: `hanzio-secrets

Usage: hanzio-secrets <command> [options]

Commands:
  check                  Verify declared secrets against Infisical
  completion <bash|zsh>  Print a shell completion script

Options:
  --config <string>  Config file (default: secrets.config.*)
  -h, --help         Show help

Run "hanzio-secrets <command> --help" for a command's options.
`
		})
	})

	test('bad arguments exit 2', async () => {
		const result = await run(['chek'])

		expect(result.code).toBe(2)
		expect(result.stderr).toBe(
			'Unknown command "chek". Did you mean "check"?\nRun "hanzio-secrets --help" for usage.\n'
		)
	})

	test('a missing --config file exits 1 and names the path', async () => {
		expect(await run(['check', '--config', 'missing.ts'])).toEqual({
			code: 1,
			stdout: '',
			stderr: 'Config file not found: <root>/missing.ts\n'
		})
	})

	test('no config in the directory exits 1', () => {
		const empty = realpathSync(
			mkdtempSync(join(tmpdir(), 'hanzio-secrets-empty-'))
		)

		try {
			const result = Bun.spawnSync([process.execPath, bin, 'check'], {
				cwd: empty
			})

			expect(result.exitCode).toBe(1)
			expect(result.stderr.toString()).toBe(
				'No secrets config found: pass --config or add secrets.config.ts.\n'
			)
		} finally {
			rmSync(empty, { recursive: true, force: true })
		}
	})

	test('a malformed config exits 1 with a clean error', async () => {
		writeFileSync(join(root, 'bad.config.mjs'), 'export default { env: [] }')

		const result = await run(['check', '--config', 'bad.config.mjs'])

		expect(result.code).toBe(1)
		expect(result.stdout).toBe('')
		expect(result.stderr).toContain(
			'<root>/bad.config.mjs must default-export a secrets config with a sets array'
		)
	})

	test('check passes for valid config and reports unused keys when --unused is passed', async () => {
		expect(await run(['check'])).toEqual({
			code: 0,
			stderr: '',
			stdout:
				'✅ api/dev: 1 required key(s) valid, 1/2 optional key(s) set (missing: RESEND_API_KEY) (values)\n' +
				'✅ api/prod: 2 required key(s) present, 0/1 optional key(s) set (missing: PORT) (metadata)\n'
		})

		expect(await run(['check', '--env', 'dev', '--unused'])).toEqual({
			code: 0,
			stderr: '',
			stdout:
				'✅ api/dev: 1 required key(s) valid, 1/2 optional key(s) set (missing: RESEND_API_KEY) (values)\n' +
				'ℹ️ Unused Infisical key(s) in project proj-cli/dev: EXTRA_OLD_KEY\n'
		})
	})

	test('--unused says so when every Infisical key is declared', async () => {
		expect(await run(['check', '--env', 'prod', '--unused'])).toEqual({
			code: 0,
			stderr: '',
			stdout:
				'✅ api/prod: 2 required key(s) present, 0/1 optional key(s) set (missing: PORT) (metadata)\n' +
				'ℹ️ No unused Infisical keys\n'
		})
	})

	test('a set with only optional keys reports which are set', async () => {
		writeFileSync(
			join(root, 'optional.config.ts'),
			`import { defineSecretSpec, secret } from ${JSON.stringify(secretsEntry)}

export default {
	environments: ['dev'],
	sets: [
		defineSecretSpec(
			{ PORT: secret.optional(), SENTRY_DSN: secret.optional() },
			{ name: 'web', organizationId: 'org-cli', projectId: 'proj-cli', siteUrl: ${JSON.stringify(siteUrl)} }
		)
	]
}
`
		)

		expect(await run(['check', '--config', 'optional.config.ts'])).toEqual({
			code: 0,
			stderr: '',
			stdout:
				'✅ web/dev: 1/2 optional key(s) set (missing: SENTRY_DSN) (metadata)\n'
		})
	})

	test('--env for an environment no set checks exits 1 and names the known ones', async () => {
		expect(await run(['check', '--env', 'staging'])).toEqual({
			code: 1,
			stdout: '',
			stderr: 'No secret set checks staging. Known environments: dev, prod.\n'
		})
	})

	test('check fails with exit 1 on missing keys or schema failures without leaking values', async () => {
		const prevPort = folderData['proj-cli:dev:/']!.PORT

		folderData['proj-cli:dev:/']!.PORT = 'secret-not-a-number'
		try {
			const result = await run(['check', '--env', 'dev', '--check-values'])

			expect(result.code).toBe(1)
			expect(result.stdout).toBe('')
			expect(result.stderr).toContain('❌ api/dev (project proj-cli):')
			expect(result.stderr).toContain('PORT')
			expect(result.stderr).toContain('1 secret problem(s)')
			expect(result.stderr).not.toContain('secret-not-a-number')
		} finally {
			folderData['proj-cli:dev:/']!.PORT = prevPort!
		}
	})
})

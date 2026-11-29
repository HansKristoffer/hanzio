import { expect, expectTypeOf, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { scriptInput } from '.'

const input = z.object({
	url: z.url().describe("The deploy's MCP URL"),
	query: z.string().default('smoke test'),
	trials: z.number().int().positive().default(3),
	token: z.string().meta({ env: 'SMOKE_TOKEN' })
})

test('scriptInput returns the parsed input for top-level code', async () => {
	const values = await scriptInput(
		{ name: 'smoke', description: 'Smoke test', input },
		['--url', 'https://example.com/mcp', '--trials', '2'],
		{ env: { SMOKE_TOKEN: 'secret' } }
	)
	expect(values).toEqual({
		url: 'https://example.com/mcp',
		query: 'smoke test',
		trials: 2,
		token: 'secret'
	})
	expectTypeOf(values).toEqualTypeOf<{
		url: string
		query: string
		trials: number
		token: string
	}>()
})

// `--help` and bad arguments end the process, so they run in a child script.
const script = path.join(
	mkdtempSync(path.join(tmpdir(), 'hanzio-cli-script-')),
	'greet.ts'
)
writeFileSync(
	script,
	`import { z } from ${JSON.stringify(Bun.resolveSync('zod', import.meta.dir))}
import { scriptInput } from ${JSON.stringify(path.join(import.meta.dir, 'index.ts'))}

const values = await scriptInput({
	name: 'greet',
	description: 'Greet someone',
	examples: ['greet Ada --shout'],
	input: z.object({
		name: z.string().meta({ positional: true }),
		shout: z.boolean()
	})
})
console.log(JSON.stringify(values))
`
)

async function runScript(argv: string[]) {
	const child = Bun.spawn([process.execPath, script, ...argv], {
		stdout: 'pipe',
		stderr: 'pipe'
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited
	])
	return { stdout, stderr, exitCode }
}

test('scriptInput reads process.argv, prints help and exits 0, and exits 2 on bad arguments', async () => {
	const ok = await runScript(['Ada', '--shout'])
	expect(ok).toEqual({
		stdout: '{"name":"Ada","shout":true}\n',
		stderr: '',
		exitCode: 0
	})

	const help = await runScript(['--help'])
	expect(help.exitCode).toBe(0)
	expect(help.stdout).toContain('Usage: greet <name> [options]')
	expect(help.stdout).toContain('Greet someone')
	expect(help.stdout).toContain('greet Ada --shout')
	expect(help.stdout).not.toContain('{"name"')

	const bad = await runScript(['Ada', '--shuot'])
	expect(bad.exitCode).toBe(2)
	expect(bad.stdout).toBe('')
	expect(bad.stderr).toContain('Unknown option --shuot. Did you mean --shout?')
})

// Never called: compile-time checks only.
function _scriptInputTypes() {
	// @ts-expect-error a script needs an input schema
	void scriptInput({ name: 'x' })
	// @ts-expect-error input is a Zod object, not a bare shape
	void scriptInput({ name: 'x', input: { url: z.string() } })
}
void _scriptInputTypes

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { type CliIO, CliError, defineCli, defineCommand } from '.'
import { closest } from './fields'

function io(env: Record<string, string | undefined> = {}) {
	const out = { stdout: '', stderr: '' }
	const streams: CliIO = {
		stdout: { write: (text: string) => (out.stdout += text) },
		stderr: { write: (text: string) => (out.stderr += text) },
		env
	}
	return { out, streams }
}

async function run(
	cli: ReturnType<typeof defineCli>,
	argv: string[],
	env = {}
) {
	const { out, streams } = io(env)
	const code = await cli.run(argv, streams)
	return { code, ...out }
}

const evals = defineCli({
	name: 'evals',
	version: '1.2.3',
	description: 'Run evals',
	commands: {
		run: defineCommand({
			description: 'Run eval suites',
			input: z.object({
				suite: z.string().meta({ positional: true }),
				repeats: z.number().default(1).describe('Runs per case'),
				model: z.array(z.string()).describe('Models to compare'),
				judge: z.boolean().default(true),
				mode: z.enum(['fast', 'full']).optional(),
				region: z.string().optional().meta({ alias: 'r', env: 'EVALS_REGION' }),
				dryRun: z.boolean().optional(),
				json: z.boolean().optional()
			}),
			run: (input) => input
		}),
		check: {
			docs: defineCommand({
				description: 'Check docs',
				input: z.object({
					files: z.array(z.string()).meta({ positional: true })
				}),
				run: ({ files }) => `checked ${files.length}`
			})
		},
		exec: defineCommand({
			description: 'Run a command',
			input: z.object({ verbose: z.boolean().optional() }),
			run: (input, ctx) => ({ ...input, passthrough: ctx.passthrough })
		}),
		prisma: defineCommand({
			raw: true,
			run: (_input, ctx) => ctx.argv.join(' ')
		}),
		fail: defineCommand({
			run: () => {
				throw new CliError('nothing to do', { exitCode: 3 })
			}
		}),
		crash: defineCommand({
			run: () => {
				throw new Error('boom')
			}
		}),
		quiet: defineCommand({
			run: (_input, ctx) => {
				ctx.exitCode = 1
			}
		}),
		heavy: () =>
			Promise.resolve({ default: defineCommand({ run: () => 'loaded' }) }),
		lazy: defineCommand({
			description: 'Loaded on demand',
			load: async () => defineCommand({ run: () => 'lazy' })
		})
	}
})

describe('parsing', () => {
	test('types flags from the Zod shape and applies defaults', async () => {
		const result = await run(evals, [
			'run',
			'smoke',
			'--repeats',
			'3',
			'--model=a',
			'--model',
			'b',
			'--no-judge',
			'--mode',
			'fast',
			'-r',
			'eu',
			'--dry-run',
			'--json'
		])
		expect(result.code).toBe(0)
		expect(JSON.parse(result.stdout)).toEqual({
			suite: 'smoke',
			repeats: 3,
			model: ['a', 'b'],
			judge: false,
			mode: 'fast',
			region: 'eu',
			dryRun: true,
			json: true
		})
	})

	test('missing booleans and arrays read as false and []', async () => {
		const result = await run(evals, ['run', 'smoke', '--json'])
		expect(JSON.parse(result.stdout)).toEqual({
			suite: 'smoke',
			repeats: 1,
			model: [],
			judge: true,
			json: true
		})
	})

	test('reads pipes from their input side', async () => {
		const cli = defineCli({
			name: 'release',
			commands: defineCommand({
				input: z.object({ autoSubmit: z.stringbool().default(true) }),
				run: (input) => input
			})
		})
		const result = await run(cli, ['--auto-submit', 'false'])
		expect(JSON.parse(result.stdout)).toEqual({ autoSubmit: false })
	})

	test('falls back to .meta({ env })', async () => {
		const result = await run(evals, ['run', 'smoke', '--json'], {
			EVALS_REGION: 'us'
		})
		expect(JSON.parse(result.stdout).region).toBe('us')
	})

	test('pretty-prints JSON without --json and strings as-is', async () => {
		expect((await run(evals, ['run', 'smoke'])).stdout).toContain(
			'\n  "suite": "smoke"'
		)
		expect((await run(evals, ['check', 'docs', 'a.md', 'b.md'])).stdout).toBe(
			'checked 2\n'
		)
	})

	test('collects arguments after -- and keeps raw argv for raw commands', async () => {
		const exec = await run(evals, [
			'exec',
			'--verbose',
			'--',
			'bun',
			'test',
			'--watch'
		])
		expect(JSON.parse(exec.stdout)).toEqual({
			verbose: true,
			passthrough: ['bun', 'test', '--watch']
		})
		const prisma = await run(evals, ['prisma', 'migrate', 'dev', '--name', 'x'])
		expect(prisma.stdout).toBe('migrate dev --name x\n')
	})

	test('loads lazy commands', async () => {
		expect((await run(evals, ['heavy'])).stdout).toBe('loaded\n')
		expect((await run(evals, ['lazy'])).stdout).toBe('lazy\n')
	})

	test('accepts negative numbers on numeric flags while keeping -- as passthrough', async () => {
		const cli = defineCli({
			name: 'calc',
			commands: defineCommand({
				input: z.object({
					all: z.boolean().meta({ alias: 'a' }),
					repeats: z
						.number()
						.optional()
						.meta({ alias: ['n', 'g'] }),
					delta: z.array(z.number())
				}),
				run: (input, ctx) => ({ ...input, passthrough: ctx.passthrough })
			})
		})
		expect(
			JSON.parse((await run(cli, ['--repeats', '-5'])).stdout)
		).toMatchObject({ repeats: -5 })
		expect(
			JSON.parse((await run(cli, ['--repeats', '-3.14'])).stdout)
		).toMatchObject({ repeats: -3.14 })
		expect(
			JSON.parse((await run(cli, ['--repeats', '-.5'])).stdout)
		).toMatchObject({ repeats: -0.5 })
		expect(JSON.parse((await run(cli, ['-n', '-5'])).stdout)).toMatchObject({
			repeats: -5
		})
		expect(JSON.parse((await run(cli, ['-g', '-7'])).stdout)).toMatchObject({
			repeats: -7
		})
		expect(JSON.parse((await run(cli, ['-an', '-2'])).stdout)).toMatchObject({
			all: true,
			repeats: -2
		})
		expect(
			JSON.parse((await run(cli, ['--delta', '-1', '--delta', '-2'])).stdout)
		).toMatchObject({ delta: [-1, -2] })
		const pass = await run(cli, ['-n', '-3', '--', '-5', '--flag'])
		expect(JSON.parse(pass.stdout)).toEqual({
			all: false,
			repeats: -3,
			delta: [],
			passthrough: ['-5', '--flag']
		})
	})

	test('negative numbers bind to numeric positionals', async () => {
		const cli = defineCli({
			name: 'calc',
			commands: defineCommand({
				input: z.object({
					a: z.number().meta({ positional: true }),
					b: z.number().optional().meta({ positional: true }),
					scale: z.number().optional()
				}),
				run: (input, ctx) => ({ ...input, passthrough: ctx.passthrough })
			})
		})
		expect(
			JSON.parse((await run(cli, ['-5', '--scale', '-2', '-.5'])).stdout)
		).toEqual({ a: -5, b: -0.5, scale: -2, passthrough: [] })
		expect(JSON.parse((await run(cli, ['3', '--', '-5'])).stdout)).toEqual({
			a: 3,
			passthrough: ['-5']
		})
		expect((await run(cli, ['-x'])).stderr).toContain('Unknown option -x.')

		const text = defineCli({
			name: 'echo',
			commands: defineCommand({
				input: z.object({ word: z.string().meta({ positional: true }) }),
				run: ({ word }) => word
			})
		})
		expect((await run(text, ['-5'])).stderr).toContain('Unknown option -5.')
	})

	test('camelCase keys and aliases become kebab-case flags', async () => {
		const cli = defineCli({
			name: 'kebab',
			commands: defineCommand({
				input: z.object({
					apiURL: z.string().optional(),
					Region: z.string().optional(),
					HTTPServer: z.string().optional(),
					v2Mode: z.boolean().optional().meta({ alias: 'legacyMode' })
				}),
				run: (input) => input
			})
		})
		const argv = [
			'--api-url',
			'a',
			'--region',
			'b',
			'--http-server',
			'c',
			'--legacy-mode'
		]
		expect(JSON.parse((await run(cli, argv)).stdout)).toEqual({
			apiURL: 'a',
			Region: 'b',
			HTTPServer: 'c',
			v2Mode: true
		})
		expect((await run(cli, ['--help'])).stdout).toContain('--v2-mode')
	})

	test('coerces numeric enums and numeric literals and filters reverse-mapping keys', async () => {
		enum Level {
			Down = -1,
			Off = 0,
			High = 2
		}
		const cli = defineCli({
			name: 'num',
			commands: defineCommand({
				input: z.object({
					level: z.enum(Level),
					versionNum: z.literal([1, 2]).optional()
				}),
				run: (input) => input
			})
		})
		expect(
			JSON.parse(
				(await run(cli, ['--level', '-1', '--version-num', '2'])).stdout
			)
		).toEqual({ level: -1, versionNum: 2 })
		const help = (await run(cli, ['--help'])).stdout
		expect(help).toContain('--level <-1|0|2>')
		expect(help).not.toContain('Down')
		expect(help).toContain('--version-num <1|2>')
	})

	test('normalizes boolean env values regardless of case or whitespace', async () => {
		const cli = defineCli({
			name: 'envbool',
			commands: defineCommand({
				input: z.object({
					debug: z.boolean().meta({ env: 'DEBUG' }),
					color: z.boolean().default(true).meta({ env: 'COLOR' })
				}),
				run: (input) => input
			})
		})
		expect(
			JSON.parse((await run(cli, [], { DEBUG: 'TRUE', COLOR: ' 0 ' })).stdout)
		).toEqual({ debug: true, color: false })
		expect(
			JSON.parse((await run(cli, [], { DEBUG: ' 1 ', COLOR: 'False' })).stdout)
		).toEqual({ debug: true, color: false })
	})

	test('does not eagerly invoke .default() / .prefault() factories during field introspection', async () => {
		let defaultCalls = 0
		let prefaultCalls = 0
		const cli = defineCli({
			name: 'lazydef',
			commands: defineCommand({
				input: z.object({
					id: z.string().default(() => {
						defaultCalls++
						return 'gen-id'
					}),
					tag: z.string().prefault(() => {
						prefaultCalls++
						return 'gen-tag'
					})
				}),
				run: (input) => input
			})
		})
		expect(
			JSON.parse((await run(cli, ['--id', 'x', '--tag', 'y'])).stdout)
		).toEqual({ id: 'x', tag: 'y' })
		expect(defaultCalls).toBe(0)
		expect(prefaultCalls).toBe(0)

		expect(JSON.parse((await run(cli, [])).stdout)).toEqual({
			id: 'gen-id',
			tag: 'gen-tag'
		})
		expect(defaultCalls).toBe(1)
		expect(prefaultCalls).toBe(1)

		const help = (await run(cli, ['--help'])).stdout
		expect(help).toContain('(default: "gen-id")')
		expect(help).toContain('(default: "gen-tag")')
		expect(defaultCalls).toBe(2)
		expect(prefaultCalls).toBe(2)
	})

	test('handles recursive z.lazy schemas without overflowing the stack', async () => {
		const cyclic: z.ZodType = z.lazy(() => cyclic)
		const cli = defineCli({
			name: 'rec',
			commands: defineCommand({
				input: z.object({ value: cyclic.optional() }),
				run: () => 'ok'
			})
		})
		expect((await run(cli, ['--help'])).code).toBe(0)
	})
})

describe('usage errors exit 2', () => {
	test('validation names the flag', async () => {
		const result = await run(evals, [
			'run',
			'smoke',
			'--repeats',
			'many',
			'--mode',
			'slow'
		])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain('--repeats: Invalid input: expected number')
		expect(result.stderr).toContain('--mode: Invalid option')
		expect(result.stderr).toContain('Run "evals run --help" for usage.')
	})

	test('missing positional', async () => {
		const result = await run(evals, ['run'])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain('<suite>:')
	})

	test('unknown option and command suggest the closest name', async () => {
		const option = await run(evals, ['run', 'smoke', '--repeat', '2'])
		expect(option.code).toBe(2)
		expect(option.stderr).toContain(
			'Unknown option --repeat. Did you mean --repeats?'
		)
		const negated = await run(evals, ['run', 'smoke', '--no-judg'])
		expect(negated.code).toBe(2)
		expect(negated.stderr).toContain(
			'Unknown option --no-judg. Did you mean --no-judge?'
		)
		const shortApp = defineCli({
			name: 'short',
			commands: defineCommand({
				input: z.object({ as: z.string().optional() }),
				run: () => 'ok'
			})
		})
		const unknownShort = await run(shortApp, ['-x'])
		expect(unknownShort.code).toBe(2)
		expect(unknownShort.stderr).toContain('Unknown option -x.')
		expect(unknownShort.stderr).not.toContain('Did you mean --as?')

		expect(closest('', ['run', 'check'])).toBeUndefined()
		expect(closest('run', ['runner', 'run'])).toBe('run')
		expect(closest('r', ['region', 'repeats'])).toBeUndefined()

		const command = await run(evals, ['chek', 'docs'])
		expect(command.code).toBe(2)
		expect(command.stderr).toContain(
			'Unknown command "chek". Did you mean "check"?'
		)
		const nested = await run(evals, ['check', 'doc'])
		expect(nested.stderr).toContain('Did you mean "check docs"?')
		const builtIn = await run(evals, ['complet'])
		expect(builtIn.stderr).toContain('Did you mean "completion"?')
		const listed = await run(evals, ['zzzzzzzzzzzz'])
		expect(listed.stderr).toContain(', lazy, completion')
	})

	test('unexpected extra positional', async () => {
		const result = await run(evals, ['exec', 'stray'])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain('Unexpected argument "stray"')
	})

	test('no command prints the message and the help, without a hint', async () => {
		const result = await run(evals, [])
		expect(result.code).toBe(2)
		expect(result.stderr).toStartWith(
			'Missing command\n\nevals 1.2.3\nRun evals\n\nUsage: evals <command> [options]'
		)
		expect(result.stderr).toContain('check docs')
		expect(result.stderr).toEndWith(" for a command's options.\n")
		expect(result.stderr).not.toContain('for usage.')
		const nested = await run(evals, ['check'])
		expect(nested.code).toBe(2)
		expect(nested.stderr).toStartWith(
			'Missing command\n\nUsage: evals check <command> [options]'
		)
	})
})

describe('failures', () => {
	test('CliError prints its message without a stack', async () => {
		const result = await run(evals, ['fail'])
		expect(result).toEqual({ code: 3, stdout: '', stderr: 'nothing to do\n' })
	})

	test('other errors exit 1 with a stack', async () => {
		const result = await run(evals, ['crash'])
		expect(result.code).toBe(1)
		expect(result.stderr).toContain('Error: boom\n    at ')
	})

	test('ctx.exitCode fails without a message', async () => {
		expect(await run(evals, ['quiet'])).toEqual({
			code: 1,
			stdout: '',
			stderr: ''
		})
	})
})

describe('help', () => {
	test('lists commands with descriptions, version and completion', async () => {
		const result = await run(evals, ['--help'])
		expect(result.code).toBe(0)
		expect(result.stdout).toContain('evals 1.2.3\nRun evals')
		expect(result.stdout).toMatch(/run\s+Run eval suites/)
		expect(result.stdout).toMatch(/check docs\s+Check docs/)
		expect(result.stdout).toMatch(/lazy\s+Loaded on demand/)
		expect(result.stdout).toContain('completion <bash|zsh>')
		expect((await run(evals, ['--version'])).stdout).toBe('1.2.3\n')
	})

	test('per-command usage shows types, defaults and enum values', async () => {
		const result = await run(evals, ['run', '--help'])
		expect(result.code).toBe(0)
		expect(result.stdout).toContain('Usage: evals run <suite> [options]')
		expect(result.stdout).toMatch(
			/--repeats <number>\s+Runs per case \(default: 1\)/
		)
		expect(result.stdout).toContain('--model <string>...')
		expect(result.stdout).toContain('--[no-]judge')
		expect(result.stdout).toContain('--mode <fast|full>')
		expect(result.stdout).toMatch(
			/-r, --region <string>\s+\[env: EVALS_REGION\]/
		)
		expect(result.stdout).toContain('--dry-run')
	})

	test('group help lists its subcommands', async () => {
		const result = await run(evals, ['check', '-h'])
		expect(result.stdout).toContain('Usage: evals check <command> [options]')
		expect(result.stdout).toContain('docs')
	})

	test('subcommands do not inherit root description, while lazy wrappers keep theirs', async () => {
		const plain = await run(evals, ['quiet', '--help'])
		expect(plain.code).toBe(0)
		expect(plain.stdout).not.toContain('Run evals')

		const lazyHelp = await run(evals, ['lazy', '--help'])
		expect(lazyHelp.code).toBe(0)
		expect(lazyHelp.stdout).toContain('Loaded on demand')

		const withUsage = defineCli({
			name: 'tool',
			description: 'Root desc',
			commands: {
				wrapped: defineCommand({
					description: 'Outer desc',
					usage: '[target]',
					load: async () => defineCommand({ run: () => 'ok' })
				}),
				overridden: defineCommand({
					description: 'Outer desc',
					load: async () =>
						defineCommand({
							description: 'Inner desc',
							run: () => 'ok'
						})
				})
			}
		})
		const wrappedHelp = (await run(withUsage, ['wrapped', '--help'])).stdout
		expect(wrappedHelp).toContain('Usage: tool wrapped [target]')
		expect(wrappedHelp).toContain('Outer desc')
		const overriddenHelp = (await run(withUsage, ['overridden', '--help']))
			.stdout
		expect(overriddenHelp).toContain('Inner desc')
		expect(overriddenHelp).not.toContain('Outer desc')
	})

	test('--help before a raw command shows help, after it forwards to raw', async () => {
		const before = await run(evals, ['--help', 'prisma'])
		expect(before.code).toBe(0)
		expect(before.stdout).toContain('Usage: evals prisma [options]')

		const after = await run(evals, ['prisma', '--help'])
		expect(after.code).toBe(0)
		expect(after.stdout).toBe('--help\n')
	})

	test('completion --help and --help completion print completion help', async () => {
		const after = await run(evals, ['completion', '--help'])
		expect(after.code).toBe(0)
		expect(after.stdout).toContain('Usage: evals completion <bash|zsh>')
		expect(after.stderr).toBe('')

		const before = await run(evals, ['--help', 'completion'])
		expect(before.code).toBe(0)
		expect(before.stdout).toContain('Usage: evals completion <bash|zsh>')
	})

	test('formats optional array positionals and bigint defaults safely', async () => {
		const cli = defineCli({
			name: 'fmt',
			commands: defineCommand({
				input: z.object({
					files: z.array(z.string()).optional().meta({ positional: true }),
					count: z.bigint().default(10n).describe('Item count')
				}),
				run: () => 'ok'
			})
		})
		const help = (await run(cli, ['--help'])).stdout
		expect(help).toContain('Usage: fmt [files...] [options]')
		expect(help).toContain('(default: 10n)')
	})
})

describe('globals, context and guard', () => {
	const calls: unknown[] = []
	const app = defineCli({
		name: 'app',
		globals: z.object({
			as: z.string().optional(),
			allowProduction: z.boolean().optional(),
			json: z.boolean().optional()
		}),
		context: async (globals) => ({
			user: globals.as ?? 'me',
			production: true
		}),
		guard: ({ path, globals, context }) => {
			calls.push(path)
			if (context.production && !globals.allowProduction)
				throw new CliError('Refusing production without --allow-production')
		},
		commands: {
			deal: {
				list: defineCommand({
					input: z.object({ limit: z.number().default(10) }),
					run: (input, ctx: { context: { user: string } }) => ({
						user: ctx.context.user,
						limit: input.limit
					}),
					output: (result, ctx) => {
						ctx.stdout.write(`${result.user}:${result.limit}\n`)
					}
				})
			}
		}
	})

	test('accepts globals before and after the command', async () => {
		const before = await run(app, [
			'--as',
			'ann',
			'--allow-production',
			'deal',
			'list'
		])
		expect(before).toEqual({ code: 0, stdout: 'ann:10\n', stderr: '' })
		const after = await run(app, [
			'deal',
			'list',
			'--limit',
			'2',
			'--as=bob',
			'--allow-production'
		])
		expect(after.stdout).toBe('bob:2\n')
		expect(calls).toEqual([
			['deal', 'list'],
			['deal', 'list']
		])
	})

	test('the guard refuses a command', async () => {
		expect(await run(app, ['deal', 'list'])).toEqual({
			code: 1,
			stdout: '',
			stderr: 'Refusing production without --allow-production\n'
		})
	})

	test('--json errors are JSON', async () => {
		const result = await run(app, ['deal', 'list', '--json'])
		expect(JSON.parse(result.stderr)).toEqual({
			error: 'Refusing production without --allow-production'
		})
	})

	test('--json usage errors are JSON too', async () => {
		const missing = await run(app, ['--json'])
		expect(missing).toEqual({
			code: 2,
			stdout: '',
			stderr: '{"error":"Missing command"}\n'
		})
		const unknown = await run(app, ['--json', 'deal', 'nope'])
		expect(unknown.code).toBe(2)
		expect(JSON.parse(unknown.stderr).error).toStartWith(
			'Unknown command "deal nope".'
		)
		const invalid = await run(app, ['deal', 'list', '--limit', 'x', '--json'])
		expect(JSON.parse(invalid.stderr).error).toStartWith('--limit: ')
		// A command's own json flag counts, --no-json turns it off, and `--` ends it.
		const own = await run(evals, ['run', '--json'])
		expect(JSON.parse(own.stderr).error).toStartWith('<suite>: ')
		expect((await run(app, ['--json', '--no-json'])).stderr).toStartWith(
			'Missing command\n\n'
		)
		const passthrough = await run(app, [
			'deal',
			'list',
			'--limit',
			'x',
			'--',
			'--json'
		])
		expect(passthrough.stderr).toStartWith('--limit: ')
	})

	test('help shows global options', async () => {
		const result = await run(app, ['deal', 'list', '--help'])
		expect(result.stdout).toMatch(/Global options:\n\s+--as <string>/)
	})
})

describe('flag declarations fail clearly', () => {
	const single = (input: z.ZodObject, globals?: z.ZodObject) =>
		defineCli({
			name: 'tool',
			version: '1.0.0',
			globals,
			commands: defineCommand({ input, run: () => 'ok' })
		})
	const failure = async (cli: ReturnType<typeof defineCli>) => {
		const result = await run(cli, [])
		expect(result.code).toBe(1)
		return result.stderr
	}

	test('an alias may not start with a dash', async () => {
		const cli = single(
			z.object({ region: z.string().optional().meta({ alias: '-r' }) })
		)
		expect(await failure(cli)).toContain(
			'hanzio/cli: alias "-r" of "region" must not start with a dash'
		)
	})

	test('two fields may not share a name', async () => {
		const shared = single(
			z.object({
				region: z.string().optional().meta({ alias: 'r' }),
				repeats: z.number().optional().meta({ alias: 'r' })
			})
		)
		expect(await failure(shared)).toContain(
			'hanzio/cli: -r is declared by both "region" and "repeats"'
		)
		const acrossGlobals = single(
			z.object({ repeats: z.number().optional().meta({ alias: 'o' }) }),
			z.object({ org: z.string().optional().meta({ alias: 'o' }) })
		)
		expect(await failure(acrossGlobals)).toContain(
			'hanzio/cli: -o is declared by both "org" and "repeats"'
		)
		const long = single(
			z.object({
				regionName: z.string().optional(),
				region: z.string().optional().meta({ alias: 'region-name' })
			})
		)
		expect(await failure(long)).toContain(
			'hanzio/cli: --region-name is declared by both "regionName" and "region"'
		)
	})

	test('-h, --help and a root --version are reserved', async () => {
		expect(
			await failure(
				single(z.object({ host: z.string().optional().meta({ alias: 'h' }) }))
			)
		).toContain('hanzio/cli: -h is reserved for --help')
		expect(
			await failure(single(z.object({ help: z.boolean().optional() })))
		).toContain('hanzio/cli: --help is reserved; rename "help"')
		expect(
			await failure(single(z.object({ version: z.string().optional() })))
		).toContain(
			'hanzio/cli: --version is reserved by defineCli({ version }); rename "version"'
		)
		// Without defineCli({ version }), or on a subcommand, --version is free.
		const free = defineCli({
			name: 'tool',
			version: '1.0.0',
			commands: {
				bump: defineCommand({
					input: z.object({ version: z.string() }),
					run: ({ version }) => version
				})
			}
		})
		expect((await run(free, ['bump', '--version', '2.0.0'])).stdout).toBe(
			'2.0.0\n'
		)
	})
})

describe('single-command CLI', () => {
	const greet = defineCli({
		name: 'greet',
		version: '0.1.0',
		commands: defineCommand({
			description: 'Say hello',
			input: z.object({ name: z.string().meta({ positional: true }) }),
			run: ({ name }) => `hello ${name}`
		})
	})

	test('runs without a command name', async () => {
		expect((await run(greet, ['ann'])).stdout).toBe('hello ann\n')
		expect((await run(greet, ['--version'])).stdout).toBe('0.1.0\n')
		expect((await run(greet, ['-v'])).stdout).toBe('0.1.0\n')
		expect((await run(greet, ['--help'])).stdout).toContain(
			'Usage: greet <name> [options]\n\nSay hello'
		)
	})

	test('respects alias "v" instead of printing version', async () => {
		const cli = defineCli({
			name: 'tool',
			version: '0.1.0',
			commands: defineCommand({
				input: z.object({ verbose: z.boolean().meta({ alias: 'v' }) }),
				run: (input) => input
			})
		})
		expect(JSON.parse((await run(cli, ['-v'])).stdout)).toEqual({
			verbose: true
		})
		expect((await run(cli, ['--version'])).stdout).toBe('0.1.0\n')
	})

	test('slices leading positional globals before command positionals', async () => {
		const cli = defineCli({
			name: 'run-mod',
			globals: z.object({
				module: z.string().meta({ positional: true })
			}),
			commands: defineCommand({
				input: z.object({
					files: z.array(z.string()).meta({ positional: true })
				}),
				run: (input, ctx) => ({
					module: ctx.globals.module,
					files: input.files
				})
			})
		})
		expect(
			JSON.parse((await run(cli, ['./app.ts', 'a.ts', 'b.ts'])).stdout)
		).toEqual({
			module: './app.ts',
			files: ['a.ts', 'b.ts']
		})
	})
})

test('completion prints a bash script for the command tree', async () => {
	const bash = await run(evals, ['completion', 'bash'])
	expect(bash.code).toBe(0)
	expect(bash.stdout).toContain('complete -F _evals_completion evals')
	expect(bash.stdout).toContain('"check docs"|"check docs "*) opts="--help" ;;')
	expect(bash.stdout).toContain(
		'"completion"|"completion "*) opts="bash zsh --help" ;;'
	)
	expect(bash.stdout).toMatch(
		/"run"\|"run "\*\) opts="--repeats --model --judge --no-judge/
	)
	const zsh = await run(evals, ['completion', 'zsh'])
	expect(zsh.stdout).toStartWith(
		'autoload -U +X bashcompinit && bashcompinit\n'
	)
	expect((await run(evals, ['completion', 'fish'])).code).toBe(2)
})

test('completion includes aliases, boolean negations, global flags on raw commands, and loads siblings concurrently', async () => {
	const order: string[] = []
	let releaseFirst: (() => void) | undefined
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve
	})
	const cli = defineCli({
		name: 'tool',
		globals: z.object({
			org: z.string().optional().meta({ alias: 'tenant' }),
			verbose: z.boolean().optional().meta({ alias: 'loud' })
		}),
		commands: {
			raw: defineCommand({ raw: true, run: () => undefined }),
			a: async () => {
				order.push('a-start')
				await firstGate
				order.push('a-end')
				return defineCommand({
					input: z.object({
						judge: z.boolean().default(true).meta({ alias: 'eval' }),
						noWatch: z.boolean()
					}),
					run: () => undefined
				})
			},
			b: async () => {
				order.push('b-start')
				releaseFirst?.()
				return defineCommand({ run: () => undefined })
			}
		}
	})
	const bash = await run(cli, ['completion', 'bash'])
	expect(bash.code).toBe(0)
	// b started before a finished -> sibling lazy commands loaded concurrently.
	expect(order.indexOf('b-start')).toBeLessThan(order.indexOf('a-end'))
	expect(bash.stdout).toContain(
		'"raw"|"raw "*) opts="--org --tenant --verbose --loud --no-verbose --no-loud" ;;'
	)
	expect(bash.stdout).toContain(
		'"a"|"a "*) opts="--judge --eval --no-judge --no-eval --no-watch --org --tenant --verbose --loud --no-verbose --no-loud --help" ;;'
	)
})

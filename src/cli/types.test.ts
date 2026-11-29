import { expect, expectTypeOf, test } from 'bun:test'
import { z } from 'zod'
import {
	CliError,
	type CliIO,
	CliUsageError,
	type Command,
	type CommandContext,
	type LazyCommand,
	defineCli,
	defineCommand
} from '.'

test('run and output infer from the input schema and the return value', () => {
	const _typeCheck = () => {
		defineCommand({
			input: z.object({
				suite: z.string().meta({ positional: true }),
				repeats: z.number().default(1),
				mode: z.enum(['fast', 'full']).optional(),
				model: z.array(z.string()),
				json: z.boolean().optional()
			}),
			run: (input) => {
				expectTypeOf(input).toEqualTypeOf<{
					suite: string
					repeats: number
					mode?: 'fast' | 'full' | undefined
					model: string[]
					json?: boolean | undefined
				}>()
				// @ts-expect-error not in the schema
				void input.verbose
				return { count: input.repeats }
			},
			output: (result) => {
				expectTypeOf(result).toEqualTypeOf<{ count: number }>()
			}
		})
		defineCommand({
			run: async () => ({ items: [1, 2] }),
			output: (result) => {
				expectTypeOf(result).toEqualTypeOf<{ items: number[] }>()
			}
		})
		defineCommand({
			run: (input) => {
				expectTypeOf(input).toEqualTypeOf<Record<string, never>>()
			}
		})
		defineCommand({
			raw: true,
			run: async (_input, ctx) => {
				expectTypeOf(ctx.argv).toEqualTypeOf<readonly string[]>()
				return { count: ctx.argv.length }
			},
			output: (result) => {
				expectTypeOf(result).toEqualTypeOf<{ count: number }>()
			}
		})
		const input = z.object({ a: z.string() })
		const load = async () => defineCommand({ run: () => 'ok' })
		// @ts-expect-error raw commands cannot declare input
		defineCommand({ raw: true, input, run: () => {} })
		// @ts-expect-error raw commands cannot set strict
		defineCommand({ raw: true, strict: false, run: () => {} })
		// @ts-expect-error lazy commands cannot declare run
		defineCommand({ load, run: () => 'bad' })
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

test('context and globals flow from defineCli to guard and commands', () => {
	type Ctx = { user: string }
	type Globals = { as?: string | undefined; org: string }
	const _typeCheck = () => {
		const whoami = defineCommand({
			run: (_input, ctx: CommandContext<Ctx>) => ctx.context.user
		})
		const scoped = defineCommand({
			run: (_input, ctx: CommandContext<Ctx, Globals>) => {
				expectTypeOf(ctx.globals).toEqualTypeOf<Globals>()
				return `${ctx.context.user}@${ctx.globals.org}`
			}
		})
		defineCli({
			name: 'app',
			globals: z.object({ as: z.string().optional() }),
			context: async (globals) => {
				expectTypeOf(globals).toEqualTypeOf<{ as?: string | undefined }>()
				return { user: globals.as ?? 'me', role: 'admin' as const }
			},
			guard: ({ context, globals }) => {
				expectTypeOf(context).toEqualTypeOf<{ user: string; role: 'admin' }>()
				expectTypeOf(globals).toEqualTypeOf<{ as?: string | undefined }>()
			},
			commands: { whoami, nested: { whoami } }
		})
		defineCli({
			name: 'app',
			globals: z.object({
				as: z.string().optional(),
				org: z.string(),
				extra: z.boolean().optional()
			}),
			context: (globals) => ({ user: globals.as ?? 'me' }),
			commands: { scoped, nested: { scoped } }
		})
		defineCli({
			name: 'app',
			globals: z.object({ as: z.string().optional() }),
			context: () => ({ user: 'me' }),
			// @ts-expect-error scoped requires globals.org
			commands: { scoped }
		})
		defineCli({
			name: 'app',
			context: () => ({ user: 'me' }),
			// @ts-expect-error scoped requires globals.org when globals is omitted
			commands: { scoped }
		})
		defineCli({
			name: 'app',
			context: () => ({ id: 1 }),
			// @ts-expect-error whoami needs a context with `user`
			commands: { whoami }
		})
		defineCli({
			name: 'app',
			// @ts-expect-error strings are not commands
			commands: { whoami: 'whoami' }
		})
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

test('context is the only inference site for the context type', () => {
	type Ctx = { user: string }
	const _typeCheck = () => {
		const whoami = defineCommand({
			run: (_input, ctx: CommandContext<Ctx>) => ctx.context.user
		})
		// Commands and an annotated guard don't widen or narrow what context returns.
		defineCli({
			name: 'app',
			globals: z.object({ as: z.string().optional() }),
			context: (globals) => ({ user: globals.as ?? 'me', admin: true }),
			guard: ({ context }: { context: { admin: boolean } }) => {
				expectTypeOf(context).toEqualTypeOf<{ admin: boolean }>()
			},
			unknownCommand: () => whoami,
			commands: { whoami }
		})
		defineCli({
			name: 'app',
			context: async () => ({ user: 'me', admin: true }),
			guard: ({ context }) => {
				expectTypeOf(context).toEqualTypeOf<{ user: string; admin: boolean }>()
			},
			commands: { whoami }
		})
		// Without context, it is undefined.
		defineCli({
			name: 'app',
			guard: ({ context }) => {
				expectTypeOf(context).toEqualTypeOf<undefined>()
			},
			commands: { plain: defineCommand({ run: () => 'ok' }) }
		})
		defineCli({
			name: 'app',
			context: () => ({ id: 1 }),
			// @ts-expect-error unknownCommand returns a command that needs `user`
			unknownCommand: () => whoami,
			commands: {}
		})
		defineCli({
			name: 'app',
			context: () => ({ id: 1 }),
			// @ts-expect-error the guard expects a context with `user`
			guard: ({ context }: { context: Ctx }) => context.user,
			commands: {}
		})
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

test('a command that needs context requires defineCli({ context })', () => {
	const _typeCheck = () => {
		const whoami = defineCommand({
			run: (_input, ctx: CommandContext<{ user: string }>) => ctx.context.user
		})
		// @ts-expect-error context is missing
		defineCli({ name: 'app', commands: { whoami } })
		defineCli({
			name: 'app',
			commands: { plain: defineCommand({ run: () => 'ok' }) }
		})
		defineCommand({
			// @ts-expect-error aliases are strings
			input: z.object({ region: z.string().meta({ alias: 1 }) }),
			run: () => {}
		})
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

test('single-command CLI, lazy commands, variance, onError and exactOptionalPropertyTypes', () => {
	const _typeCheck = () => {
		type Ctx = { user: string }
		type WideCtx = { user: string; role: 'admin' }
		type Globals = { org: string }
		type WideGlobals = { org: string; debug?: boolean | undefined }

		// Variance: CommandContext is covariant, Command is contravariant
		const narrowContextCheck = (ctx: CommandContext<WideCtx, WideGlobals>) => {
			const base: CommandContext<Ctx, Globals> = ctx
			return base
		}
		const narrowCommandCheck = (cmd: Command<Ctx, Globals>) => {
			const wide: Command<WideCtx, WideGlobals> = cmd
			return wide
		}
		void narrowContextCheck
		void narrowCommandCheck

		// Single-command CLI with typed globals and context
		const single = defineCli({
			name: 'single',
			globals: z.object({ org: z.string() }),
			context: (globals) => ({ user: globals.org }),
			commands: defineCommand({
				input: z.object({ target: z.string().meta({ positional: true }) }),
				run: (input, ctx: CommandContext<Ctx, Globals>) => {
					expectTypeOf(input).toEqualTypeOf<{ target: string }>()
					expectTypeOf(ctx.globals).toEqualTypeOf<Globals>()
					return `${ctx.context.user}:${ctx.globals.org}:${input.target}`
				}
			})
		})

		// Readonly env in CliIO
		const readonlyEnv: Readonly<Record<string, string | undefined>> = {
			ORG: 'acme'
		}
		const io: CliIO = {
			stdout: undefined,
			stderr: undefined,
			env: readonlyEnv
		}
		void single.run(['prod'], io)

		// LazyCommand with readonly default module
		const mod = {
			default: defineCommand({
				run: (_input, ctx: CommandContext<Ctx, Globals>) =>
					`${ctx.context.user}@${ctx.globals.org}`
			})
		} as const
		const lazy: LazyCommand<Ctx, Globals> = async () => mod
		const wrapped = defineCommand({
			description: 'Lazy command',
			usage: undefined,
			load: lazy
		})
		const badLazy: LazyCommand<Ctx, { missing: number }> = async () =>
			defineCommand({
				run: (_input, ctx: CommandContext<Ctx, { missing: number }>) =>
					ctx.globals.missing
			})

		// CliError, onError, GlobalMeta, and explicit undefined under exactOptionalPropertyTypes
		const err = new CliError('boom', { exitCode: undefined, cause: undefined })
		void err
		const schema = z.object({
			region: z.string().meta({
				positional: undefined,
				alias: ['r', 'reg'] as const,
				env: ['REGION'] as const
			})
		})
		void schema

		defineCli({
			name: 'full',
			version: undefined,
			description: undefined,
			globals: z.object({ org: z.string() }),
			context: () => ({ user: 'ada', role: 'admin' as const }),
			guard: undefined,
			defaultCommand: undefined,
			unknownCommand: undefined,
			help: undefined,
			commands: { lazy, wrapped },
			onError: (error, errorIo) => {
				expectTypeOf(errorIo.env).toEqualTypeOf<
					Readonly<Record<string, string | undefined>>
				>()
				expectTypeOf(errorIo.json).toEqualTypeOf<boolean>()
				if (error instanceof CliUsageError) {
					expectTypeOf(error.help).toEqualTypeOf<string>()
					return 2
				}
				return errorIo.print()
			}
		})

		defineCli({
			name: 'bad-lazy',
			globals: z.object({ org: z.string() }),
			context: () => ({ user: 'ada' }),
			// @ts-expect-error badLazy requires globals.missing
			commands: { badLazy }
		})
	}
	expect(_typeCheck).toBeInstanceOf(Function)
})

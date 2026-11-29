import { parseArgs } from 'node:util'
import type { z } from 'zod'
import {
	closest,
	type Field,
	fieldHelp,
	fieldLabel,
	fieldsOf,
	optionName,
	readFields,
	UsageError
} from './fields'

declare module 'zod' {
	interface GlobalMeta {
		/** hanzio/cli: read this key from positional arguments, in key order. */
		positional?: boolean | undefined
		/**
		 * hanzio/cli: other names for the flag: one letter for `-r`, longer for
		 * `--region-name`.
		 */
		alias?: string | readonly string[] | undefined
		/**
		 * hanzio/cli: environment variables read in order when the flag is
		 * missing. Blank values count as unset.
		 */
		env?: string | readonly string[] | undefined
	}
}

const commandKey: unique symbol = Symbol.for('hanzio/cli/command')
const NEGATIVE_NUMBER = /^-(?:\d+\.?\d*|\.\d+)$/

/**
 * An expected failure: the CLI prints the message without a stack trace and
 * exits with `exitCode` (default 1).
 */
export class CliError extends Error {
	readonly exitCode: number

	constructor(
		message: string,
		options?: { exitCode?: number | undefined; cause?: unknown } | undefined
	) {
		super(
			message,
			options?.cause === undefined ? undefined : { cause: options.cause }
		)
		this.name = 'CliError'
		this.exitCode = options?.exitCode ?? 1
	}
}

export type CliWriter = { write(text: string): unknown }

/** Where `cli.run()` writes and reads env fallbacks; defaults to `process`. */
export type CliIO = {
	stdout?: CliWriter | undefined
	stderr?: CliWriter | undefined
	env?: Readonly<Record<string, string | undefined>> | undefined
}

/**
 * Bad arguments, passed to `defineCli({ onError })`. `help` is the help of
 * the group or command the arguments were for, ending in a newline.
 */
export class CliUsageError extends CliError {
	readonly kind: 'missing-command' | 'unknown-command' | 'invalid-arguments'
	readonly path: readonly string[]
	readonly help: string

	constructor(
		message: string,
		details: Pick<CliUsageError, 'kind' | 'path' | 'help'>
	) {
		super(message, { exitCode: 2 })
		this.name = 'CliUsageError'
		this.kind = details.kind
		this.path = details.path
		this.help = details.help
	}
}

/** What `defineCli({ onError })` gets besides the error. */
export type CliErrorIO = {
	readonly stdout: CliWriter
	readonly stderr: CliWriter
	readonly env: Readonly<Record<string, string | undefined>>
	readonly json: boolean
	/** Prints the error the default way and returns its exit code. */
	print(): number
}

export interface CommandContext<
	out C = unknown,
	out G = Record<string, unknown>
> {
	/** What `defineCli({ context })` returned. */
	readonly context: C
	/** The validated `defineCli({ globals })` values. */
	readonly globals: G
	/** Command names from the root, e.g. `['deal', 'list']`. */
	readonly path: readonly string[]
	/** Every argument after the command names, unparsed. */
	readonly argv: readonly string[]
	/** Arguments after `--`. */
	readonly passthrough: readonly string[]
	/** `--json` was passed (as a global or a command option). */
	readonly json: boolean
	readonly stdout: CliWriter
	readonly stderr: CliWriter
	readonly env: Readonly<Record<string, string | undefined>>
	/** Set to exit non-zero without printing an error. */
	exitCode: number
}

export interface Command<in C = unknown, in G = Record<string, unknown>> {
	readonly [commandKey]: true
	readonly description?: string | undefined
	readonly usage?: string | undefined
	readonly examples?: readonly string[] | undefined
	readonly input?: AnyObject | undefined
	readonly raw?: boolean | undefined
	readonly strict?: boolean | undefined
	readonly run?:
		| ((input: never, ctx: CommandContext<C, G>) => unknown)
		| undefined
	readonly output?:
		| ((result: never, ctx: CommandContext<C, G>) => unknown)
		| undefined
	readonly load?: LazyCommand<C, G> | undefined
}

/** `() => import('./commands/heavy')`: loaded only when the command runs. */
export type LazyCommand<
	C = unknown,
	G = Record<string, unknown>
> = () => Promise<Command<C, G> | { readonly default: Command<C, G> }>

export interface CommandGroup<in C = unknown, in G = Record<string, unknown>> {
	readonly [name: string]: CommandNode<C, G>
}

export type CommandNode<C = unknown, G = Record<string, unknown>> =
	| Command<C, G>
	| LazyCommand<C, G>
	| CommandGroup<C, G>

type AnyObject = z.ZodObject<z.core.$ZodShape, z.core.$ZodObjectConfig>
type EmptyObject = z.ZodObject<Record<never, never>>

type LoadedCommand = Command & {
	readonly run: NonNullable<Command['run']>
}

export type Cli = {
	readonly name: string
	/** Runs the CLI and resolves to its exit code: 0 ok, 1 failure, 2 usage error. */
	run(argv?: readonly string[], io?: CliIO): Promise<number>
}

/**
 * `context` is the only place `C` is inferred from: commands, `guard` and
 * `unknownCommand` are checked against it, and without `context` it is
 * `undefined`.
 */
export type CliConfig<G extends AnyObject, C> = {
	name: string
	version?: string | undefined
	description?: string | undefined
	/** Options accepted before or after any command, e.g. `--org`. */
	globals?: G | undefined
	/** Runs before every command; throw a `CliError` to refuse it. */
	guard?:
		| ((call: {
				path: readonly string[]
				input: Record<string, unknown>
				globals: z.output<G>
				context: NoInfer<C>
		  }) => unknown)
		| undefined
	/** A command (single-command CLI) or nested groups of commands. */
	commands: CommandNode<NoInfer<C>, z.output<G>>
	/**
	 * The root command to run when no command name is given, or when the first
	 * argument is a flag that isn't a global. A function reads it from `env`.
	 */
	defaultCommand?:
		| string
		| ((
				env: Readonly<Record<string, string | undefined>>
		  ) => string | undefined)
		| undefined
	/** Resolves a command name the group doesn't have, e.g. from config. */
	unknownCommand?:
		| ((
				name: string,
				path: readonly string[]
		  ) =>
				| CommandNode<NoInfer<C>, z.output<G>>
				| undefined
				| Promise<CommandNode<NoInfer<C>, z.output<G>> | undefined>)
		| undefined
	/** Rewrites a help screen; `path` is `[]` for the root. */
	help?:
		| ((
				text: string,
				info: { path: readonly string[] }
		  ) => string | Promise<string>)
		| undefined
	/**
	 * Handles every error, usage errors included (`CliUsageError`). Return the
	 * exit code, or `undefined` for `io.print()`.
	 */
	onError?:
		| ((
				error: unknown,
				io: CliErrorIO
		  ) => number | undefined | Promise<number | undefined>)
		| undefined
	/** Builds the `ctx.context` every command receives, after parsing. */
	context?: ContextFunction<G, C> | undefined
}

type ContextFunction<G extends AnyObject, C> = (
	globals: z.output<G>
) => C | Promise<C>

/**
 * A command. `input` is a Zod object whose keys become `--kebab-case` flags,
 * or positionals with `.meta({ positional: true })`. `run`'s return value is
 * printed by `output` (default: strings as-is, anything else as JSON).
 */
export function defineCommand<
	S extends AnyObject = EmptyObject,
	R = unknown,
	C = unknown,
	G = Record<string, unknown>
>(definition: {
	/** The first line is the summary in command lists; help shows it all. */
	description?: string | undefined
	/** Replaces the generated arguments in usage lines, e.g. `'[name...] [--all]'`. */
	usage?: string | undefined
	/** Command lines shown under "Examples:" in the command's help. */
	examples?: readonly string[] | undefined
	input?: S | undefined
	/** `false` ignores unknown flags and extra positionals. */
	strict?: boolean | undefined
	raw?: never
	load?: never
	run: (input: z.output<S>, ctx: CommandContext<C, G>) => R
	output?:
		| ((result: Awaited<R>, ctx: CommandContext<C, G>) => unknown)
		| undefined
}): Command<C, G>
/** A command that skips parsing: everything after its name is in `ctx.argv`. */
export function defineCommand<
	R = unknown,
	C = unknown,
	G = Record<string, unknown>
>(definition: {
	description?: string | undefined
	usage?: string | undefined
	input?: never
	strict?: never
	load?: never
	raw: true
	run: (input: Record<string, never>, ctx: CommandContext<C, G>) => R
	output?:
		| ((result: Awaited<R>, ctx: CommandContext<C, G>) => unknown)
		| undefined
}): Command<C, G>
/** A lazy command whose description shows in help before it loads. */
export function defineCommand<
	C = unknown,
	G = Record<string, unknown>
>(definition: {
	description?: string | undefined
	usage?: string | undefined
	load: LazyCommand<C, G>
}): Command<C, G>
export function defineCommand(definition: object): Command {
	return { ...definition, [commandKey]: true }
}

const isCommand = (node: unknown): node is Command =>
	typeof node === 'object' && node !== null && commandKey in node

async function loadCommand(
	node: Command | LazyCommand
): Promise<LoadedCommand> {
	if (typeof node !== 'function' && !node.load) {
		if (typeof node.run !== 'function')
			throw new Error('hanzio/cli: command is missing a run function')
		return node as LoadedCommand
	}
	const loaded = await (typeof node === 'function' ? node() : node.load?.())
	const command = isCommand(loaded) ? loaded : loaded?.default
	if (!isCommand(command))
		throw new Error(
			'hanzio/cli: a lazy command must resolve to defineCommand() or a module that default-exports one'
		)
	const resolved = await loadCommand(command)
	if (typeof node === 'function') return resolved
	const description = resolved.description ?? node.description
	const usage = resolved.usage ?? node.usage
	if (description === resolved.description && usage === resolved.usage)
		return resolved
	return {
		...resolved,
		...(description !== undefined ? { description } : {}),
		...(usage !== undefined ? { usage } : {})
	}
}

function firstLine(text: string | undefined): string | undefined {
	if (text === undefined) return undefined
	const nl = text.indexOf('\n')
	return nl < 0 ? text : text.slice(0, nl)
}

/** Leaf commands under a group as help rows, without loading lazy ones. */
function listCommands(
	group: CommandGroup,
	prefix = '',
	rows: [string, string | undefined][] = []
): [string, string | undefined][] {
	for (const [name, node] of Object.entries(group)) {
		const full = prefix ? `${prefix} ${name}` : name
		if (typeof node !== 'function' && !isCommand(node)) {
			listCommands(node, full, rows)
			continue
		}
		const command = typeof node === 'function' ? undefined : node
		const label = command?.usage ? `${full} ${command.usage}` : full
		rows.push([label, firstLine(command?.description)])
	}
	return rows
}

function table(rows: [string, string | undefined][]): string {
	let width = 0
	for (const [left] of rows) {
		if (left.length > width) width = left.length
	}
	let result = ''
	for (let i = 0; i < rows.length; i++) {
		const [left, right] = rows[i] as [string, string | undefined]
		const line = right
			? `  ${left.padEnd(width)}  ${right}`.trimEnd()
			: `  ${left}`.trimEnd()
		result += i === 0 ? line : `\n${line}`
	}
	return result
}

const optionRows = (fields: Field[]): [string, string][] =>
	fields.map((field) => [fieldLabel(field), fieldHelp(field)])

const helpRow: [string, string] = ['-h, --help', 'Show help']

const longNames = (field: Field) => [
	`--${field.flag}`,
	...field.aliases.map((alias) => `--${alias}`)
]

const shortNames = (field: Field) =>
	field.alias ? [field.alias, ...field.shortAliases] : []

const isFlag = (token: string) => token.startsWith('-') && token !== '-'
const isHelp = (token: string) => token === '--help' || token === '-h'

function takesNextValue(
	token: string,
	valueLongs: ReadonlySet<string>,
	shorts: ReadonlyMap<string, Field>
): boolean {
	if (token.startsWith('--')) {
		return !token.includes('=') && valueLongs.has(token)
	}
	if (token.startsWith('-') && token.length > 1) {
		for (let j = 1; j < token.length; j++) {
			const field = shorts.get(token[j] as string)
			if (!field) return false
			if (field.kind === 'boolean') continue
			if (field.optionalValue) {
				if (token[j + 1] === '=') return false
				continue
			}
			return j === token.length - 1
		}
	}
	return false
}

function hasFlagToken(
	args: readonly string[],
	predicate: (token: string) => boolean,
	valueLongs: ReadonlySet<string>,
	shorts: ReadonlyMap<string, Field>
): boolean {
	for (let i = 0; i < args.length; i++) {
		const token = args[i] as string
		if (predicate(token)) return true
		if (takesNextValue(token, valueLongs, shorts)) i++
	}
	return false
}

/**
 * Whether `--json` (or its aliases) is on, read straight from the tokens so
 * usage errors thrown before validation still print as JSON. The last
 * `--json`/`--no-json` before `--` wins; `false` when no field declares it.
 */
function jsonFlag(tokens: readonly string[], fields: Field[]): boolean {
	const field = fields.find(
		(item) =>
			item.flag === 'json' && item.kind === 'boolean' && !item.positional
	)
	if (!field) return false
	const on = new Set([
		...longNames(field),
		...shortNames(field).map((short) => `-${short}`)
	])
	let json = false
	for (const token of tokens) {
		if (token === '--') break
		if (on.has(token)) json = true
		else if (token.startsWith('--no-') && on.has(`--${token.slice(5)}`))
			json = false
	}
	return json
}

function shortNeedsRewrite(
	token: string,
	next: string | undefined,
	shortMap: ReadonlyMap<string, Field>
): boolean {
	for (let j = 1; j < token.length; j++) {
		const ch = token[j] as string
		const field = shortMap.get(ch)
		if (!field) return false
		if (ch !== field.alias || field.optionalValue) return true
		if (field.kind === 'boolean') continue
		if (j < token.length - 1) return false
		return (
			field.kind === 'number' &&
			next !== undefined &&
			NEGATIVE_NUMBER.test(next)
		)
	}
	return false
}

type GlobalState = {
	fields: Field[]
	positionals: Field[]
	options: Field[]
	longFlags: Set<string>
	valueLongs: Set<string>
	shorts: Map<string, Field>
	hasShortV: boolean
}

// Two overloads so `C` comes only from `context`: without it, `C` is
// `undefined`. With it, `C` starts as `never` (which every command accepts)
// until TypeScript infers it from `context`'s return type, then commands are
// checked against that.
export function defineCli<G extends AnyObject = EmptyObject>(
	config: CliConfig<G, undefined> & { context?: undefined }
): Cli
export function defineCli<G extends AnyObject = EmptyObject, C = never>(
	config: CliConfig<G, C> & { context: ContextFunction<G, C> }
): Cli
export function defineCli<G extends AnyObject, C>(
	config: CliConfig<G, C>
): Cli {
	// The context type only matters at the call site; internally any command runs.
	const root = config.commands as unknown as CommandNode
	const unknownCommand = config.unknownCommand as
		| ((name: string, path: readonly string[]) => unknown)
		| undefined
	const builtIn = (group: CommandGroup) =>
		group === root && !Object.hasOwn(group, 'completion')

	const versionRow: [string, string][] = config.version
		? [['--version', 'Show version']]
		: []
	const section = (title: string, fields: Field[]) =>
		fields.length ? [`${title}:\n${table(optionRows(fields))}`] : []
	const positionalsOf = (fields: Field[]) =>
		fields.filter((field) => field.positional)
	const optionsOf = (fields: Field[]) =>
		fields.filter((field) => !field.positional)

	// Lazily populated on first `run()` to preserve `sideEffects: false`.
	let cachedGlobals: GlobalState | undefined
	function getGlobals(): GlobalState {
		if (cachedGlobals) return cachedGlobals
		const fields = fieldsOf(config.globals)
		const positionals = positionalsOf(fields)
		const array = positionals.find((field) => field.multiple)
		if (array)
			throw new Error(
				`hanzio/cli: positional global "${array.key}" can't be an array`
			)
		const options = optionsOf(fields)
		const longFlags = new Set<string>()
		const valueLongs = new Set<string>()
		const shorts = new Map<string, Field>()
		let hasShortV = false
		for (const field of options) {
			const isValue = field.kind !== 'boolean' && !field.optionalValue
			for (const long of longNames(field)) {
				longFlags.add(long)
				if (isValue) valueLongs.add(long)
			}
			if (field.kind === 'boolean' && !field.flag.startsWith('no-')) {
				longFlags.add(`--no-${field.flag}`)
				for (const alias of field.aliases) {
					if (!alias.startsWith('no-')) longFlags.add(`--no-${alias}`)
				}
			}
			for (const short of shortNames(field)) {
				shorts.set(short, field)
				if (short === 'v') hasShortV = true
			}
		}
		cachedGlobals = {
			fields,
			positionals,
			options,
			longFlags,
			valueLongs,
			shorts,
			hasShortV
		}
		return cachedGlobals
	}

	function groupHelp(group: CommandGroup, path: string[], globals: Field[]) {
		const usage = [
			config.name,
			...positionalsOf(globals).map(fieldLabel),
			...path
		].join(' ')
		const commands = listCommands(group)
		if (builtIn(group))
			commands.push([
				'completion <bash|zsh>',
				'Print a shell completion script'
			])
		return [
			...(path.length
				? []
				: [
						[config.name, config.version].filter(Boolean).join(' '),
						...(config.description ? [config.description] : []),
						''
					]),
			`Usage: ${usage} <command> [options]`,
			...section('\nArguments', positionalsOf(globals)),
			'',
			'Commands:',
			table(commands),
			'',
			'Options:',
			table([
				...optionRows(optionsOf(globals)),
				helpRow,
				...(path.length ? [] : versionRow)
			]),
			'',
			`Run "${usage} <command> --help" for a command's options.`
		].join('\n')
	}

	function commandHelp(
		command: Command,
		path: string[],
		globals: Field[],
		fields = command.raw ? [] : fieldsOf(command.input)
	) {
		const positionals = [...positionalsOf(globals), ...positionalsOf(fields)]
		const usage = [
			config.name,
			...positionalsOf(globals).map(fieldLabel),
			...path,
			command.usage ?? [...positionalsOf(fields).map(fieldLabel), '[options]']
		]
		const sections = [`Usage: ${usage.flat().join(' ')}`]
		const description =
			command.description ?? (path.length ? undefined : config.description)
		if (description) sections.push(description)
		sections.push(...section('Arguments', positionals))
		sections.push(
			`Options:\n${table([
				...optionRows(optionsOf(fields)),
				helpRow,
				...(path.length ? [] : versionRow)
			])}`
		)
		sections.push(...section('Global options', optionsOf(globals)))
		if (command.examples?.length)
			sections.push(
				`Examples:\n${command.examples.map((line) => `  ${line}`).join('\n')}`
			)
		return sections.join('\n\n')
	}

	async function helpText(
		node: CommandGroup | Command,
		path: string[],
		globals: Field[],
		fields?: Field[]
	) {
		const text = isCommand(node)
			? commandHelp(node, path, globals, fields)
			: groupHelp(node, path, globals)
		return config.help ? config.help(text, { path }) : text
	}

	async function completion(shell: string, globals: Field[]) {
		if (shell !== 'bash' && shell !== 'zsh')
			throw new UsageError(`Unknown shell "${shell}": use bash or zsh`)
		const fn = `_${config.name.replace(/\W/g, '_')}_completion`
		const flagWords = (fields: Field[], includeHelp: boolean) => {
			const words = new Set<string>()
			for (const field of optionsOf(fields)) {
				for (const long of longNames(field)) words.add(long)
				if (field.kind === 'boolean' && !field.flag.startsWith('no-')) {
					words.add(`--no-${field.flag}`)
					for (const alias of field.aliases) {
						if (!alias.startsWith('no-')) words.add(`--no-${alias}`)
					}
				}
			}
			if (includeHelp) words.add('--help')
			return [...words]
		}
		const cases: [string, string[]][] = []
		const visit = async (node: CommandNode, path: string[]) => {
			if (typeof node === 'function' || isCommand(node)) {
				const command = await loadCommand(node)
				const words = command.raw
					? flagWords(globals, false)
					: flagWords([...fieldsOf(command.input), ...globals], true)
				cases.push([path.join(' '), words])
				return
			}
			await Promise.all(
				Object.entries(node).map(([name, child]) =>
					visit(child, [...path, name])
				)
			)
			const words = new Set(Object.keys(node))
			if (builtIn(node)) {
				words.add('completion')
				cases.push(['completion', ['bash', 'zsh', '--help']])
			}
			for (const flag of flagWords(globals, true)) words.add(flag)
			cases.push([path.join(' '), [...words]])
		}
		await visit(root, [])
		cases.sort(
			([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0)
		)
		const branches = cases.map(([path, words]) =>
			path
				? `\t\t"${path}"|"${path} "*) opts="${words.join(' ')}" ;;`
				: `\t\t*) opts="${words.join(' ')}" ;;`
		)
		const script = `${fn}() {
	local cur="\${COMP_WORDS[COMP_CWORD]}" words="" word opts
	for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
		[[ $word == -* ]] || words="$words $word"
	done
	case "\${words# }" in
${branches.join('\n')}
	esac
	COMPREPLY=($(compgen -W "$opts" -- "$cur"))
}
complete -F ${fn} ${config.name}
`
		if (shell === 'zsh')
			return `autoload -U +X bashcompinit && bashcompinit\n${script}`
		return script
	}

	return {
		name: config.name,
		async run(argv = process.argv.slice(2), io = {}) {
			const stdout = io.stdout ?? process.stdout
			const stderr = io.stderr ?? process.stderr
			const env = io.env ?? process.env
			let usage = config.name
			let json = false
			let globalFields: Field[] = []
			// The group or command a usage error's help describes.
			let current: {
				node: CommandGroup | Command
				path: string[]
				fields?: Field[] | undefined
			} = {
				node: {},
				path: []
			}
			try {
				const globalState = getGlobals()
				globalFields = globalState.fields
				json = jsonFlag(argv, globalFields)
				const {
					positionals: globalPositionals,
					longFlags: globalLongFlags,
					valueLongs: globalValueLongs,
					shorts: globalShorts,
					hasShortV: globalHasShortV
				} = globalState
				const isGlobalVersion = (token: string) =>
					token === '--version' || (token === '-v' && !globalHasShortV)
				const isGlobalFlag = (token: string) => {
					if (token.startsWith('--')) {
						const eq = token.indexOf('=')
						return globalLongFlags.has(eq < 0 ? token : token.slice(0, eq))
					}
					if (token.startsWith('-') && token.length > 1) {
						for (let j = 1; j < token.length; j++) {
							const field = globalShorts.get(token[j] as string)
							if (!field) return false
							if (field.kind === 'boolean') continue
							if (field.optionalValue) {
								if (token[j + 1] === '=') return true
								continue
							}
							return true
						}
						return true
					}
					return false
				}

				// Walk the command names; options before and between them are globals,
				// and positional globals come before the first command name.
				const args = [...argv]
				const rawDefault =
					typeof config.defaultCommand === 'function'
						? config.defaultCommand(env)
						: config.defaultCommand
				let defaultCommand = rawDefault?.trim() || undefined
				let injected = -1
				let node: CommandNode = root
				const path: string[] = []
				const pre: string[] = []
				// Parallel to `pre`: distinguishes flag tokens from consumed option values.
				const preIsFlag: boolean[] = []
				const preHasHelp = () =>
					pre.some((token, i) => preIsFlag[i] && isHelp(token))
				const preHasVersion = () =>
					pre.some((token, i) => preIsFlag[i] && isGlobalVersion(token))
				const positionals: string[] = []
				let index = 0

				while (typeof node !== 'function' && !isCommand(node)) {
					const group: CommandGroup = node
					current = { node: group, path: [...path] }
					const token = args[index]
					const end = token === undefined || token === '--'
					if (end && preHasHelp()) {
						stdout.write(`${await helpText(group, path, globalFields)}\n`)
						return 0
					}
					if (end && !path.length && preHasVersion()) {
						if (Object.hasOwn(group, 'version')) {
							const kept: string[] = []
							const keptFlags: boolean[] = []
							for (let i = 0; i < pre.length; i++) {
								const t = pre[i] as string
								const flag = preIsFlag[i] as boolean
								if (flag && isGlobalVersion(t)) continue
								kept.push(t)
								keptFlags.push(flag)
							}
							pre.splice(0, pre.length, ...kept)
							preIsFlag.splice(0, preIsFlag.length, ...keptFlags)
							args.splice(index, 0, 'version')
							injected = index
							continue
						}
						if (config.version) {
							stdout.write(`${config.version}\n`)
							return 0
						}
					}
					if (
						!path.length &&
						defaultCommand !== undefined &&
						(end ||
							(isFlag(token) &&
								!isHelp(token) &&
								!isGlobalVersion(token) &&
								!isGlobalFlag(token)))
					) {
						args.splice(index, 0, defaultCommand)
						injected = index
						defaultCommand = undefined
						continue
					}
					if (end) {
						const help = await helpText(group, path, globalFields)
						throw new UsageError(
							'Missing command',
							'missing-command',
							`${help}\n`
						)
					}
					index++
					if (isFlag(token)) {
						pre.push(token)
						preIsFlag.push(true)
						if (
							takesNextValue(token, globalValueLongs, globalShorts) &&
							args[index] !== undefined &&
							args[index] !== '--'
						) {
							pre.push(args[index++] as string)
							preIsFlag.push(false)
						}
						continue
					}
					if (token === 'completion' && builtIn(group) && !positionals.length) {
						const completionArgs = args.slice(index)
						if (preHasHelp() || completionArgs.some(isHelp)) {
							const text = [
								`Usage: ${config.name} completion <bash|zsh>`,
								'Print a shell completion script',
								`Options:\n${table([helpRow])}`
							].join('\n\n')
							stdout.write(
								`${config.help ? await config.help(text, { path: ['completion'] }) : text}\n`
							)
							return 0
						}
						const [shell = 'bash'] = completionArgs
						stdout.write(await completion(shell, globalFields))
						return 0
					}
					if (
						!path.length &&
						index - 1 !== injected &&
						positionals.length < globalPositionals.length
					) {
						positionals.push(token)
						usage = `${usage} ${token}`
						continue
					}
					const child =
						(Object.hasOwn(group, token) ? group[token] : undefined) ??
						((await unknownCommand?.(token, path)) as CommandNode | undefined)
					if (!child) {
						const names = Object.keys(group)
						if (builtIn(group) && !positionals.length) names.push('completion')
						const guess = closest(token, names)
						throw new UsageError(
							`Unknown command "${[...path, token].join(' ')}".${guess ? ` Did you mean "${[...path, guess].join(' ')}"?` : ` Commands: ${names.join(', ')}`}`,
							'unknown-command'
						)
					}
					node = child
					path.push(token)
					usage = `${usage} ${token}`
				}

				const command = await loadCommand(node)
				const fields = command.raw ? [] : fieldsOf(command.input)
				current = { node: command, path, fields }

				// Help before a raw command (e.g. `tool --help prisma`) shows its help;
				// flags after a raw command are forwarded untouched in `ctx.argv`.
				if (preHasHelp()) {
					stdout.write(
						`${await helpText(command, path, globalFields, fields)}\n`
					)
					return 0
				}

				const options: Record<
					string,
					{ type: 'string' | 'boolean'; multiple: boolean; short?: string }
				> = {}
				// Every long name a user may type, mapped to its parseArgs option.
				const canonical = new Map<string, Field>()
				const negatedCanonical = new Map<string, Field>()
				const shortMap = new Map<string, Field>()
				const valueLongs = new Set<string>()
				let allHasShortV = false
				const all = optionsOf([...globalFields, ...fields])
				const claim = (
					names: Map<string, Field>,
					name: string,
					field: Field,
					label = name
				) => {
					const owner = names.get(name)
					if (owner && owner !== field)
						throw new Error(
							`hanzio/cli: ${label} is declared by both "${owner.key}" and "${field.key}"`
						)
					names.set(name, field)
				}
				for (const field of all) {
					const name = optionName(field)
					const isValue = field.kind !== 'boolean' && !field.optionalValue
					for (const long of longNames(field)) {
						if (long === '--help')
							throw new Error(
								`hanzio/cli: --help is reserved; rename "${field.key}"`
							)
						if (long === '--version' && !path.length && config.version)
							throw new Error(
								`hanzio/cli: --version is reserved by defineCli({ version }); rename "${field.key}"`
							)
						claim(canonical, long, field)
						if (isValue) valueLongs.add(long)
					}
					for (const short of shortNames(field)) {
						if (short === 'h')
							throw new Error(
								`hanzio/cli: -h is reserved for --help; pick another alias for "${field.key}"`
							)
						claim(shortMap, short, field, `-${short}`)
						if (short === 'v') allHasShortV = true
					}
					options[name] = {
						type: field.kind === 'boolean' ? 'boolean' : 'string',
						multiple: field.multiple,
						...(field.alias ? { short: field.alias } : {})
					}
				}
				for (const field of all) {
					if (field.kind !== 'boolean' || field.flag.startsWith('no-')) continue
					for (const alias of field.aliases) {
						if (alias.startsWith('no-')) continue
						const negated = `--no-${alias}`
						if (!canonical.has(negated) && !negatedCanonical.has(negated))
							negatedCanonical.set(negated, field)
					}
				}

				// Help and version answer before any value is parsed or validated.
				const rest = args.slice(index)
				const dash = rest.indexOf('--')
				const commandTokens = command.raw
					? []
					: dash < 0
						? rest
						: rest.slice(0, dash)
				const tokens = command.raw ? pre : [...pre, ...commandTokens]
				json = jsonFlag(tokens, all)
				if (
					!command.raw &&
					hasFlagToken(commandTokens, isHelp, valueLongs, shortMap)
				) {
					stdout.write(
						`${await helpText(command, path, globalFields, fields)}\n`
					)
					return 0
				}
				const isCommandVersion = (token: string) =>
					token === '--version' || (token === '-v' && !allHasShortV)
				if (
					!path.length &&
					!command.raw &&
					config.version &&
					hasFlagToken(commandTokens, isCommandVersion, valueLongs, shortMap)
				) {
					stdout.write(`${config.version}\n`)
					return 0
				}

				// Rewrite aliases, `no-*` flags, bare optional-value flags, extra short
				// aliases, and negative numbers for numeric flags before parseArgs.
				// A negative number where a flag could be is a positional when the
				// command takes a numeric one; the `\0` prefix hides it from parseArgs.
				const isSingleCommand = typeof root === 'function' || isCommand(root)
				const numericPositional = positionalsOf(
					isSingleCommand ? [...globalFields, ...fields] : fields
				).some((field) => field.kind === 'number')
				const rewritten: string[] = []
				for (let i = 0; i < tokens.length; i++) {
					const token = tokens[i] as string
					if (!isFlag(token)) {
						rewritten.push(token)
						continue
					}
					if (
						numericPositional &&
						i >= pre.length &&
						NEGATIVE_NUMBER.test(token) &&
						!shortMap.has(token[1] as string)
					) {
						rewritten.push(`\0${token}`)
						continue
					}
					const eq = token.indexOf('=')
					const namePart = eq < 0 ? token : token.slice(0, eq)
					if (namePart.includes('\0'))
						throw new UsageError(`Unknown option ${namePart}`)

					if (token.startsWith('--')) {
						const field = canonical.get(namePart)
						if (field) {
							if (eq >= 0) {
								rewritten.push(`--${optionName(field)}${token.slice(eq)}`)
							} else if (field.optionalValue) {
								// A bare optional-value flag gets an empty value, which readFields reads as true.
								rewritten.push(`--${optionName(field)}=`)
							} else if (
								field.kind === 'number' &&
								tokens[i + 1] !== undefined &&
								NEGATIVE_NUMBER.test(tokens[i + 1] as string)
							) {
								rewritten.push(`--${optionName(field)}=${tokens[++i]}`)
							} else {
								rewritten.push(`--${optionName(field)}`)
								if (field.kind !== 'boolean' && i + 1 < tokens.length)
									rewritten.push(tokens[++i] as string)
							}
							continue
						}
						const negField = negatedCanonical.get(namePart)
						if (negField) {
							rewritten.push(
								`--no-${optionName(negField)}${eq < 0 ? '' : token.slice(eq)}`
							)
							continue
						}
						rewritten.push(token)
						continue
					}

					// Single-dash short flag or cluster.
					const next = tokens[i + 1]
					if (!shortNeedsRewrite(token, next, shortMap)) {
						rewritten.push(token)
						if (
							takesNextValue(token, valueLongs, shortMap) &&
							i + 1 < tokens.length
						)
							rewritten.push(tokens[++i] as string)
						continue
					}
					for (let j = 1; j < token.length; j++) {
						const field = shortMap.get(token[j] as string)
						if (!field) {
							rewritten.push(`-${token.slice(j)}`)
							break
						}
						if (field.kind === 'boolean') {
							rewritten.push(`--${optionName(field)}`)
							continue
						}
						if (field.optionalValue) {
							if (token[j + 1] === '=') {
								rewritten.push(`--${optionName(field)}${token.slice(j + 1)}`)
								break
							}
							rewritten.push(`--${optionName(field)}=`)
							continue
						}
						if (j < token.length - 1) {
							rewritten.push(`--${optionName(field)}=${token.slice(j + 1)}`)
							break
						}
						if (
							field.kind === 'number' &&
							next !== undefined &&
							NEGATIVE_NUMBER.test(next)
						) {
							rewritten.push(`--${optionName(field)}=${tokens[++i]}`)
						} else {
							rewritten.push(`--${optionName(field)}`)
							if (i + 1 < tokens.length) rewritten.push(tokens[++i] as string)
						}
						break
					}
				}

				const strict = command.strict !== false
				let parsed: ReturnType<typeof parseArgs>
				try {
					parsed = parseArgs({
						args: rewritten,
						options,
						allowPositionals: true,
						allowNegative: true,
						strict
					})
				} catch (error) {
					const rawMessage =
						error instanceof Error ? error.message : String(error)
					const message = rawMessage
						.replaceAll('--\0', '--')
						.replaceAll('\0', '')
					const unknownFlag = /^Unknown option '(-[^']*)'/.exec(message)?.[1]
					if (!unknownFlag)
						throw new UsageError(message.split('. ')[0] ?? message)

					let guess: string | undefined
					if (unknownFlag.startsWith('--')) {
						const candidates: string[] = []
						for (const field of all) {
							candidates.push(field.flag, ...field.aliases)
							if (field.kind === 'boolean' && !field.flag.startsWith('no-')) {
								candidates.push(`no-${field.flag}`)
								for (const alias of field.aliases) {
									if (!alias.startsWith('no-')) candidates.push(`no-${alias}`)
								}
							}
						}
						guess = closest(unknownFlag.slice(2), candidates)
					}
					throw new UsageError(
						`Unknown option ${unknownFlag}.${guess ? ` Did you mean --${guess}?` : ''}`
					)
				}

				const issues: string[] = []
				const validate = async (
					schema: AnyObject | undefined,
					schemaFields: Field[],
					schemaPositionals: readonly string[]
				) => {
					const raw = readFields(
						schemaFields,
						parsed.values,
						schemaPositionals,
						env,
						strict
					)
					if (!schema) return raw
					const result = await schema.safeParseAsync(raw)
					if (result.success) return result.data as Record<string, unknown>
					for (const issue of result.error.issues) {
						const field = schemaFields.find(
							(item) => item.key === issue.path[0]
						)
						const label = field
							? field.positional
								? `<${field.flag}>`
								: `--${field.flag}`
							: issue.path.join('.')
						issues.push(label ? `${label}: ${issue.message}` : issue.message)
					}
					return raw
				}

				const parsedPositionals = parsed.positionals.map((token) =>
					token.startsWith('\0') ? token.slice(1) : token
				)
				const sliceGlobals = isSingleCommand && globalPositionals.length > 0
				const globalPos = sliceGlobals
					? parsedPositionals.slice(0, globalPositionals.length)
					: positionals
				const commandPos = sliceGlobals
					? parsedPositionals.slice(globalPositionals.length)
					: parsedPositionals

				const globals = await validate(config.globals, globalFields, globalPos)
				const input = await validate(
					command.raw ? undefined : command.input,
					fields,
					commandPos
				)
				if (issues.length) throw new UsageError(issues.join('\n'))
				json = input.json === true || globals.json === true

				const context = (await config.context?.(globals as z.output<G>)) as C
				await config.guard?.({
					path,
					input,
					globals: globals as z.output<G>,
					context
				})

				const ctx: CommandContext = {
					context,
					globals,
					path,
					argv: rest,
					passthrough: dash < 0 ? [] : rest.slice(dash + 1),
					json,
					stdout,
					stderr,
					env,
					exitCode: 0
				}
				const run = command.run as (input: unknown, ctx: unknown) => unknown
				const result = await run(input, ctx)

				const output =
					(command.output as
						| ((result: unknown, ctx: unknown) => unknown)
						| undefined) ?? printResult
				await output(result, ctx)
				return ctx.exitCode
			} catch (error) {
				const failure =
					error instanceof UsageError
						? new CliUsageError(error.message, {
								kind: error.kind,
								path: current.path,
								help:
									error.help ??
									(config.onError
										? `${await helpText(current.node, current.path, globalFields, current.fields)}\n`
										: '')
							})
						: error

				let printed: number | undefined
				const print = () => {
					if (printed !== undefined) return printed

					const message =
						failure instanceof Error ? failure.message : String(failure)
					// Only unexpected errors print a stack; CliError and usage errors print the message.
					const isUnexpected =
						failure instanceof Error && !(failure instanceof CliError)
					if (json) {
						stderr.write(`${JSON.stringify({ error: message })}\n`)
					} else if (failure instanceof CliUsageError) {
						stderr.write(
							failure.kind === 'missing-command'
								? `${message}\n\n${failure.help}`
								: `${message}\nRun "${usage} --help" for usage.\n`
						)
					} else {
						const text = isUnexpected ? (failure.stack ?? message) : message
						stderr.write(`${text}\n`)
					}

					printed = failure instanceof CliError ? failure.exitCode : 1
					return printed
				}
				if (!config.onError) return print()
				return (
					(await config.onError(failure, {
						stdout,
						stderr,
						env,
						json,
						print
					})) ?? print()
				)
			}
		}
	}
}

/**
 * Parses a script's arguments as a one-command CLI and returns the input, so
 * a script stays top-level code instead of moving into `run`. `--help` prints
 * the help and exits 0; bad arguments print the error and exit 2.
 *
 * @example
 * const { url, trials } = await scriptInput({
 * 	name: 'bun run smoke --',
 * 	description: 'Smoke-test a deploy',
 * 	input: z.object({ url: z.url(), trials: z.number().default(3) })
 * })
 */
export async function scriptInput<S extends AnyObject>(
	script: {
		/** The command line help shows, e.g. `'bun run smoke --'`. */
		name: string
		description?: string | undefined
		usage?: string | undefined
		examples?: readonly string[] | undefined
		input: S
	},
	argv?: readonly string[],
	io?: CliIO
): Promise<z.output<S>> {
	const { name, ...command } = script
	let parsed: { input: z.output<S> } | undefined
	const exitCode = await defineCli({
		name,
		commands: defineCommand({
			...command,
			run: (input) => {
				parsed = { input }
			}
		})
	}).run(argv, io)
	if (!parsed) process.exit(exitCode)
	return parsed.input
}

/** The default `output`: nothing for `undefined`, compact JSON with `--json`, strings as-is or indented JSON otherwise. */
function printResult(result: unknown, ctx: CommandContext) {
	if (result === undefined) return
	ctx.stdout.write(
		`${ctx.json ? JSON.stringify(result) : typeof result === 'string' ? result : JSON.stringify(result, null, 2)}\n`
	)
}

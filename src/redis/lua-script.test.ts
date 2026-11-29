import { describe, expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import {
	createLuaScript,
	type RedisSend,
	RedisUnavailableError,
	withCommandTimeout
} from './lua-script'

function fakeScriptServer() {
	const scripts = new Map<string, string>()
	const calls: [string, string[]][] = []
	let nextId = 0

	const send: RedisSend = async (command, args) => {
		calls.push([command, args])
		if (command === 'SCRIPT' && args[0] === 'LOAD') {
			const source = args[1]!
			const sha = `sha-${++nextId}`
			scripts.set(sha, source)
			return sha
		}
		if (command === 'EVALSHA') {
			const sha = args[0]!
			if (!scripts.has(sha)) {
				throw new Error('NOSCRIPT No matching script. Please use EVAL.')
			}
			return { via: 'EVALSHA', sha, rest: args.slice(1) }
		}
		if (command === 'EVAL') {
			const source = args[0]!
			scripts.set(`sha-${nextId}`, source)
			return { via: 'EVAL', source, rest: args.slice(1) }
		}
		throw new Error(`unexpected command ${command}`)
	}

	return {
		send,
		calls,
		flush: () => scripts.clear()
	}
}

describe('createLuaScript', () => {
	test('loads once via SCRIPT LOAD and reuses SHA across calls', async () => {
		const server = fakeScriptServer()
		const run = createLuaScript(server.send, 'return 1')

		const first = await run(['k1'], ['a1'])
		const second = await run(['k2'] as const, ['a2'] as const)
		const noArgs = await run(['k3'])

		expect(first).toEqual({
			via: 'EVALSHA',
			sha: 'sha-1',
			rest: ['1', 'k1', 'a1']
		})
		expect(second).toEqual({
			via: 'EVALSHA',
			sha: 'sha-1',
			rest: ['1', 'k2', 'a2']
		})
		expect(noArgs).toEqual({ via: 'EVALSHA', sha: 'sha-1', rest: ['1', 'k3'] })
		expect(server.calls.map(([cmd]) => cmd)).toEqual([
			'SCRIPT',
			'EVALSHA',
			'EVALSHA',
			'EVALSHA'
		])
	})

	test('coalesces concurrent initial SCRIPT LOAD calls', async () => {
		const server = fakeScriptServer()
		const run = createLuaScript(server.send, 'return 1')

		await Promise.all([run(['k1']), run(['k2']), run(['k3'])])
		expect(server.calls.filter(([cmd]) => cmd === 'SCRIPT')).toHaveLength(1)
	})

	test('keeps sha after NOSCRIPT fallback to EVAL so the next call uses EVALSHA without reloading', async () => {
		const server = fakeScriptServer()
		const run = createLuaScript(server.send, 'return 1')

		await run(['k1'], ['a1'])
		server.flush()

		const afterFlush = await run(['k2'], ['a2'])
		expect(afterFlush).toEqual({
			via: 'EVAL',
			source: 'return 1',
			rest: ['1', 'k2', 'a2']
		})

		const next = await run(['k3'], ['a3'])
		expect(next).toEqual({
			via: 'EVALSHA',
			sha: 'sha-1',
			rest: ['1', 'k3', 'a3']
		})
		expect(server.calls.map(([cmd]) => cmd)).toEqual([
			'SCRIPT',
			'EVALSHA',
			'EVALSHA',
			'EVAL',
			'EVALSHA'
		])
	})

	test('recognizes NOSCRIPT from cross-realm errors, plain objects, and strings', async () => {
		const noScriptErrors: unknown[] = [
			runInNewContext('new Error("NOSCRIPT No matching script.")'),
			{ message: 'NOSCRIPT No matching script.' },
			'NOSCRIPT No matching script.'
		]

		for (const error of noScriptErrors) {
			let evals = 0
			const send: RedisSend = async (command) => {
				if (command === 'SCRIPT') return 'sha-1'
				if (command === 'EVALSHA') throw error
				evals++
				return 'ok'
			}
			const run = createLuaScript(send, 'return 1')
			expect(await run(['k'])).toBe('ok')
			expect(evals).toBe(1)
		}
	})

	test('rethrows non-NOSCRIPT errors without falling back to EVAL', async () => {
		const nonNoScriptErrors: unknown[] = [
			new Error('ERR syntax error'),
			{ message: 'WRONGTYPE Operation against a key' },
			Object.create(null),
			null,
			42
		]

		for (const error of nonNoScriptErrors) {
			let evals = 0
			const send: RedisSend = async (command) => {
				if (command === 'SCRIPT') return 'sha-1'
				if (command === 'EVALSHA') throw error
				evals++
				return 'unexpected'
			}
			const run = createLuaScript(send, 'return 1')
			await expect(run(['k'])).rejects.toBe(error)
			expect(evals).toBe(0)
		}
	})

	test('parses replies from both EVALSHA and EVAL fallback when parse is provided', async () => {
		const server = fakeScriptServer()
		const run = createLuaScript(
			server.send,
			'return 1',
			(reply) => (reply as { via: string }).via
		)

		expect(await run(['k1'])).toBe('EVALSHA')
		server.flush()
		expect(await run(['k2'])).toBe('EVAL')
	})
})

describe('withCommandTimeout', () => {
	test('resolves fast commands and rejects slow ones with RedisUnavailableError', async () => {
		const fast = withCommandTimeout(async () => 'pong', 50)
		expect(await fast('PING', [])).toBe('pong')

		const slow = withCommandTimeout(() => new Promise(() => {}), 15)
		await expect(slow('GET', ['k'])).rejects.toBeInstanceOf(
			RedisUnavailableError
		)
	})
})

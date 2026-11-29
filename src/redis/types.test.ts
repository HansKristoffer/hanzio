import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
	createLuaScript,
	createManagedRedis,
	createRedisConcurrencyLimit,
	type ManagedRedisOptions,
	type RedisConcurrencyLimitOptions,
	type RedisErrorContext,
	type RedisSend
} from '.'

describe('redis types', () => {
	test('createLuaScript infers unknown by default and TResult when parse is supplied', () => {
		const _typeCheck = async (send: RedisSend) => {
			const raw = createLuaScript(send, 'return 1')
			const rawReply = await raw(['k'] as const)
			expectTypeOf(rawReply).toEqualTypeOf<unknown>()

			const parsed = createLuaScript(send, 'return 1', (reply) => Number(reply))
			const numReply = await parsed(['k'] as const, ['1'] as const)
			expectTypeOf(numReply).toEqualTypeOf<number>()

			// @ts-expect-error raw reply is unknown, not assignable to number
			const _bad: number = rawReply
			// @ts-expect-error keys must be strings
			void parsed([123])
			// @ts-expect-error args must be strings
			void parsed(['k'], [123])
			void _bad
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('createRedisConcurrencyLimit accepts sync and async callbacks and undefined optional options', () => {
		const _typeCheck = async (send: RedisSend) => {
			const options: RedisConcurrencyLimitOptions = {
				key: 'pool',
				max: 2,
				slotTtlMs: 1_000,
				send,
				maxStartsPerSecond: undefined,
				failOpenAfterMs: undefined,
				commandTimeoutMs: undefined,
				logger: undefined,
				metricLabel: undefined,
				onWait: undefined,
				onQueueDepth: undefined
			}
			const withLimit = createRedisConcurrencyLimit(options)

			const syncValue = await withLimit(() => 42 as const)
			expectTypeOf(syncValue).toEqualTypeOf<42>()

			const asyncValue = await withLimit(async () => 'ok')
			expectTypeOf(asyncValue).toEqualTypeOf<string>()

			const withUndefinedSignal = await withLimit(() => true, undefined)
			expectTypeOf(withUndefinedSignal).toEqualTypeOf<boolean>()

			// @ts-expect-error 42 is not assignable to string
			const _wrongSync: string = syncValue
			// @ts-expect-error signal must be an AbortSignal
			void withLimit(() => 1, 'not-a-signal')
			void _wrongSync
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})

	test('RedisErrorContext narrows channel by stage and role', () => {
		const _typeCheck = (context: RedisErrorContext) => {
			if (context.stage === 'close') {
				expectTypeOf(context.channel).toEqualTypeOf<undefined>()
				expectTypeOf(context.role).toEqualTypeOf<'client' | 'subscriber'>()
				return
			}

			expectTypeOf(context.channel).toEqualTypeOf<string>()
			expectTypeOf(context.role).toEqualTypeOf<'subscriber'>()

			if (context.role === 'subscriber' && context.stage === 'handler') {
				expectTypeOf(context.channel).toEqualTypeOf<string>()
			}
		}
		const _invalid = () => {
			// @ts-expect-error the client connection never fails on a channel stage
			const _clientChannel: RedisErrorContext = {
				role: 'client',
				stage: 'subscribe',
				channel: 'orders'
			}
			// @ts-expect-error channel stages always name the channel
			const _noChannel: RedisErrorContext = {
				role: 'subscriber',
				stage: 'handler'
			}
			// @ts-expect-error close is connection-wide, without a channel
			const _closeChannel: RedisErrorContext = {
				role: 'subscriber',
				stage: 'close',
				channel: 'orders'
			}
			void [_clientChannel, _noChannel, _closeChannel]
		}
		expect(_typeCheck).toBeInstanceOf(Function)
		expect(_invalid).toBeInstanceOf(Function)
	})

	test('ManagedRedisOptions optional fields accept undefined under exactOptionalPropertyTypes', () => {
		const _typeCheck = () => {
			const options: ManagedRedisOptions = {
				url: 'redis://localhost:6379',
				onError: undefined,
				createClient: undefined,
				commandTimeoutMs: undefined,
				failFastMs: undefined,
				offlineQueue: undefined
			}
			const redis = createManagedRedis(options)
			// @ts-expect-error url is required
			createManagedRedis({})
			void redis
		}
		expect(_typeCheck).toBeInstanceOf(Function)
	})
})

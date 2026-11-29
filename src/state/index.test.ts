import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
	SimpleStateMachine,
	type StateKey,
	type StateMachineConfig,
	type StateMachineFactory,
	createStateMachine
} from '.'

type S = 'A' | 'B' | 'C'
type Act = 'toB' | 'toC' | 'toCAlt'

describe('SimpleStateMachine action-aware validation', () => {
	test('getAvailableActions validates each action with the correct action key', async () => {
		const sm = new SimpleStateMachine<
			S,
			Act,
			{ status: S },
			Record<Act, Record<string, never>>
		>(
			{
				stateActionMap: {
					A: { toB: 'B', toC: 'C', toCAlt: 'C' },
					B: {},
					C: {}
				},
				stateTransitions: {
					A: ['B', 'C'],
					B: [],
					C: []
				},
				validators: {
					B: (_ctx, _from, _to, action) =>
						action === 'toB' ? true : 'wrong action for B',
					C: (_ctx, _from, _to, action) =>
						action === 'toCAlt' ? true : 'need alt path'
				}
			},
			{ status: 'A' },
			'status'
		)

		const actions = await sm.getAvailableActions()
		expect(actions.toB).toBe(true)
		expect(actions.toC).toBe('need alt path')
		expect(actions.toCAlt).toBe(true)
	})

	test('getPossibleTransitions is true if any action to that state validates', async () => {
		const sm = new SimpleStateMachine<
			S,
			Act,
			{ status: S },
			Record<Act, Record<string, never>>
		>(
			{
				stateActionMap: {
					A: { toB: 'B', toC: 'C', toCAlt: 'C' },
					B: {},
					C: {}
				},
				stateTransitions: {
					A: ['B', 'C'],
					B: [],
					C: []
				},
				validators: {
					B: () => true,
					C: (_ctx, _from, _to, action) =>
						action === 'toCAlt' ? true : 'strict'
				}
			},
			{ status: 'A' },
			'status'
		)

		const transitions = await sm.getPossibleTransitions()
		expect(transitions.B).toBe(true)
		expect(transitions.C).toBe(true)
	})

	test('executeAction passes action into validation', async () => {
		const sm = new SimpleStateMachine<
			S,
			Act,
			{ status: S },
			Record<Act, Record<string, never>>,
			Record<Act, { ok: boolean }>
		>(
			{
				stateActionMap: {
					A: { toCAlt: 'C' },
					B: {},
					C: {}
				},
				stateTransitions: {
					A: ['C'],
					B: [],
					C: []
				},
				validators: {
					C: (_ctx, _from, _to, action) => (action === 'toCAlt' ? true : 'no')
				},
				actions: {
					toCAlt: async () => ({ ok: true })
				}
			},
			{ status: 'A' },
			'status'
		)

		const r = await sm.executeAction('toCAlt', {})
		expect(r.success).toBe(true)
		if (r.success) {
			const typedResult: { ok: boolean } | undefined = r.result
			expect(typedResult).toEqual({ ok: true })
		}
	})

	test('state key must point to a state value', () => {
		const config = {
			stateActionMap: {
				A: { toB: 'B' },
				B: {},
				C: {}
			},
			stateTransitions: {
				A: ['B'],
				B: [],
				C: []
			}
		} satisfies import('.').StateMachineConfig<
			S,
			Act,
			{ status: S; label: string },
			Record<Act, Record<string, never>>
		>

		new SimpleStateMachine<
			S,
			Act,
			{ status: S; label: string },
			Record<Act, Record<string, never>>
		>(config, { status: 'A', label: 'Name' }, 'status')

		new SimpleStateMachine<
			S,
			Act,
			{ status: S; label: string },
			Record<Act, Record<string, never>>
			// @ts-expect-error stateKey must reference a property containing the state union.
		>(config, { status: 'A', label: 'Name' }, 'label')
	})
})

type Item = { status: S }
type Data = Record<Act, Record<string, never>>

const baseConfig = {
	stateActionMap: {
		A: { toB: 'B', toC: 'C' },
		B: { toC: 'C' },
		C: {}
	},
	stateTransitions: {
		A: ['B', 'C'],
		B: ['C'],
		C: []
	}
} satisfies StateMachineConfig<S, Act, Item, Data>

describe('SimpleStateMachine transitions', () => {
	test('applyTransition writes the new state and onTransition receives from/to/action', async () => {
		const calls: unknown[] = []
		const item: Item = { status: 'A' }
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			{
				...baseConfig,
				applyTransition: true,
				onTransition: async (ctx, from, to, action) => {
					calls.push([ctx.status, from, to, action])
				}
			},
			item,
			'status'
		)

		const r = await sm.executeAction('toB', {})
		expect(r).toEqual({ success: true, newState: 'B', result: undefined })
		expect(calls).toEqual([['A', 'A', 'B', 'toB']])
		expect(item.status).toBe('B')
		expect(sm.getCurrentStatus()).toBe('B')
	})

	test('state is left unchanged without applyTransition', async () => {
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			baseConfig,
			{ status: 'A' },
			'status'
		)

		await sm.executeAction('toB', {})
		expect(sm.getCurrentStatus()).toBe('A')
	})

	test('onTransition errors fail the action and do not apply the state', async () => {
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			{
				...baseConfig,
				applyTransition: true,
				onTransition: () => {
					throw new Error('persist failed')
				}
			},
			{ status: 'A' },
			'status'
		)

		expect(await sm.executeAction('toB', {})).toEqual({
			success: false,
			error: 'persist failed'
		})
		expect(sm.getCurrentStatus()).toBe('A')
	})

	test('initialState overrides the first-key fallback', () => {
		const item: Item = { status: 'A' }
		expect(
			new SimpleStateMachine<S, Act, Item, Data>(
				baseConfig,
				item,
				'status'
			).getInitialState()
		).toBe('A')
		expect(
			new SimpleStateMachine<S, Act, Item, Data>(
				{ ...baseConfig, initialState: 'B' },
				item,
				'status'
			).getInitialState()
		).toBe('B')
	})

	test('actionValidators run after global and state validators', async () => {
		const order: string[] = []
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			{
				...baseConfig,
				globalValidator: () => {
					order.push('global')
					return true
				},
				validators: {
					C: () => {
						order.push('state')
						return true
					}
				},
				actionValidators: {
					toC: (_ctx, from, to, action) => {
						order.push(`action:${action}:${from}->${to}`)
						return 'blocked by action'
					}
				}
			},
			{ status: 'A' },
			'status'
		)

		expect(await sm.canExecute('toC')).toBe('blocked by action')
		expect(order).toEqual(['global', 'state', 'action:toC:A->C'])
		expect(await sm.canExecute('toB')).toBe(true)
		// Without an action, action validators are skipped
		expect(await sm.validateTransition('C')).toBe(true)
		expect(await sm.executeAction('toC', {})).toEqual({
			success: false,
			error: 'blocked by action'
		})
	})

	test('canExecute rejects actions not allowed in the current state', async () => {
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			baseConfig,
			{ status: 'B' },
			'status'
		)

		expect(await sm.canExecute('toB')).toBe(
			"Action 'toB' not allowed in state 'B'"
		)
		expect(await sm.canExecute('toC')).toBe(true)
	})

	test('getAvailableActions runs validators in parallel and keeps key order', async () => {
		let running = 0
		let maxRunning = 0
		const slow = async () => {
			running++
			maxRunning = Math.max(maxRunning, running)
			await Bun.sleep(5)
			running--
			return true as const
		}
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			{ ...baseConfig, validators: { B: slow, C: slow } },
			{ status: 'A' },
			'status'
		)

		const actions = await sm.getAvailableActions()
		expect(Object.keys(actions)).toEqual(['toB', 'toC'])
		expect(maxRunning).toBe(2)

		maxRunning = 0
		const transitions = await sm.getPossibleTransitions()
		expect(Object.keys(transitions)).toEqual(['B', 'C'])
		expect(maxRunning).toBe(2)
	})

	test('getPossibleTransitions returns the last error when no action validates', async () => {
		const sm = new SimpleStateMachine<S, Act, Item, Data>(
			{
				stateActionMap: { A: { toC: 'C', toCAlt: 'C' }, B: {}, C: {} },
				stateTransitions: { A: ['C'], B: [], C: [] },
				actionValidators: {
					toC: () => 'first',
					toCAlt: () => 'second'
				}
			},
			{ status: 'A' },
			'status'
		)

		expect(await sm.getPossibleTransitions()).toEqual({ C: 'second' })
	})
})

describe('createStateMachine', () => {
	test('binds one config to many items', async () => {
		const machine = createStateMachine<S, Act, Item, Data>({
			...baseConfig,
			applyTransition: true
		})
		const first: Item = { status: 'A' }
		const second: Item = { status: 'B' }

		expect(machine.config.stateTransitions.A).toEqual(['B', 'C'])
		expect(machine.for(first, 'status')).toBeInstanceOf(SimpleStateMachine)

		await machine.for(first, 'status').executeAction('toB', {})
		await machine.for(second, 'status').executeAction('toC', {})
		expect(first.status).toBe('B')
		expect(second.status).toBe('C')
	})

	test('stateKey must point to a state value', () => {
		const machine = createStateMachine<
			S,
			Act,
			{ status: S; label: string },
			Data
		>(baseConfig)

		machine.for({ status: 'A', label: 'x' }, 'status')
		// @ts-expect-error stateKey must reference a property containing the state union.
		machine.for({ status: 'A', label: 'x' }, 'label')
	})
})

describe('derived transitions', () => {
	type Status = 'NEW' | 'PAID' | 'SHIPPED' | 'CANCELLED'
	type Action = 'pay' | 'ship' | 'cancel'
	type Order = { status: Status }
	const orders = createStateMachine<Status, Action, Order>({
		stateActionMap: {
			NEW: { pay: 'PAID', cancel: 'CANCELLED' },
			PAID: { ship: 'SHIPPED', cancel: 'CANCELLED' },
			SHIPPED: {},
			CANCELLED: {}
		}
	})

	test('without stateTransitions, each state moves to its action targets', async () => {
		const machine = orders.for({ status: 'NEW' }, 'status')
		expect(machine.getStates()).toEqual(['NEW', 'PAID', 'SHIPPED', 'CANCELLED'])
		expect(machine.getInitialState()).toBe('NEW')
		expect(await machine.validateTransition('PAID')).toBe(true)
		expect(await machine.validateTransition('SHIPPED')).toBe(
			"Invalid transition from 'NEW' to 'SHIPPED'"
		)
		expect(await machine.getPossibleTransitions()).toEqual({
			PAID: true,
			CANCELLED: true
		})
		expect(orders.config.stateTransitions.PAID).toEqual([
			'SHIPPED',
			'CANCELLED'
		])
	})

	test('sourcesFor lists the states that may move to a state', () => {
		expect(orders.sourcesFor('CANCELLED')).toEqual(['NEW', 'PAID'])
		expect(orders.sourcesFor('SHIPPED')).toEqual(['PAID'])
		expect(orders.sourcesFor('NEW')).toEqual([])
	})

	test('sourcesFor follows stateTransitions when given', () => {
		const machine = createStateMachine<S, Act, Item, Data>({
			...baseConfig,
			stateTransitions: { A: ['B', 'C'], B: ['C'], C: ['A'] }
		})
		expect(machine.sourcesFor('C')).toEqual(['A', 'B'])
		expect(machine.sourcesFor('A')).toEqual(['C'])
	})

	test('sourcesForAction lists the states that have the action', () => {
		expect(orders.sourcesForAction('cancel')).toEqual(['NEW', 'PAID'])
		expect(orders.sourcesForAction('ship')).toEqual(['PAID'])
	})

	test('sourcesFor and sourcesForAction return fresh copies and deduplicate targets', () => {
		const machine = createStateMachine<S, Act, Item, Data>({
			...baseConfig,
			stateTransitions: { A: ['B', 'B', 'C'], B: ['C'], C: [] }
		})
		const sources = machine.sourcesFor('B')
		expect(sources).toEqual(['A'])
		sources.push('C')
		expect(machine.sourcesFor('B')).toEqual(['A'])

		const actionSources = machine.sourcesForAction('toC')
		expect(actionSources).toEqual(['A', 'B'])
		actionSources.pop()
		expect(machine.sourcesForAction('toC')).toEqual(['A', 'B'])
	})
})

describe('SimpleStateMachine edge cases and types', () => {
	test('supports partial data/result maps, optional data, and Awaited result types', async () => {
		type Status = 'NEW' | 'PAID' | 'SHIPPED'
		type Action = 'pay' | 'ship'
		type Order = { status: Status }
		type PayData = { pay: { amount: number } }
		type PayResult = { pay: Promise<{ receiptId: string }>; ship: boolean }

		const factory: StateMachineFactory<
			Status,
			Action,
			Order,
			PayData,
			PayResult
		> = createStateMachine<Status, Action, Order, PayData, PayResult>({
			stateActionMap: {
				NEW: { pay: 'PAID' },
				PAID: { ship: 'SHIPPED' },
				SHIPPED: {}
			},
			applyTransition: true,
			actions: {
				pay: async (_ctx, data) => {
					expectTypeOf(data).toEqualTypeOf<{ amount: number }>()
					return { receiptId: `r-${data.amount}` }
				},
				ship: () => true
			}
		})

		const order: Order = { status: 'NEW' }
		const sm = factory.for(order, 'status')

		const paid = await sm.executeAction('pay', { amount: 42 })
		expect(paid).toEqual({
			success: true,
			newState: 'PAID',
			result: { receiptId: 'r-42' }
		})
		if (paid.success) {
			expectTypeOf(paid.result).toEqualTypeOf<
				{ receiptId: string } | undefined
			>()
		}

		// Actions omitted from PayData do not require a dummy data argument
		const shipped = await sm.executeAction('ship')
		expect(shipped).toEqual({
			success: true,
			newState: 'SHIPPED',
			result: true
		})
		if (shipped.success) {
			expectTypeOf(shipped.result).toEqualTypeOf<boolean | undefined>()
		}

		const assertTypeErrors = () => {
			// @ts-expect-error 'pay' requires { amount: number }
			void sm.executeAction('pay')
			// @ts-expect-error wrong payload shape for 'pay'
			void sm.executeAction('pay', { amount: 'bad' })
		}
		expect(assertTypeErrors).toBeDefined()
	})

	test('supports empty-string state and action keys', async () => {
		type EmptyState = '' | 'done'
		type EmptyAction = '' | 'reset'
		type Doc = { status: EmptyState }

		const seen: string[] = []
		const factory = createStateMachine<EmptyState, EmptyAction, Doc>({
			stateActionMap: {
				'': { '': 'done' },
				done: { reset: '' }
			},
			applyTransition: true,
			actionValidators: {
				'': (_ctx, from, to, action) => {
					seen.push(`${from}->${to}:${action}`)
					return true
				}
			}
		})

		expect(factory.config.stateTransitions.done).toEqual([''])
		expect(factory.sourcesFor('')).toEqual(['done'])
		expect(factory.sourcesForAction('')).toEqual([''])
		expect(factory.sourcesForAction('reset')).toEqual(['done'])

		const doc: Doc = { status: '' }
		const sm = factory.for(doc, 'status')
		expect(await sm.getAvailableActions()).toEqual({ '': true })
		expect(await sm.getPossibleTransitions()).toEqual({ done: true })
		expect(await sm.executeAction('')).toEqual({
			success: true,
			newState: 'done',
			result: undefined
		})
		expect(seen).toEqual(['->done:', '->done:', '->done:'])
		expect(await sm.executeAction('reset')).toEqual({
			success: true,
			newState: '',
			result: undefined
		})
	})

	test('ignores inherited Object.prototype keys during lookup', async () => {
		const sm = new SimpleStateMachine<S, Act, Item>(
			baseConfig,
			{ status: 'A' },
			'status'
		)
		expect(await sm.canExecute('toString' as Act)).toBe(
			"Action 'toString' not allowed in state 'A'"
		)
		expect(await sm.executeAction('constructor' as Act)).toEqual({
			success: false,
			error: "Action 'constructor' not allowed in state 'A'"
		})

		const badItem = { status: 'toString' as S }
		const badSm = new SimpleStateMachine<S, Act, Item>(
			baseConfig,
			badItem,
			'status'
		)
		expect(await badSm.canExecute('toB')).toBe(
			"No actions defined for state 'toString'"
		)
		expect(await badSm.getAvailableActions()).toEqual({})
		expect(await badSm.getPossibleTransitions()).toEqual({})
	})

	test('snapshots fromState once at the start of validateTransition', async () => {
		const seenFrom: S[] = []
		const item: Item = { status: 'A' }
		const sm = new SimpleStateMachine<S, Act, Item>(
			{
				...baseConfig,
				globalValidator: (ctx, from) => {
					seenFrom.push(from)
					ctx.status = 'B'
					return true
				},
				validators: {
					C: (_ctx, from) => {
						seenFrom.push(from)
						return true
					}
				},
				actionValidators: {
					toC: (_ctx, from) => {
						seenFrom.push(from)
						return true
					}
				}
			},
			item,
			'status'
		)

		expect(await sm.validateTransition('C', { action: 'toC' })).toBe(true)
		expect(seenFrom).toEqual(['A', 'A', 'A'])
	})

	test('self-transition actions run global, state, and action validators while action-less stays a no-op', async () => {
		type SelfState = 'A' | 'B'
		type SelfAction = 'retry' | 'advance'
		type Job = { status: SelfState; attempts: number }

		const calls: string[] = []
		let handlerRuns = 0
		const sm = new SimpleStateMachine<SelfState, SelfAction, Job>(
			{
				stateActionMap: {
					A: { retry: 'A', advance: 'B' },
					B: {}
				},
				globalValidator: (_ctx, from, to, action) => {
					calls.push(`global:${from}->${to}:${action ?? 'none'}`)
					return true
				},
				validators: {
					A: (_ctx, from, to, action) => {
						calls.push(`state:${from}->${to}:${action ?? 'none'}`)
						return true
					}
				},
				actionValidators: {
					retry: (ctx, from, to, action) => {
						calls.push(`action:${from}->${to}:${action ?? 'none'}`)
						return ctx.attempts < 2 ? true : 'max retries reached'
					}
				},
				actions: {
					retry: (ctx) => {
						handlerRuns++
						ctx.attempts++
						return ctx.attempts
					}
				}
			},
			{ status: 'A', attempts: 2 },
			'status'
		)

		// Action-less self-transition still short-circuits without calling validators.
		expect(await sm.validateTransition('A')).toBe(true)
		expect(calls).toEqual([])

		// Self-transition with an action runs global -> state -> action validators.
		expect(await sm.canExecute('retry')).toBe('max retries reached')
		expect(calls).toEqual([
			'global:A->A:retry',
			'state:A->A:retry',
			'action:A->A:retry'
		])
		expect(await sm.getAvailableActions()).toEqual({
			retry: 'max retries reached',
			advance: true
		})
		expect(await sm.getPossibleTransitions()).toEqual({
			A: 'max retries reached',
			B: true
		})
		expect(await sm.executeAction('retry')).toEqual({
			success: false,
			error: 'max retries reached'
		})
		expect(handlerRuns).toBe(0)

		// Also verify globalValidator and state validator can block self-actions.
		const blockedByState = new SimpleStateMachine<SelfState, SelfAction, Job>(
			{
				stateActionMap: { A: { retry: 'A' }, B: {} },
				validators: { A: () => 'state locked' }
			},
			{ status: 'A', attempts: 0 },
			'status'
		)
		expect(await blockedByState.canExecute('retry')).toBe('state locked')

		const blockedByGlobal = new SimpleStateMachine<SelfState, SelfAction, Job>(
			{
				stateActionMap: { A: { retry: 'A' }, B: {} },
				globalValidator: () => 'frozen'
			},
			{ status: 'A', attempts: 0 },
			'status'
		)
		expect(await blockedByGlobal.executeAction('retry')).toEqual({
			success: false,
			error: 'frozen'
		})
	})

	test('declared self-actions stay allowed when explicit stateTransitions omits self-edges', async () => {
		type SelfState = 'A' | 'B'
		type SelfAction = 'retry' | 'advance'
		type Job = { status: SelfState; allowed: boolean }

		const order: string[] = []
		const item: Job = { status: 'A', allowed: true }
		const sm = new SimpleStateMachine<SelfState, SelfAction, Job>(
			{
				stateActionMap: {
					A: { retry: 'A', advance: 'B' },
					B: {}
				},
				// Explicit transitions table omits A -> A
				stateTransitions: {
					A: ['B'],
					B: []
				},
				globalValidator: () => {
					order.push('global')
					return true
				},
				validators: {
					A: () => {
						order.push('state')
						return true
					}
				},
				actionValidators: {
					retry: (ctx) => {
						order.push('action')
						return ctx.allowed ? true : 'retry disabled'
					}
				},
				actions: {
					retry: () => 'retried'
				}
			},
			item,
			'status'
		)

		expect(await sm.executeAction('retry')).toEqual({
			success: true,
			newState: 'A',
			result: 'retried'
		})
		expect(order).toEqual(['global', 'state', 'action'])

		item.allowed = false
		expect(await sm.canExecute('retry')).toBe('retry disabled')
		expect(await sm.getAvailableActions()).toEqual({
			retry: 'retry disabled',
			advance: true
		})

		// An action that does NOT declare a self-transition is rejected if self-edge is absent.
		expect(await sm.validateTransition('A', { action: 'advance' })).toBe(
			"Invalid transition from 'A' to 'A'"
		)
	})

	test('StateKey rejects narrowed literal properties', () => {
		type NarrowState = 'A' | 'B'
		type NarrowAction = 'toB'
		type NarrowItem = { kind: 'A'; status: NarrowState; label: string }

		expectTypeOf<StateKey<NarrowItem, NarrowState>>().toEqualTypeOf<'status'>()

		const machine = createStateMachine<NarrowState, NarrowAction, NarrowItem>({
			stateActionMap: {
				A: { toB: 'B' },
				B: {}
			}
		})

		const item: NarrowItem = { kind: 'A', status: 'A', label: 'item' }
		expect(machine.for(item, 'status').getCurrentStatus()).toBe('A')

		const assertTypeErrors = () => {
			// @ts-expect-error narrowed literal 'kind' ('A') cannot hold full state union ('A' | 'B')
			machine.for(item, 'kind')
			// @ts-expect-error narrowed literal 'kind' ('A') cannot hold full state union ('A' | 'B')
			new SimpleStateMachine(machine.config, item, 'kind')
		}
		expect(assertTypeErrors).toBeDefined()
	})
})

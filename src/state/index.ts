/**
 * A small state machine: an action moves an item from one state to another
 * after its validators and handler pass. Pass `applyTransition` to write the new
 * state onto the item.
 */

/**
 * Type for validation result
 * - true: transition is valid
 * - string: transition is invalid with reason
 */
export type ValidationResult = true | string

/**
 * Type for validation function
 * @param context The context object containing data needed for validation
 * @param fromState The state transitioning from
 * @param toState The state transitioning to
 * @param action When validating a specific action, the action key (for per-action rules)
 */
export type ValidatorFn<
	TState extends string,
	TContext,
	TAction extends string = string
> = (
	context: TContext,
	fromState: TState,
	toState: TState,
	action?: TAction
) => Promise<ValidationResult> | ValidationResult

/**
 * Type for action handler function
 * @param context The context object containing data needed for validation
 * @param data Additional data passed to the action
 * @returns Result of executing the action
 */
export type ActionHandlerFn<TContext, TData = unknown, TResult = unknown> = (
	context: TContext,
	data: TData
) => Promise<TResult> | TResult

export type ActionDataMap<TAction extends string> = Record<TAction, unknown>
export type ActionResultMap<TAction extends string> = Record<TAction, unknown>
type ActionEntry<M, A extends string> = A extends keyof M ? M[A] : unknown
export type StateKey<TContext, TState extends string> = {
	[K in keyof TContext]: [TContext[K]] extends [TState]
		? [TState] extends [TContext[K]]
			? K
			: never
		: never
}[keyof TContext]

export type ActionExecutionResult<TState extends string, TResult = unknown> =
	| {
			success: true
			newState: TState
			result?: TResult | undefined
	  }
	| {
			success: false
			error: string
	  }

/**
 * Interface for state machine configuration
 */
export interface StateMachineConfig<
	TState extends string,
	TAction extends string,
	TContext,
	TActionDataMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>,
	TActionResultMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>
> {
	// Maps states to possible actions and their target states
	stateActionMap: Record<TState, Partial<Record<TAction, TState>>>

	// Maps states to allowed direct transitions. Defaults to each state's
	// action targets in stateActionMap
	stateTransitions?: Record<TState, readonly TState[]> | undefined

	// Validation functions for specific states
	validators?:
		| Partial<Record<TState, ValidatorFn<TState, TContext, TAction>>>
		| undefined

	// Global validator that runs for all transitions
	globalValidator?: ValidatorFn<TState, TContext, TAction> | undefined

	// Validators for specific actions, run after the global and state validators
	actionValidators?:
		| Partial<Record<TAction, ValidatorFn<TState, TContext, TAction>>>
		| undefined

	// State returned by getInitialState(). Defaults to the first key of
	// stateTransitions, or of stateActionMap when stateTransitions is omitted
	initialState?: TState | undefined

	// Called after a successful action (after its handler). Throwing fails the action
	onTransition?:
		| ((
				context: TContext,
				from: TState,
				to: TState,
				action: TAction
		  ) => void | Promise<void>)
		| undefined

	// Write the new state into item[stateKey] after a successful action
	applyTransition?: boolean | undefined

	// Action handlers for each action
	actions?:
		| {
				[K in TAction]?:
					| ActionHandlerFn<
							TContext,
							ActionEntry<TActionDataMap, K>,
							ActionEntry<TActionResultMap, K>
					  >
					| undefined
		  }
		| undefined
}

export type ValidateTransitionOptions<TAction extends string> = {
	action?: TAction | undefined
}

function own<T extends object, K extends keyof T>(
	obj: T | undefined,
	key: K
): T[K] | undefined {
	return obj !== undefined && Object.hasOwn(obj, key) ? obj[key] : undefined
}

/** `stateTransitions` when given, else each state's action targets. */
function transitionsOf<TState extends string, TAction extends string>(config: {
	stateActionMap: Record<TState, Partial<Record<TAction, TState>>>
	stateTransitions?: Record<TState, readonly TState[]> | undefined
}): Record<TState, readonly TState[]> {
	if (config.stateTransitions) return config.stateTransitions
	const transitions = {} as Record<TState, readonly TState[]>
	for (const state of Object.keys(config.stateActionMap) as TState[]) {
		const unique = new Set<TState>()
		for (const target of Object.values(config.stateActionMap[state]) as (
			| TState
			| undefined
		)[]) {
			if (target !== undefined) unique.add(target)
		}
		transitions[state] = [...unique]
	}
	return transitions
}

/**
 * Creates a simple state machine with validation capabilities
 */
export class SimpleStateMachine<
	TState extends string,
	TAction extends string,
	TContext,
	TActionDataMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>,
	TActionResultMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>
> {
	private config: StateMachineConfig<
		TState,
		TAction,
		TContext,
		TActionDataMap,
		TActionResultMap
	>
	private item: TContext
	private stateKey: StateKey<TContext, TState>
	private transitions: Record<TState, readonly TState[]>

	constructor(
		config: StateMachineConfig<
			TState,
			TAction,
			TContext,
			TActionDataMap,
			TActionResultMap
		>,
		item: TContext,
		stateKey: StateKey<TContext, TState>
	) {
		this.config = config
		this.item = item
		this.stateKey = stateKey
		this.transitions = transitionsOf(config)
	}

	getCurrentStatus(): TState {
		return this.item[this.stateKey] as TState
	}

	/**
	 * Get available actions for the current state with validation results
	 *
	 * @returns Map of actions to validation results
	 */
	async getAvailableActions(): Promise<
		Partial<Record<TAction, ValidationResult>>
	> {
		const actionsMap = own(this.config.stateActionMap, this.getCurrentStatus())
		if (!actionsMap) return {}
		const entries = (
			Object.entries(actionsMap) as [TAction, TState | undefined][]
		).filter((entry): entry is [TAction, TState] => entry[1] !== undefined)
		const results = await Promise.all(
			entries.map(([action, targetState]) =>
				this.validateTransition(targetState, { action })
			)
		)

		return Object.fromEntries(
			entries.map(([action], i) => [action, results[i]])
		) as Partial<Record<TAction, ValidationResult>>
	}

	/**
	 * Get all possible state transitions from the current state
	 *
	 * @returns Map of target states to validation results (true if any action to that state validates)
	 */
	async getPossibleTransitions(): Promise<
		Partial<Record<TState, ValidationResult>>
	> {
		const currentStatus = this.getCurrentStatus()
		const possibleTransitions = own(this.transitions, currentStatus) ?? []
		const actionsMap = own(this.config.stateActionMap, currentStatus)
		const actionsByTarget = new Map<TState, TAction[]>()
		if (actionsMap) {
			for (const [action, target] of Object.entries(actionsMap) as [
				TAction,
				TState | undefined
			][]) {
				if (target === undefined) continue
				let list = actionsByTarget.get(target)
				if (!list) {
					list = []
					actionsByTarget.set(target, list)
				}
				list.push(action)
			}
		}

		const results = await Promise.all(
			possibleTransitions.map(async (targetState) => {
				const actionsToTarget = actionsByTarget.get(targetState)

				if (!actionsToTarget) {
					return this.validateTransition(targetState)
				}

				const rs = await Promise.all(
					actionsToTarget.map((action) =>
						this.validateTransition(targetState, { action })
					)
				)
				// true if any action validates, otherwise the last action's error
				return rs.includes(true) ? true : (rs[rs.length - 1] as string)
			})
		)

		return Object.fromEntries(
			possibleTransitions.map((targetState, i) => [targetState, results[i]])
		) as Partial<Record<TState, ValidationResult>>
	}

	/**
	 * Checks whether an action can be executed from the current state
	 *
	 * @returns true, or the reason the action is not allowed
	 */
	async canExecute(action: TAction): Promise<ValidationResult> {
		const fromState = this.getCurrentStatus()
		const actionsMap = own(this.config.stateActionMap, fromState)
		if (!actionsMap) {
			return `No actions defined for state '${fromState}'`
		}

		const targetState = own(actionsMap, action)
		if (targetState === undefined) {
			return `Action '${action}' not allowed in state '${fromState}'`
		}

		return this.validateTransition(targetState, { action })
	}

	/**
	 * Executes an action with additional data
	 *
	 * @param action The action to execute
	 * @param args Optional or required data for the action depending on `TActionDataMap`
	 * @returns Promise with the execution result
	 */
	async executeAction<A extends TAction>(
		action: A,
		...args: [undefined] extends [ActionEntry<TActionDataMap, A>]
			? [data?: ActionEntry<TActionDataMap, A>]
			: [data: ActionEntry<TActionDataMap, A>]
	): Promise<
		ActionExecutionResult<TState, Awaited<ActionEntry<TActionResultMap, A>>>
	> {
		const fromState = this.getCurrentStatus()
		const actionsMap = own(this.config.stateActionMap, fromState)
		if (!actionsMap) {
			return {
				success: false,
				error: `No actions defined for state '${fromState}'`
			}
		}

		const targetState = own(actionsMap, action)
		if (targetState === undefined) {
			return {
				success: false,
				error: `Action '${action}' not allowed in state '${fromState}'`
			}
		}

		const validationResult = await this.validateTransition(targetState, {
			action
		})
		if (validationResult !== true) {
			return { success: false, error: validationResult }
		}

		const data = args[0] as ActionEntry<TActionDataMap, A>
		const handler = own(this.config.actions, action)

		try {
			const result = (await handler?.(this.item, data)) as
				| Awaited<ActionEntry<TActionResultMap, A>>
				| undefined
			await this.config.onTransition?.(
				this.item,
				fromState,
				targetState,
				action
			)
			if (this.config.applyTransition) {
				this.item[this.stateKey] = targetState as TContext[StateKey<
					TContext,
					TState
				>]
			}
			return { success: true, newState: targetState, result }
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error)
			}
		}
	}

	/**
	 * Validates a transition between states
	 *
	 * @param toState The state transitioning to
	 * @param options When validating a specific action, pass `action` for per-action rules
	 */
	async validateTransition(
		toState: TState,
		options?: ValidateTransitionOptions<TAction>
	): Promise<ValidationResult> {
		const fromState = this.getCurrentStatus()
		const action = options?.action

		// If states are the same and no action is being validated, no transition is needed
		if (fromState === toState && action === undefined) return true

		// Check if transition is allowed in the state machine.
		// Self-actions declared in stateActionMap stay allowed even when an
		// explicit stateTransitions table omits self-edges.
		const allowedTransitions = own(this.transitions, fromState) ?? []
		const isDeclaredSelfAction =
			fromState === toState &&
			action !== undefined &&
			own(own(this.config.stateActionMap, fromState), action) === toState

		if (!isDeclaredSelfAction && !allowedTransitions.includes(toState)) {
			return `Invalid transition from '${fromState}' to '${toState}'`
		}

		// Run global validator if provided
		if (this.config.globalValidator) {
			const globalResult = await this.config.globalValidator(
				this.item,
				fromState,
				toState,
				action
			)
			if (globalResult !== true) {
				return globalResult
			}
		}

		// Run state-specific validator if provided
		const stateValidator = own(this.config.validators, toState)
		if (stateValidator) {
			const stateResult = await stateValidator(
				this.item,
				fromState,
				toState,
				action
			)
			if (stateResult !== true) {
				return stateResult
			}
		}

		// Run action-specific validator if validating a specific action
		const actionValidator =
			action !== undefined
				? own(this.config.actionValidators, action)
				: undefined
		if (actionValidator) {
			return await actionValidator(this.item, fromState, toState, action)
		}

		return true
	}

	/**
	 * Get all states in the state machine
	 */
	getStates(): TState[] {
		return Object.keys(this.transitions) as TState[]
	}

	/**
	 * Get initial state of the state machine
	 * @returns The initial state
	 */
	getInitialState(): TState | undefined {
		return this.config.initialState ?? this.getStates()[0]
	}
}

export interface StateMachineFactory<
	TState extends string,
	TAction extends string,
	TContext,
	TActionDataMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>,
	TActionResultMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>
> {
	config: StateMachineConfig<
		TState,
		TAction,
		TContext,
		TActionDataMap,
		TActionResultMap
	> & {
		stateTransitions: Record<TState, readonly TState[]>
	}
	for: (
		item: TContext,
		stateKey: StateKey<TContext, TState>
	) => SimpleStateMachine<
		TState,
		TAction,
		TContext,
		TActionDataMap,
		TActionResultMap
	>
	/** The states that may move to `to`. */
	sourcesFor: (to: TState) => TState[]
	/** The states whose `stateActionMap` has `action`. */
	sourcesForAction: (action: TAction) => TState[]
}

/**
 * Defines a state machine config once and binds it to items on demand
 *
 * @example
 * const orderMachine = createStateMachine<Status, Action, Order>(config)
 * const machine = orderMachine.for(order, 'status')
 * // a guarded write outside the machine
 * await db.order.updateMany({
 *   where: { id, status: { in: orderMachine.sourcesFor('SHIPPED') } },
 *   data: { status: 'SHIPPED' }
 * })
 */
export function createStateMachine<
	TState extends string,
	TAction extends string,
	TContext,
	TActionDataMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>,
	TActionResultMap extends Partial<Record<TAction, unknown>> = Record<
		TAction,
		unknown
	>
>(
	config: StateMachineConfig<
		TState,
		TAction,
		TContext,
		TActionDataMap,
		TActionResultMap
	>
): StateMachineFactory<
	TState,
	TAction,
	TContext,
	TActionDataMap,
	TActionResultMap
> {
	const transitions = transitionsOf(config)
	// The effective table, so `machine.config.stateTransitions` is always set.
	const resolved = { ...config, stateTransitions: transitions }

	const sourcesByState = new Map<TState, TState[]>()
	for (const from of Object.keys(transitions) as TState[]) {
		for (const to of transitions[from]) {
			let list = sourcesByState.get(to)
			if (!list) {
				list = [from]
				sourcesByState.set(to, list)
			} else if (list[list.length - 1] !== from) {
				list.push(from)
			}
		}
	}

	const sourcesByAction = new Map<TAction, TState[]>()
	for (const from of Object.keys(config.stateActionMap) as TState[]) {
		for (const [action, target] of Object.entries(
			config.stateActionMap[from]
		) as [TAction, TState | undefined][]) {
			if (target === undefined) continue
			let list = sourcesByAction.get(action)
			if (!list) {
				list = [from]
				sourcesByAction.set(action, list)
			} else {
				list.push(from)
			}
		}
	}

	return {
		config: resolved,
		for: (item, stateKey) => new SimpleStateMachine(resolved, item, stateKey),
		sourcesFor: (to) => {
			const list = sourcesByState.get(to)
			return list ? [...list] : []
		},
		sourcesForAction: (action) => {
			const list = sourcesByAction.get(action)
			return list ? [...list] : []
		}
	}
}

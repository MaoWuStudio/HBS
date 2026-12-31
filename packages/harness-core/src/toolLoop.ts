// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_HARNESS_CONFIG } from './defaultConfig.js'
import { serializeCanonicalJson } from './cache.js'
import { isJsonObject, cloneJsonValue } from './json.js'
import {
  assertObjectJsonSchema,
  validateObjectJsonSchema,
} from './schema.js'
import { normalizeToolResult } from './runtimeValues.js'
import { createLinkedAbortController } from './runtimeServices.js'
import { HarnessToolScheduler } from './toolScheduler.js'
import type {
  HarnessSchemaValidationResult,
  HarnessTool,
  HarnessToolCall,
  HarnessToolExecutionContext,
  HarnessToolResult,
  JsonObject,
} from './types.js'

export interface HarnessToolLoopLimits {
  readonly maxModelTurns: number | null
  readonly maxToolCallsPerModelTurn: number | null
  readonly maxToolExecutions: number | null
  readonly maxIdenticalCallsPerTurn: number | null
}

export interface CreateHarnessToolLoopOptions {
  readonly contextWindow?: HarnessToolExecutionContext['contextWindow']
  readonly onProgress?: (callId: string, progress: JsonObject, modelTurn: number, parentCallId?: string) => void
  readonly emitMessage?: (text: string) => Promise<void>
  readonly waitForTools?: HarnessToolExecutionContext['waitForTools']
  readonly sessionId: string
  readonly turnId: string
  readonly tools: readonly HarnessTool[]
  readonly limits?: Partial<HarnessToolLoopLimits>
  readonly signal?: AbortSignal
  readonly nestedObserver?: Readonly<{
    started: (call: Readonly<HarnessToolCall>, parentCallId: string, modelTurn: number) => void | Promise<void>
    settled: (settlement: Readonly<HarnessToolCallSettlement>, parentCallId: string, modelTurn: number) => void | Promise<void>
  }>
  readonly readToolResult?: HarnessToolExecutionContext['readToolResult']
}

export interface HarnessModelTurnLease {
  readonly modelTurn: number
}

export interface HarnessToolCallSettlement {
  readonly call: Readonly<HarnessToolCall>
  readonly result: Readonly<HarnessToolResult>
  /** True only when the tool's execute function was actually entered. */
  readonly executed: boolean
}

export interface HarnessToolBatchOutcome {
  readonly lease: HarnessModelTurnLease
  readonly executionMode: 'none' | 'serial' | 'parallel' | 'mixed'
  readonly settlements: readonly Readonly<HarnessToolCallSettlement>[]
}

export interface HarnessToolLoopSnapshot {
  readonly modelTurns: number
  readonly toolCalls: number
  readonly toolExecutions: number
}

export type HarnessToolLoopProtocolErrorCode =
  | 'duplicate_tool_call_id'
  | 'invalid_model_turn_lease'
  | 'invalid_tool_call_id'
  | 'invalid_tool_call_payload'
  | 'model_turn_limit_exceeded'
  | 'model_turn_payload_changed'

export class HarnessToolLoopProtocolError extends Error {
  constructor(
    readonly code: HarnessToolLoopProtocolErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'HarnessToolLoopProtocolError'
  }
}

interface LeaseState {
  availableTools?: ReadonlySet<string>
  nestedCallCount?: number
  callCount?: number
  payloadKey?: string
  outcome?: Promise<Readonly<HarnessToolBatchOutcome>>
}

type PlannedCall =
  | Readonly<{
      kind: 'settled'
      call: Readonly<HarnessToolCall>
      result: Readonly<HarnessToolResult>
    }>
  | Readonly<{
      kind: 'execute'
      call: Readonly<HarnessToolCall>
      arguments: JsonObject
      tool: HarnessTool
    }>

type ExecutionRaceResult =
  | Readonly<{ kind: 'result'; result: HarnessToolResult }>
  | Readonly<{ kind: 'error'; error: unknown }>
  | Readonly<{ kind: 'cancelled' }>

const TOOL_LOOP_DEFAULT_LIMITS: Readonly<HarnessToolLoopLimits> = Object.freeze({
  maxModelTurns: DEFAULT_HARNESS_CONFIG.toolLoop.maxModelTurns,
  maxToolCallsPerModelTurn: DEFAULT_HARNESS_CONFIG.toolLoop.maxToolCallsPerModelTurn,
  maxToolExecutions: DEFAULT_HARNESS_CONFIG.toolLoop.maxToolExecutions,
  maxIdenticalCallsPerTurn: DEFAULT_HARNESS_CONFIG.toolLoop.maxIdenticalCallsPerTurn,
})

function positiveLimit(value: number | null | undefined, fallback: number | null, label: string): number | null {
  if (value === undefined) return fallback
  if (value === null) return null
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer.`)
  }
  return value
}

function resolveLimits(
  input: Partial<HarnessToolLoopLimits> | undefined,
): Readonly<HarnessToolLoopLimits> {
  return Object.freeze({
    maxModelTurns: positiveLimit(
      input?.maxModelTurns,
      TOOL_LOOP_DEFAULT_LIMITS.maxModelTurns,
      'maxModelTurns',
    ),
    maxToolCallsPerModelTurn: positiveLimit(
      input?.maxToolCallsPerModelTurn,
      TOOL_LOOP_DEFAULT_LIMITS.maxToolCallsPerModelTurn,
      'maxToolCallsPerModelTurn',
    ),
    maxToolExecutions: positiveLimit(
      input?.maxToolExecutions,
      TOOL_LOOP_DEFAULT_LIMITS.maxToolExecutions,
      'maxToolExecutions',
    ),
    maxIdenticalCallsPerTurn: input?.maxIdenticalCallsPerTurn === undefined
      ? TOOL_LOOP_DEFAULT_LIMITS.maxIdenticalCallsPerTurn
      : input.maxIdenticalCallsPerTurn === null
        ? null
        : positiveLimit(input.maxIdenticalCallsPerTurn, 1, 'maxIdenticalCallsPerTurn'),
  })
}

function requireIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value
}

function payloadKey(calls: readonly Readonly<HarnessToolCall>[]): string {
  try {
    return `[${calls.map((call) => {
      if (
        typeof call.id !== 'string'
        || typeof call.name !== 'string'
        || typeof call.argumentsJson !== 'string'
        || (call.arguments !== null && !isJsonObject(call.arguments))
      ) {
        throw new TypeError('invalid call payload')
      }
      return serializeCanonicalJson({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        argumentsJson: call.argumentsJson,
        ...(call.async === undefined ? {} : { async: call.async }),
      })
    }).join(',')}]`
  } catch {
    throw new HarnessToolLoopProtocolError(
      'invalid_tool_call_payload',
      'The model turn contains a non-JSON or unreadable tool-call payload.',
    )
  }
}

function identicalCallKey(call: Readonly<HarnessToolCall>): string {
  return serializeCanonicalJson({
    name: call.name,
    arguments: call.arguments,
  })
}

function assertUniqueCallIds(calls: readonly Readonly<HarnessToolCall>[]): void {
  const seen = new Set<string>()
  for (const call of calls) {
    if (typeof call.id !== 'string' || !call.id.trim()) {
      throw new HarnessToolLoopProtocolError(
        'invalid_tool_call_id',
        'Every tool call must have a non-empty ID.',
      )
    }
    if (seen.has(call.id)) {
      throw new HarnessToolLoopProtocolError(
        'duplicate_tool_call_id',
        `The model turn repeats tool-call ID ${JSON.stringify(call.id)}.`,
      )
    }
    seen.add(call.id)
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return typeof error === 'string' && error.trim() ? error : 'Unknown tool failure.'
}

function cancelledMessage(signal: AbortSignal): string {
  const reason = signal.reason
  if (reason instanceof Error && reason.message.trim()) return reason.message
  if (typeof reason === 'string' && reason.trim()) return reason
  return 'Tool execution was cancelled.'
}

function syntheticResult(
  status: 'failed' | 'cancelled' | 'indeterminate',
  code: string,
  message: string,
  metadata: JsonObject = {},
): Readonly<HarnessToolResult> {
  return Object.freeze({
    status,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text: message })]),
    metadata: Object.freeze({ code, ...metadata }),
    retryable: false,
  })
}

function validationMetadata(result: HarnessSchemaValidationResult): JsonObject {
  return {
    issues: result.issues.map((issue) => ({
      path: issue.path,
      code: issue.code,
      message: issue.message,
    })),
    truncated: result.truncated,
  }
}

function invalidArgumentsResult(
  toolName: string,
  result: HarnessSchemaValidationResult,
): Readonly<HarnessToolResult> {
  const summary = `Arguments for tool ${JSON.stringify(toolName)} are invalid`
  const issues = result.issues.map(({ path, message }) => `${path || '$'}: ${message}`)
  const message = issues.length === 1
    ? `${summary} at ${issues[0]}.`
    : [`${summary}.`, ...issues].join('\n')
  return syntheticResult(
    'failed',
    'invalid_tool_arguments',
    result.truncated ? `${message}\nValidation stopped at its configured bound.` : message,
    validationMetadata(result),
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class HarnessToolLoop {
  readonly limits: Readonly<HarnessToolLoopLimits>

  private readonly sessionId: string
  private readonly turnId: string
  private readonly signal: AbortSignal
  private readonly tools = new Map<string, HarnessTool>()
  // A caller holding a live lease can still retrieve the exact same outcome.
  // The loop itself need not keep completed results from earlier leases alive.
  private readonly leases = new WeakMap<HarnessModelTurnLease, LeaseState>()
  private readonly streamed = new WeakMap<HarnessModelTurnLease, Readonly<HarnessToolCallSettlement>>()
  private readonly identicalCallCounts = new Map<string, number>()
  private modelTurns = 0
  private toolCalls = 0
  private toolExecutions = 0
  private executionReservations = 0
  private readonly scheduler = new HarnessToolScheduler()
  private readonly nestedOrchestrationScheduler = new HarnessToolScheduler()
  private readonly nestedObserver: CreateHarnessToolLoopOptions['nestedObserver']
  private readonly readToolResult: CreateHarnessToolLoopOptions['readToolResult']
  private readonly emitMessage: CreateHarnessToolLoopOptions['emitMessage']
  private readonly waitForTools: CreateHarnessToolLoopOptions['waitForTools']
  private readonly onProgress: CreateHarnessToolLoopOptions['onProgress']
  private readonly contextWindow: CreateHarnessToolLoopOptions['contextWindow']

  constructor(options: Readonly<CreateHarnessToolLoopOptions>) {
    this.sessionId = requireIdentifier(options.sessionId, 'sessionId')
    this.turnId = requireIdentifier(options.turnId, 'turnId')
    this.signal = options.signal ?? new AbortController().signal
    this.limits = resolveLimits(options.limits)
    this.nestedObserver = options.nestedObserver
    this.readToolResult = options.readToolResult
    this.emitMessage = options.emitMessage
    this.waitForTools = options.waitForTools
    this.onProgress = options.onProgress
    this.contextWindow = options.contextWindow

    for (const tool of options.tools) {
      const name = requireIdentifier(tool.name, 'Tool name')
      if (this.tools.has(name)) {
        throw new TypeError(`Duplicate tool name: ${name}`)
      }
      if (tool.modelVisibility !== undefined && tool.modelVisibility !== 'direct' && tool.modelVisibility !== 'programmatic') {
        throw new TypeError(`Tool ${JSON.stringify(name)} has an unknown model visibility.`)
      }
      if (tool.schemaValidation === 'host') {
        if (!isJsonObject(tool.inputSchema) || tool.inputSchema.type !== 'object' || typeof tool.validate !== 'function') {
          throw new TypeError(`Tool ${JSON.stringify(name)} requires an object JSON Schema and a Host validator.`)
        }
      } else {
        if (tool.schemaValidation !== undefined) throw new TypeError(`Tool ${JSON.stringify(name)} has an unknown schema validation owner.`)
        assertObjectJsonSchema(tool.inputSchema)
      }
      this.tools.set(name, tool)
    }
  }

  beginModelTurn(availableToolNames?: readonly string[]): HarnessModelTurnLease {
    if (availableToolNames && (new Set(availableToolNames).size !== availableToolNames.length || availableToolNames.some((name) => !this.tools.has(name)))) {
      throw new TypeError('A model turn can only activate a unique subset of registered tools.')
    }
    if (this.limits.maxModelTurns !== null && this.modelTurns >= this.limits.maxModelTurns) {
      throw new HarnessToolLoopProtocolError(
        'model_turn_limit_exceeded',
        `The tool loop exceeded its ${this.limits.maxModelTurns}-turn model budget.`,
      )
    }
    this.modelTurns += 1
    const lease = Object.freeze({ modelTurn: this.modelTurns })
    this.leases.set(lease, availableToolNames ? { availableTools: new Set(availableToolNames) } : {})
    return lease
  }

  /** Only one synchronous, direct call can own an incremental lease. A budget
   * on a complete batch cannot be evaluated from its prefix, so wait for it. */
  openCommandStream(lease: HarnessModelTurnLease, name: string, callId: string) {
    const tool = this.tools.get(name)
    const state = this.leases.get(lease)
    if (!state || state.payloadKey !== undefined || !tool?.openCommandStream || tool.async
      || tool.executionKind || tool.modelVisibility === 'programmatic' || tool.concurrency === 'parallel_safe'
      || (state.availableTools && !state.availableTools.has(name))
      || this.limits.maxIdenticalCallsPerTurn !== null || this.limits.maxToolExecutions !== null
      || this.limits.maxToolCallsPerModelTurn !== null) return
    const linked = createLinkedAbortController([this.signal])
    const signal = linked.controller.signal
    let units = 0
    let executed = false
    let closed = false
    const handler = tool.openCommandStream({
      sessionId: this.sessionId, turnId: this.turnId, modelTurn: lease.modelTurn, callId, signal,
      execute: async args => {
        if (closed || signal.aborted) throw new Error('Command stream closed')
        const id = callId + '/part/' + (++units)
        const call = { name, id, arguments: args, argumentsJson: JSON.stringify(args) }
        const plan = this.reservePlan(await this.planCall(call, state.availableTools))
        if (plan.kind === 'settled') return plan.result
        const result = await this.scheduler.run(false, release =>
          this.executeCall(lease, call, plan.tool, plan.arguments, signal, undefined, release))
        executed ||= result.executed
        return result.result
      },
    })
    if (!handler) { linked.dispose(); return }
    return {
      name, callId,
      get started() { return units > 0 },
      append: (delta: string) => handler.append(delta),
      finish: async (call: Readonly<HarnessToolCall>) => {
        if (call.id !== callId || call.name !== name || call.async || !call.arguments
          || (await this.planCall(call, state.availableTools)).kind !== 'execute') {
          throw new Error('Invalid final command envelope')
        }
        const result = normalizeToolResult(await handler.finish(call))
        closed = true
        linked.dispose()
        this.streamed.set(lease, this.settled(call, result, executed))
      },
      cancel: async () => {
        if (closed) return
        closed = true
        linked.controller.abort()
        linked.dispose()
        await handler.cancel()
      },
    }
  }

  /** A settlement callback runs once per call on the first acceptance of a lease. */
  async acceptToolCalls(
    lease: HarnessModelTurnLease,
    calls: readonly Readonly<HarnessToolCall>[],
    onSettlement?: (settlement: Readonly<HarnessToolCallSettlement>) => void | Promise<void>,
  ): Promise<Readonly<HarnessToolBatchOutcome>> {
    const state = this.leases.get(lease)
    if (!state) {
      throw new HarnessToolLoopProtocolError(
        'invalid_model_turn_lease',
        'The tool-call batch does not belong to a live model-turn lease.',
      )
    }

    const key = payloadKey(calls)
    if (state.payloadKey !== undefined) {
      if (state.payloadKey !== key) {
        throw new HarnessToolLoopProtocolError(
          'model_turn_payload_changed',
          'A settled model-turn lease cannot be reused with a different tool-call payload.',
        )
      }
      return state.outcome!
    }

    assertUniqueCallIds(calls)
    state.payloadKey = key
    state.callCount = calls.length
    this.toolCalls += calls.length
    state.outcome = this.executeBatch(lease, calls, onSettlement)
    return state.outcome
  }

  snapshot(): Readonly<HarnessToolLoopSnapshot> {
    return Object.freeze({
      modelTurns: this.modelTurns,
      toolCalls: this.toolCalls,
      toolExecutions: this.toolExecutions,
    })
  }

  private async executeBatch(
    lease: HarnessModelTurnLease,
    calls: readonly Readonly<HarnessToolCall>[],
    onSettlement?: (settlement: Readonly<HarnessToolCallSettlement>) => void | Promise<void>,
  ): Promise<Readonly<HarnessToolBatchOutcome>> {
    if (calls.length === 0) {
      return Object.freeze({
        lease,
        executionMode: 'none' as const,
        settlements: Object.freeze([]),
      })
    }

    if (this.limits.maxToolCallsPerModelTurn !== null && calls.length > this.limits.maxToolCallsPerModelTurn) {
      const settlements = calls.map((call) => this.settled(
        call,
        syntheticResult(
          'failed',
          'tool_call_limit_exceeded',
          `The model turn exceeds its ${this.limits.maxToolCallsPerModelTurn}-call tool budget.`,
        ),
        false,
      ))
      for (const settlement of settlements) await onSettlement?.(settlement)
      return Object.freeze({
        lease,
        executionMode: 'none' as const,
        settlements: Object.freeze(settlements),
      })
    }

    const committed = this.streamed.get(lease)
    if (committed) {
      if (calls.length !== 1 || payloadKey(calls) !== payloadKey([committed.call])) {
        throw new HarnessToolLoopProtocolError('model_turn_payload_changed', 'A streamed command cannot be replaced or replayed.')
      }
      await onSettlement?.(committed)
      return Object.freeze({ lease, executionMode: 'serial' as const, settlements: Object.freeze([committed]) })
    }

    const planned: PlannedCall[] = []
    try {
      for (const call of calls) {
        planned.push(await this.planCall(call, this.leases.get(lease)!.availableTools))
      }
    } catch (error) {
      // Planning precedes every executor. Return the local failure to the model
      // with every persisted call settled; no target effect is unknown here.
      const settlements = calls.map(call => this.settled(call, syntheticResult(
        'failed', 'tool_batch_not_started', errorMessage(error),
      ), false))
      for (const settlement of settlements) await onSettlement?.(settlement)
      return Object.freeze({ lease, executionMode: 'none' as const, settlements: Object.freeze(settlements) })
    }

    const groups: PlannedCall[][] = []
    let parallelGroup: PlannedCall[] | undefined
    for (const plan of planned) {
      if (plan.call.async) continue
      if (this.tools.get(plan.call.name)?.concurrency === 'parallel_safe') {
        if (!parallelGroup) groups.push(parallelGroup = [])
        parallelGroup.push(plan)
      } else {
        parallelGroup = undefined
        groups.push([plan])
      }
    }
    const executePlan = async (candidate: PlannedCall): Promise<Readonly<HarnessToolCallSettlement>> => {
      const plan = this.reservePlan(candidate)
      const settlement = plan.kind === 'settled'
        ? this.settled(plan.call, plan.result, false)
        : await (plan.tool.executionKind === 'orchestration' || plan.tool.executionKind === 'interaction'
          ? this.executeCall(lease, plan.call, plan.tool, plan.arguments)
          : this.scheduler.run(plan.tool.concurrency === 'parallel_safe', release => this.executeCall(lease, plan.call, plan.tool, plan.arguments, this.signal, undefined, release)))
      await onSettlement?.(settlement)
      return settlement
    }

    const settlements: Readonly<HarnessToolCallSettlement>[] = []
    const asynchronous = planned.filter(plan => plan.call.async).map(executePlan)
    // Attach rejection handlers immediately while synchronous groups execute.
    const asynchronousOutcomes = Promise.allSettled(asynchronous)
    const executingGroupSizes: number[] = []
    for (const group of groups) {
      // Drain each contiguous group, including durable settlement callbacks,
      // before admitting work past a serial barrier.
      const completed = await Promise.allSettled(group.map(plan => executePlan(plan)))
      let executed = 0
      for (const outcome of completed) {
        if (outcome.status === 'rejected') throw outcome.reason
        settlements.push(outcome.value)
        if (outcome.value.executed) executed += 1
      }
      if (executed) executingGroupSizes.push(executed)
    }
    for (const outcome of await asynchronousOutcomes) {
      if (outcome.status === 'rejected') throw outcome.reason
      settlements.push(outcome.value)
      if (outcome.value.executed) executingGroupSizes.push(1)
    }
    const executionMode = executingGroupSizes.length === 0 ? 'none' as const
      : !executingGroupSizes.some(size => size > 1) ? 'serial' as const
        : executingGroupSizes.length === 1 ? 'parallel' as const : 'mixed' as const

    return Object.freeze({
      lease,
      executionMode,
      settlements: Object.freeze([...settlements]),
    })
  }

  private settled(
    call: Readonly<HarnessToolCall>,
    result: Readonly<HarnessToolResult>,
    executed: boolean,
  ): Readonly<HarnessToolCallSettlement> {
    const defaults = this.tools.get(call.name)?.resultMetadata
    if (defaults) result = Object.freeze({ ...result, metadata: Object.freeze({ ...defaults, ...result.metadata }) })
    return Object.freeze({ call, result, executed })
  }

  private async planCall(
    call: Readonly<HarnessToolCall>, availableTools?: ReadonlySet<string>, source: 'model' | 'programmatic' = 'model',
  ): Promise<PlannedCall> {
    if (this.signal.aborted) {
      return Object.freeze({
        kind: 'settled',
        call,
        result: syntheticResult(
          'cancelled',
          'tool_execution_cancelled',
          cancelledMessage(this.signal),
        ),
      })
    }

    const tool = this.tools.get(call.name)
    if (tool && availableTools && !availableTools.has(call.name)) return Object.freeze({ kind: 'settled', call,
      result: syntheticResult('failed', 'tool_not_available', `Tool ${JSON.stringify(call.name)} was not available in this model request.`) })
    if (!tool) {
      return Object.freeze({
        kind: 'settled',
        call,
        result: syntheticResult(
          'failed',
          'unknown_tool',
          `Tool ${JSON.stringify(call.name)} is not registered.`,
        ),
      })
    }

    if (source === 'model' && tool.modelVisibility === 'programmatic') return Object.freeze({
      kind: 'settled', call, result: syntheticResult('failed', 'tool_requires_orchestration',
        `Tool ${JSON.stringify(call.name)} is available through programmatic orchestration, not as a direct model tool. Use an available orchestration tool to discover its definition and invoke it.`),
    })

    if (call.arguments === null) {
      return Object.freeze({ kind: 'settled', call, result: syntheticResult(
        'failed', 'invalid_tool_arguments_json',
        `Tool ${JSON.stringify(call.name)} arguments must be valid JSON describing an object. Correct the arguments before calling the tool again.`,
      ) })
    }

    if (tool.schemaValidation !== 'host') {
      assertObjectJsonSchema(tool.inputSchema)
      const schemaResult = validateObjectJsonSchema(tool.inputSchema, call.arguments)
      if (!schemaResult.valid) {
        return Object.freeze({
          kind: 'settled',
          call,
          result: invalidArgumentsResult(tool.name, schemaResult),
        })
      }
    }

    if (tool.validate) {
      let customResult: HarnessSchemaValidationResult
      try {
        customResult = await tool.validate(call.arguments)
      } catch (error) {
        return Object.freeze({
          kind: 'settled',
          call,
          result: syntheticResult(
            this.signal.aborted || isAbortError(error) ? 'cancelled' : 'failed',
            this.signal.aborted || isAbortError(error)
              ? 'tool_execution_cancelled'
              : 'tool_validation_failed',
            this.signal.aborted || isAbortError(error)
              ? cancelledMessage(this.signal)
              : `Validation for tool ${JSON.stringify(tool.name)} failed: ${errorMessage(error)}`,
          ),
        })
      }
      if (!customResult.valid) {
        return Object.freeze({
          kind: 'settled',
          call,
          result: invalidArgumentsResult(tool.name, customResult),
        })
      }
    }

    if (this.signal.aborted) {
      return Object.freeze({
        kind: 'settled',
        call,
        result: syntheticResult(
          'cancelled',
          'tool_execution_cancelled',
          cancelledMessage(this.signal),
        ),
      })
    }
    return Object.freeze({ kind: 'execute', call, arguments: call.arguments, tool })
  }

  private reservePlan(plan: PlannedCall): PlannedCall {
    if (plan.kind === 'settled') return plan
    const key = identicalCallKey(plan.call), count = this.identicalCallCounts.get(key) ?? 0
    if (this.limits.maxIdenticalCallsPerTurn !== null && count >= this.limits.maxIdenticalCallsPerTurn) return {
      kind: 'settled', call: plan.call, result: syntheticResult('failed', 'identical_tool_call_limit_exceeded',
        `The turn exceeds its ${this.limits.maxIdenticalCallsPerTurn}-execution budget for this identical tool call.`),
    }
    if (plan.tool.executionKind !== 'orchestration' && !this.reserveExecution()) return {
      kind: 'settled', call: plan.call, result: syntheticResult('failed', 'tool_execution_limit_exceeded',
        `The turn exceeds its ${this.limits.maxToolExecutions}-execution tool budget.`),
    }
    if (this.limits.maxIdenticalCallsPerTurn !== null) this.identicalCallCounts.set(key, count + 1)
    return plan
  }

  private reserveExecution(): boolean {
    if (
      this.limits.maxToolExecutions !== null
      && this.toolExecutions + this.executionReservations
      >= this.limits.maxToolExecutions
    ) return false
    this.executionReservations += 1
    return true
  }

  private async executeCall(
    lease: HarnessModelTurnLease,
    call: Readonly<HarnessToolCall>,
    tool: HarnessTool,
    argumentsValue: JsonObject,
    signal = this.signal,
    parentCallId?: string,
    releaseReadLock?: () => void,
  ): Promise<Readonly<HarnessToolCallSettlement>> {
    if (tool.executionKind !== 'orchestration') this.executionReservations -= 1
    if (signal.aborted) {
      return this.settled(
        call,
        syntheticResult(
          'cancelled',
          'tool_execution_cancelled',
          cancelledMessage(signal),
        ),
        false,
      )
    }

    if (tool.executionKind !== 'orchestration') this.toolExecutions += 1
    let targetState: 'not_started' | 'started' | undefined
    const interruptedResult = (code: string, message: string, cancelled = false) => targetState === 'not_started'
      ? syntheticResult(cancelled ? 'cancelled' : 'failed', cancelled ? 'tool_execution_cancelled' : code === 'invalid_tool_result_outcome_unknown' ? 'invalid_tool_result' : 'tool_execution_failed', `${message} The target operation did not start.`, { executed: false, targetStarted: false })
      : syntheticResult('indeterminate', code, `${message} Its final outcome is unknown.`, targetState === 'started' ? { targetStarted: true } : {})
    let returned: HarnessToolResult | Promise<HarnessToolResult>
    let finished = false
    try {
      returned = tool.execute({
        ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
        sessionId: this.sessionId,
        turnId: this.turnId,
        modelTurn: lease.modelTurn,
        callId: call.id,
        ...(this.emitMessage ? { emitMessage: this.emitMessage } : {}),
        ...(this.waitForTools ? { waitForTools: this.waitForTools } : {}),
        ...(call.async === undefined ? {} : { async: call.async }),
        ...(parentCallId === undefined ? {} : { parentCallId }),
        arguments: argumentsValue,
        signal,
        ...(releaseReadLock && { releaseReadLock }),
        reportTargetState: state => { if (targetState !== 'started') targetState = state },
        reportProgress: progress => {
          if (finished || signal.aborted || !this.onProgress || !isJsonObject(progress)) return
          try {
            this.onProgress(call.id, cloneJsonValue(progress), lease.modelTurn, parentCallId)
          } catch {
            // Progress telemetry is advisory; never fail a running tool execution over progress cloning.
          }
        },
        availableToolNames: Object.freeze([...(this.leases.get(lease)!.availableTools ?? this.tools.keys())]),
        ...(this.readToolResult ? { readToolResult: this.readToolResult } : {}),
        ...(tool.executionKind === 'orchestration' ? { invokeTool: (child, childSignal) => this.invokeNestedTool(
          lease, call, child, childSignal && childSignal !== signal ? AbortSignal.any([signal, childSignal]) : signal, parentCallId,
        ) } : {}),
      })
    } catch (error) {
      finished = true
      return this.settled(
        call,
        interruptedResult(
          'tool_execution_outcome_unknown',
          `Tool ${JSON.stringify(tool.name)} failed in its handler: ${errorMessage(error)}`,
        ),
        true,
      )
    }

    let removeAbortListener = () => {}
    const cancelled = new Promise<ExecutionRaceResult>((resolve) => {
      const onAbort = () => resolve({ kind: 'cancelled' })
      signal.addEventListener('abort', onAbort, { once: true })
      removeAbortListener = () => signal.removeEventListener('abort', onAbort)
    })
    const execution = Promise.resolve(returned).then<
      ExecutionRaceResult,
      ExecutionRaceResult
    >(
      (result) => ({ kind: 'result', result }),
      (error: unknown) => ({ kind: 'error', error }),
    )

    try {
      const outcome = tool.executionKind === 'orchestration' ? await execution : await Promise.race([execution, cancelled])
      if (outcome.kind === 'cancelled') {
        return this.settled(
          call,
          interruptedResult(
            'tool_execution_outcome_unknown',
            cancelledMessage(signal),
            true,
          ),
          true,
        )
      }
      if (outcome.kind === 'error') {
        return this.settled(
          call,
          interruptedResult(
            'tool_execution_outcome_unknown',
            `Tool ${JSON.stringify(tool.name)} failed in its handler: ${errorMessage(outcome.error)}`,
          ),
          true,
        )
      }
      let result: HarnessToolResult
      try {
        result = normalizeToolResult(outcome.result)
      } catch {
        return this.settled(
          call,
          interruptedResult(
            'invalid_tool_result_outcome_unknown',
            `Tool ${JSON.stringify(tool.name)} returned an invalid result.`,
          ),
          true,
        )
      }
      return this.settled(call, result, true)
    } finally {
      finished = true
      removeAbortListener()
    }
  }

  private async invokeNestedTool(
    lease: HarnessModelTurnLease, parent: Readonly<HarnessToolCall>, child: Readonly<HarnessToolCall>, signal: AbortSignal,
    rootCallId?: string,
  ): Promise<Readonly<HarnessToolResult>> {
    const linked = createLinkedAbortController([this.signal, signal])
    const state = this.leases.get(lease)!
    this.toolCalls += 1
    state.nestedCallCount = (state.nestedCallCount ?? 0) + 1
    const callOrdinal = state.nestedCallCount + state.callCount!
    const clonedArguments = child.arguments === null || !isJsonObject(child.arguments)
      ? null
      : cloneJsonValue(child.arguments)
    const call = Object.freeze({
      ...child,
      arguments: clonedArguments,
      ...(clonedArguments === null ? {} : { argumentsJson: serializeCanonicalJson(clonedArguments) }),
    })
    // Persist every nested receipt under the original model call, including a
    // command invoked by a catalog-only Host tool. This preserves replay pairing.
    const sourceCallId = rootCallId ?? parent.id
    const tool = this.tools.get(call.name)
    const deferredOrchestration = tool?.executionKind === 'orchestration'
      && tool.modelVisibility === 'programmatic' && rootCallId === undefined
    const execute = async (releaseReadLock?: () => void) => {
      await this.nestedObserver?.started(call, sourceCallId, lease.modelTurn)
      let plan = await this.planCall(call, state.availableTools, 'programmatic')
      if (linked.controller.signal.aborted) plan = { kind: 'settled', call, result: syntheticResult('cancelled', 'tool_execution_cancelled', cancelledMessage(linked.controller.signal)) }
      if (plan.kind === 'execute' && plan.tool.executionKind === 'orchestration' && !deferredOrchestration) {
        plan = { kind: 'settled', call, result: syntheticResult('failed', 'nested_orchestration_not_available', 'Only a top-level entry point can invoke a programmatic orchestration tool.') }
      }
      if (plan.kind === 'execute' && this.limits.maxToolCallsPerModelTurn !== null
          && callOrdinal > this.limits.maxToolCallsPerModelTurn) {
        plan = { kind: 'settled', call, result: syntheticResult('failed', 'tool_call_limit_exceeded', 'The model turn exceeds its explicit tool-call budget.') }
      }
      plan = this.reservePlan(plan)
      const settlement = plan.kind === 'settled' ? this.settled(call, plan.result, false)
        : await this.executeCall(lease, call, plan.tool, plan.arguments, linked.controller.signal, sourceCallId, deferredOrchestration ? undefined : releaseReadLock)
      await this.nestedObserver?.settled(settlement, sourceCallId, lease.modelTurn)
      return settlement.result
    }
    // Serialize composite tools with their peers without holding the scheduler
    // their own leaves need. Recursion is rejected before executing a handler.
    const scheduler = deferredOrchestration ? this.nestedOrchestrationScheduler : this.scheduler
    try { return await scheduler.run(tool?.concurrency === 'parallel_safe', execute) }
    finally { linked.dispose() }
  }
}

export function createHarnessToolLoop(
  options: Readonly<CreateHarnessToolLoopOptions>,
): HarnessToolLoop {
  return new HarnessToolLoop(options)
}

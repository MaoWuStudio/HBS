// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'crypto'
import path from 'path'
import {
  buildRuntimeCommandHostFullAccessAttemptTruth,
  deriveRuntimeCommandHostFullAccessDisposition,
  isRuntimeCommandTerminationIntentReasonCode,
  RuntimeCommandFactError,
  type RuntimeCommandAggregate,
  type RuntimeCommandCapabilityName,
  type RuntimeCommandFactBinding,
  type RuntimeCommandHostDirectResultPayload,
  type RuntimeCommandLifecycleEventType,
  type RuntimeCommandProcessRunnerKind,
  type RuntimeCommandSafeExecutionProfile,
  type RuntimeCommandTerminationIntentReasonCode,
  type RuntimeCommandTransitionPayload,
} from '@shared/commands/runtimeCommandFactSpine'
import type { RuntimeCommandFactStore } from './runtime-command-fact-store'
import type { RuntimeCommandOutboxProjector } from './runtime-command-outbox-projector'
import type {
  RuntimeCommandExecutionCredentialFactory,
  RuntimeCommandPreparedExecutionCredential,
} from './runtime-command-execution-credential'
import type { RuntimeCommandExecutionLeaseBinding } from '@shared/commands/runtimeCommandExecutionIdentity'

export type RuntimeCommandFactReadiness =
  | 'uninitialized'
  | 'recovering'
  | 'ready'
  | 'unavailable'

export interface RuntimeCommandHostPrepareInput {
  capabilityId: string
  capabilityName: RuntimeCommandCapabilityName
  runnerKind: RuntimeCommandProcessRunnerKind
  sessionId?: string
  workspacePath: string
  normalizedIntent: unknown
  safeExecutionProfile: RuntimeCommandSafeExecutionProfile
  preparedExecution?: RuntimeCommandPreparedExecutionCredential
}

export interface RuntimeCommandRecoverySummary {
  status: 'ready' | 'unavailable'
  reasonCode?: string
  orphaned: number
  projected: number
  blocked: number
  pending: number
  retained: number
  settled: number
}

export type RuntimeCommandFactRecoveryDecision =
  | { action: 'retain' }
  | { action: 'settle'; payload: RuntimeCommandTransitionPayload }
  | {
      action: 'orphan_unknown'
      terminationIntentReasonCode?: RuntimeCommandTerminationIntentReasonCode
    }

export interface RuntimeCommandFactCoordinator {
  readiness(): RuntimeCommandFactReadiness
  unavailableReason?(): string | undefined
  initializeAndRecover(): RuntimeCommandRecoverySummary
  prepareExecutionCredential?(): Promise<RuntimeCommandPreparedExecutionCredential | undefined>
  prepare(input: RuntimeCommandHostPrepareInput): RuntimeCommandFactBinding
  bindExistingBackground(commandId: string): RuntimeCommandFactBinding
  dispose?(): void
}

const RECOVERY_BATCH_LIMIT = 500
const LIVE_OUTBOX_BATCH_LIMIT = 100
const LIVE_OUTBOX_RETRY_INITIAL_MS = 100
const LIVE_OUTBOX_RETRY_MAX_MS = 5_000

export function createRuntimeCommandFactCoordinator(input: {
  store: RuntimeCommandFactStore
  projector: RuntimeCommandOutboxProjector
  executionCredentialFactory?: RuntimeCommandExecutionCredentialFactory
  recoveryDecisions?: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision>
  createCommandId?: () => string
  now?: () => string
}): RuntimeCommandFactCoordinator {
  const createCommandId = input.createCommandId ?? (() => `runtime-command-${randomUUID()}`)
  const now = input.now ?? (() => new Date().toISOString())
  let state: RuntimeCommandFactReadiness = 'uninitialized'
  let unavailableReasonCode: string | undefined
  let disposed = false
  let liveProjectionRetryTimer: ReturnType<typeof setTimeout> | undefined
  let liveProjectionRetryDelayMs = LIVE_OUTBOX_RETRY_INITIAL_MS
  const mintedExecutionCredentials = new WeakSet<RuntimeCommandPreparedExecutionCredential>()

  function clearLiveProjectionRetry(): void {
    if (liveProjectionRetryTimer !== undefined) {
      clearTimeout(liveProjectionRetryTimer)
      liveProjectionRetryTimer = undefined
    }
  }

  function makeUnavailable(reasonCode = 'runtime_command_fact_spine_unavailable'): void {
    unavailableReasonCode ??= reasonCode
    state = 'unavailable'
    clearLiveProjectionRetry()
  }

  function scheduleLiveProjectionRetry(): void {
    if (state !== 'ready' || liveProjectionRetryTimer !== undefined) return
    const delayMs = liveProjectionRetryDelayMs
    liveProjectionRetryDelayMs = Math.min(
      LIVE_OUTBOX_RETRY_MAX_MS,
      liveProjectionRetryDelayMs * 2,
    )
    liveProjectionRetryTimer = setTimeout(() => {
      liveProjectionRetryTimer = undefined
      projectLiveOutbox()
    }, delayMs)
    unrefTimer(liveProjectionRetryTimer)
  }

  function projectLiveOutbox(): void {
    if (state !== 'ready') return
    try {
      const drained = input.projector.drainPending(LIVE_OUTBOX_BATCH_LIMIT)
      if (drained.pending > 0 || input.store.listPendingOutbox(1).length > 0) {
        scheduleLiveProjectionRetry()
        return
      }
      clearLiveProjectionRetry()
      liveProjectionRetryDelayMs = LIVE_OUTBOX_RETRY_INITIAL_MS
    } catch {
      scheduleLiveProjectionRetry()
    }
  }

  function initializeAndRecover(): RuntimeCommandRecoverySummary {
    if (disposed) {
      return {
        status: 'unavailable',
        reasonCode: unavailableReasonCode ?? 'runtime_command_fact_spine_unavailable',
        orphaned: 0,
        projected: 0,
        blocked: 0,
        pending: 0,
        retained: 0,
        settled: 0,
      }
    }
    clearLiveProjectionRetry()
    liveProjectionRetryDelayMs = LIVE_OUTBOX_RETRY_INITIAL_MS
    unavailableReasonCode = undefined
    state = 'recovering'
    const summary: RuntimeCommandRecoverySummary = {
      status: 'unavailable',
      orphaned: 0,
      projected: 0,
      blocked: 0,
      pending: 0,
      retained: 0,
      settled: 0,
    }
    try {
      input.store.ensureSchema()
      drainRecoveryOutbox(input.projector, summary)
      reconcileLateTerminalOrphans(input.store, now, summary, input.recoveryDecisions)
      reconcileNonterminalCommands(input.store, now, summary, input.recoveryDecisions)
      drainRecoveryOutbox(input.projector, summary)
      state = 'ready'
      summary.status = 'ready'
      if (summary.pending > 0) scheduleLiveProjectionRetry()
      return summary
    } catch (error) {
      const reasonCode = safeRecoveryErrorCode(error)
      makeUnavailable(reasonCode)
      summary.status = 'unavailable'
      summary.reasonCode = reasonCode
      return summary
    }
  }

  function assertReady(): void {
    if (state === 'ready') return
    if (unavailableReasonCode) {
      throw Object.assign(new Error(unavailableReasonCode), { code: unavailableReasonCode })
    }
    throw new RuntimeCommandFactError('runtime_command_fact_spine_unavailable')
  }

  async function prepareExecutionCredential(): Promise<RuntimeCommandPreparedExecutionCredential | undefined> {
    assertReady()
    if (!input.executionCredentialFactory) {
      return undefined
    }
    const prepared = await input.executionCredentialFactory.prepare()
    mintedExecutionCredentials.add(prepared)
    return prepared
  }

  function prepare(hostInput: RuntimeCommandHostPrepareInput): RuntimeCommandFactBinding {
    assertReady()

    try {
      const observedAt = normalizeTimestamp(now())
      const workspaceIdentity = normalizeWorkspaceIdentity(hostInput.workspacePath)
      const safeProfileJson = canonicalHostHashJson(hostInput.safeExecutionProfile)
      const commandId = createCommandId()
      const preparedExecution = hostInput.preparedExecution
      if (input.executionCredentialFactory) {
        if (!preparedExecution || !mintedExecutionCredentials.has(preparedExecution)) {
          throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
        }
        mintedExecutionCredentials.delete(preparedExecution)
      } else if (preparedExecution) {
        throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
      }
      const prepared = input.store.prepareCommand({
        commandId,
        capabilityId: hostInput.capabilityId,
        capabilityName: hostInput.capabilityName,
        runnerKind: hostInput.runnerKind,
        ...(hostInput.sessionId ? { sessionId: hostInput.sessionId } : {}),
        workspaceHash: sha256(workspaceIdentity),
        intentHash: sha256(canonicalHostHashJson({
          capabilityId: hostInput.capabilityId,
          capabilityName: hostInput.capabilityName,
          runnerKind: hostInput.runnerKind,
          workspaceIdentity,
          normalizedIntent: hostInput.normalizedIntent,
          safeExecutionProfile: hostInput.safeExecutionProfile,
        })),
        executionProfileHash: sha256(safeProfileJson),
        safeExecutionProfile: hostInput.safeExecutionProfile,
        observedAt,
        ...(preparedExecution ? { executionControl: preparedExecution.storeInput } : {}),
      })
      if (
        prepared.aggregate.state !== 'prepared'
        || prepared.aggregate.version !== 1
        || prepared.aggregate.commandId !== commandId
        || prepared.aggregate.capabilityName !== hostInput.capabilityName
        || prepared.aggregate.runnerKind !== hostInput.runnerKind
      ) {
        throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
      }
      projectLiveOutbox()
      const executionControl = preparedExecution?.binding
      return createBinding({
        commandId,
        runnerKind: hostInput.runnerKind,
        initialVersion: prepared.aggregate.version,
        store: input.store,
        projectOutbox: projectLiveOutbox,
        now,
        ...(executionControl ? { executionControl } : {}),
      })
    } catch (error) {
      throw normalizeFactError(error)
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    makeUnavailable('runtime_command_fact_spine_unavailable')
  }

  function bindExistingBackground(commandId: string): RuntimeCommandFactBinding {
    assertReady()
    const aggregate = input.store.getAggregate(commandId)
    if (!aggregate || aggregate.state !== 'backgrounded' || aggregate.finalStateKnown) {
      throw new RuntimeCommandFactError('runtime_command_fact_not_found')
    }
    return createBinding({
      commandId: aggregate.commandId,
      runnerKind: aggregate.runnerKind,
      initialVersion: aggregate.version,
      store: input.store,
      projectOutbox: projectLiveOutbox,
      now,
    })
  }

  return {
    readiness: () => state,
    unavailableReason: () => unavailableReasonCode,
    initializeAndRecover,
    prepareExecutionCredential,
    prepare,
    bindExistingBackground,
    dispose,
  }
}

function createBinding(input: {
  commandId: string
  runnerKind: RuntimeCommandProcessRunnerKind
  initialVersion: number
  store: RuntimeCommandFactStore
  projectOutbox: () => void
  now: () => string
  executionControl?: RuntimeCommandExecutionLeaseBinding
}): RuntimeCommandFactBinding {
  let version = input.initialVersion
  let executionControlVersion = input.executionControl ? 1 : undefined

  function append(
    eventType: 'spawn_observed' | 'backgrounded' | 'termination_requested' | 'orphaned_unconfirmed' | 'settled',
    payload: RuntimeCommandTransitionPayload,
    expectedVersion = version,
  ) {
    try {
      const appended = input.store.appendLifecycle({
        commandId: input.commandId,
        expectedVersion,
        eventType,
        payload,
        observedAt: normalizeTimestamp(input.now()),
      })
      version = appended.aggregate.version
      input.projectOutbox()
      return appended
    } catch (error) {
      throw normalizeFactError(error)
    }
  }

  return {
    commandId: input.commandId,
    runnerKind: input.runnerKind,
    prepared: true,
    ...(input.executionControl ? { executionControl: input.executionControl } : {}),
    currentVersion: () => version,
    ...(input.executionControl ? {
      commitHostDirectResult(payload: RuntimeCommandHostDirectResultPayload) {
        if (executionControlVersion === undefined) {
          throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
        }
        try {
          const commit = input.store.commitHostDirectResult
          if (!commit) {
            throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
          }
          const committed = commit({
            commandId: input.commandId,
            expectedFactVersion: version,
            executionId: input.executionControl!.executionId,
            expectedControlVersion: executionControlVersion,
            payload,
            observedAt: normalizeTimestamp(input.now()),
          })
          version = committed.fact.aggregate.version
          executionControlVersion = committed.control.control.version
          input.projectOutbox()
        } catch (error) {
          throw normalizeFactError(error)
        }
      },
    } : {}),
    spawnObserved(payload = {}) {
      append('spawn_observed', {
        targetProcessSpawnState: 'started',
        finalStateKnown: false,
        ...(payload.sandboxAttempt ? { sandboxAttempt: payload.sandboxAttempt } : {}),
        ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
      })
    },
    backgrounded(payload = {}) {
      const appended = append('backgrounded', {
        targetProcessSpawnState: 'started',
        finalStateKnown: false,
        ...(payload.sandboxAttempt ? { sandboxAttempt: payload.sandboxAttempt } : {}),
        ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
        ...(payload.logRef ? { logRef: payload.logRef } : {}),
      })
      return {
        commandId: input.commandId,
        eventId: appended.journal.eventId,
        sequence: appended.journal.sequence,
        aggregateVersion: appended.aggregate.version,
        payloadSha256: appended.journal.payloadSha256,
      }
    },
    terminationRequested(payload) {
      append('termination_requested', {
        targetProcessSpawnState: 'started',
        finalStateKnown: false,
        ...(payload.reasonCode ? { reasonCode: payload.reasonCode } : {}),
        ...(payload.sandboxAttempt ? { sandboxAttempt: payload.sandboxAttempt } : {}),
        ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
      })
    },
    orphanedUnconfirmed(payload = {}) {
      append('orphaned_unconfirmed', {
        targetProcessSpawnState: 'unknown',
        finalStateKnown: false,
        reasonCode: 'runtime_command_orphaned_unconfirmed',
        ...(payload.sandboxAttempt ? { sandboxAttempt: payload.sandboxAttempt } : {}),
        ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
        ...(payload.logRef ? { logRef: payload.logRef } : {}),
      })
    },
    settled(payload) {
      // A second binding may have recorded an intent, or the same terminal.
      // Exact retries still pass through the store's journal/payload comparison.
      const current = input.store.getAggregate(input.commandId)
      const expected = current?.state === 'settled' ? current.version - 1 : current?.version ?? version
      append('settled', payload, expected)
    },
  }
}

function drainRecoveryOutbox(
  projector: RuntimeCommandOutboxProjector,
  summary: RuntimeCommandRecoverySummary,
): void {
  while (true) {
    let drained
    try {
      drained = projector.drainPending(RECOVERY_BATCH_LIMIT)
    } catch {
      summary.pending += 1
      return
    }
    summary.projected += drained.projected
    summary.blocked += drained.blocked
    summary.pending += drained.pending
    // The journal remains authoritative. The store only selects events whose
    // earlier transitions were projected, so a blocked row isolates its own command.
    if (drained.pending > 0 || drained.attempted === 0) return
  }
}

function reconcileNonterminalCommands(
  store: RuntimeCommandFactStore,
  now: () => string,
  summary: RuntimeCommandRecoverySummary,
  recoveryDecisions: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision> | undefined,
): void {
  let after: string | undefined
  for (;;) {
    const ids = store.listNonterminalCommandIds(RECOVERY_BATCH_LIMIT, after)
    if (ids.length === 0) return
    for (const id of ids) {
      const decision = recoveryDecisions?.get(id)
      if (decision?.action === 'retain') {
        summary.retained += 1
        continue
      }
      try {
        const aggregate = store.getAggregate(id)
        if (aggregate) reconcileAggregate(store, now, summary, aggregate, decision)
      } catch (error) {
        summary.retained += 1
        console.warn('[Command] Retained command during fact recovery', id, safeRecoveryErrorCode(error))
      }
    }
    after = ids[ids.length - 1]
  }
}

function reconcileAggregate(
  store: RuntimeCommandFactStore,
  now: () => string,
  summary: RuntimeCommandRecoverySummary,
  aggregate: RuntimeCommandAggregate,
  decision?: RuntimeCommandFactRecoveryDecision,
): void {
  if (decision?.action === 'settle') {
    let current = ensureRecoveredTargetSpawnTruth(
      store,
      aggregate,
      decision.payload.targetProcessSpawnState,
      now,
    )
    const terminationIntentReasonCode = decision.payload.reasonCode
    if (isRuntimeCommandTerminationIntentReasonCode(terminationIntentReasonCode)) {
      if (
        !decision.payload.finalStateKnown
        || decision.payload.targetProcessSpawnState !== 'started'
      ) {
        throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
      }
      current = appendRecoveredTerminationIntent(
        store,
        current,
        terminationIntentReasonCode,
        now,
      )
    }
    const recoveryPayload = withRecoveredHostFullAccessAttempt(
      current,
      'settled',
      decision.payload,
    )
    const appended = store.appendLifecycle({
      commandId: current.commandId,
      expectedVersion: current.version,
      eventType: 'settled',
      payload: recoveryPayload,
      observedAt: normalizeTimestamp(now()),
    })
    if (appended.aggregate.state !== 'settled' || !appended.aggregate.finalStateKnown) {
      throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
    }
    if (!appended.exactRetry) {
      summary.settled += 1
    }
    return
  }
  const terminationIntentReasonCode = decision?.action === 'orphan_unknown'
    ? decision.terminationIntentReasonCode
    : undefined
  if (
    terminationIntentReasonCode !== undefined
    && !isRuntimeCommandTerminationIntentReasonCode(terminationIntentReasonCode)
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  let current = aggregate
  if (terminationIntentReasonCode) {
    current = ensureRecoveredTargetSpawnTruth(store, current, 'started', now)
    current = appendRecoveredTerminationIntent(
      store,
      current,
      terminationIntentReasonCode,
      now,
    )
  }
  const orphanPayload = withRecoveredHostFullAccessAttempt(current, 'orphaned_unconfirmed', {
    targetProcessSpawnState: 'unknown',
    finalStateKnown: false,
    reasonCode: 'runtime_command_orphaned_unconfirmed',
  })
  const appended = store.appendLifecycle({
    commandId: current.commandId,
    expectedVersion: current.version,
    eventType: 'orphaned_unconfirmed',
    payload: orphanPayload,
    observedAt: normalizeTimestamp(now()),
  })
  if (appended.aggregate.state !== 'orphaned_unconfirmed') {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  if (!appended.exactRetry) {
    summary.orphaned += 1
  }
}

function ensureRecoveredTargetSpawnTruth(
  store: RuntimeCommandFactStore,
  aggregate: RuntimeCommandAggregate,
  targetProcessSpawnState: RuntimeCommandTransitionPayload['targetProcessSpawnState'],
  now: () => string,
): RuntimeCommandAggregate {
  if (targetProcessSpawnState !== 'started' || aggregate.state !== 'prepared') {
    return aggregate
  }
  const spawnPayload = withRecoveredHostFullAccessAttempt(aggregate, 'spawn_observed', {
    targetProcessSpawnState: 'started',
    finalStateKnown: false,
  })
  const appended = store.appendLifecycle({
    commandId: aggregate.commandId,
    expectedVersion: aggregate.version,
    eventType: 'spawn_observed',
    payload: spawnPayload,
    observedAt: normalizeTimestamp(now()),
  })
  if (
    appended.aggregate.state !== 'spawn_observed'
    || appended.aggregate.targetProcessSpawnState !== 'started'
    || appended.aggregate.finalStateKnown
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  return appended.aggregate
}

function appendRecoveredTerminationIntent(
  store: RuntimeCommandFactStore,
  aggregate: RuntimeCommandAggregate,
  reasonCode: RuntimeCommandTerminationIntentReasonCode,
  now: () => string,
): RuntimeCommandAggregate {
  if (aggregate.state === 'termination_requested') {
    if (aggregate.terminalReasonCode !== reasonCode) {
      throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
    }
    return aggregate
  }
  if (aggregate.state !== 'spawn_observed' && aggregate.state !== 'backgrounded') {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  const terminationPayload = withRecoveredHostFullAccessAttempt(aggregate, 'termination_requested', {
    targetProcessSpawnState: 'started',
    finalStateKnown: false,
    reasonCode,
  })
  const appended = store.appendLifecycle({
    commandId: aggregate.commandId,
    expectedVersion: aggregate.version,
    eventType: 'termination_requested',
    payload: terminationPayload,
    observedAt: normalizeTimestamp(now()),
  })
  if (
    appended.aggregate.state !== 'termination_requested'
    || appended.aggregate.targetProcessSpawnState !== 'started'
    || appended.aggregate.finalStateKnown
    || appended.aggregate.terminalReasonCode !== reasonCode
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  return appended.aggregate
}

function reconcileLateTerminalOrphans(
  store: RuntimeCommandFactStore,
  now: () => string,
  summary: RuntimeCommandRecoverySummary,
  recoveryDecisions: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision> | undefined,
): void {
  if (!recoveryDecisions) return
  for (const [commandId, decision] of recoveryDecisions) {
    if (decision.action !== 'settle') continue
    try {
      const aggregate = store.getAggregate(commandId)
      if (!aggregate) {
        throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
      }
      if (
        aggregate.state !== 'orphaned_unconfirmed'
        && aggregate.state !== 'settled'
      ) continue
      if (aggregate.version <= 1) {
        throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
      }

      const wasOrphaned = aggregate.state === 'orphaned_unconfirmed'
      const recoveryPayload = withRecoveredHostFullAccessAttempt(
        aggregate,
        'settled',
        decision.payload,
      )
      const appended = store.appendLifecycle({
        commandId,
        expectedVersion: wasOrphaned ? aggregate.version : aggregate.version - 1,
        eventType: 'settled',
        payload: recoveryPayload,
        observedAt: normalizeTimestamp(now()),
      })
      if (
        appended.aggregate.state !== 'settled'
        || !appended.aggregate.finalStateKnown
        || (wasOrphaned && appended.aggregate.version !== aggregate.version + 1)
        || (!wasOrphaned && (!appended.exactRetry || appended.aggregate.version !== aggregate.version))
      ) {
        throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
      }
      if (wasOrphaned && !appended.exactRetry) summary.settled += 1
    } catch (error) {
      summary.retained += 1
      console.warn('[Command] Retained terminal record during fact recovery', commandId, safeRecoveryErrorCode(error))
    }
  }
}

function withRecoveredHostFullAccessAttempt(
  aggregate: RuntimeCommandAggregate,
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>,
  payload: RuntimeCommandTransitionPayload,
): RuntimeCommandTransitionPayload {
  if (payload.sandboxAttempt || aggregate.sandboxAttempt?.attemptKind !== 'host_full_access_execution') {
    return payload
  }
  const { targetProcessSpawnState } = payload
  const backendKind = aggregate.sandboxAttempt.backendKind
  const executionDisposition = eventType === 'spawn_observed'
    ? 'started' as const
    : eventType === 'backgrounded'
      ? 'backgrounded' as const
      : eventType === 'termination_requested'
        ? aggregate.state === 'backgrounded'
          ? 'backgrounded' as const
          : 'started' as const
        : eventType === 'orphaned_unconfirmed'
          ? 'unknown' as const
          : deriveRuntimeCommandHostFullAccessDisposition({
              targetProcessSpawnState,
              ...(payload.reasonCode ? { reasonCode: payload.reasonCode } : {}),
              ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
            })
  const childProcessContainment = targetProcessSpawnState === 'not_started'
    ? 'not_started' as const
    : targetProcessSpawnState === 'unknown'
      ? 'unknown' as const
      : backendKind === 'host_broker_unsandboxed'
        ? 'contained' as const
        : 'unknown' as const
  return {
    ...payload,
    sandboxAttempt: buildRuntimeCommandHostFullAccessAttemptTruth({
      backendKind,
      executionDisposition,
      targetProcessSpawnState,
      childProcessContainment,
      ...(payload.reasonCode ? { reasonCode: payload.reasonCode } : {}),
    }),
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return
  const unref = (timer as { unref?: () => void }).unref
  if (typeof unref === 'function') unref.call(timer)
}

function normalizeWorkspaceIdentity(value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return path.normalize(path.resolve(value.trim()))
}

function normalizeTimestamp(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return new Date(timestamp).toISOString()
}

function canonicalHostHashJson(value: unknown): string {
  try {
    return JSON.stringify(canonicalHostHashValue(value, new Set()))
  } catch (error) {
    if (error instanceof RuntimeCommandFactError) throw error
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
}

function canonicalHostHashValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    return value
  }
  if (value === undefined) return null
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const result = new Array<unknown>(value.length)
      for (let index = 0; index < value.length; index += 1) {
        result[index] = canonicalHostHashValue(value[index], ancestors)
      }
      return result
    }
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) result[key] = canonicalHostHashValue(record[key], ancestors)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeFactError(error: unknown): RuntimeCommandFactError {
  return error instanceof RuntimeCommandFactError
    ? error
    : new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
}

export function runtimeCommandFailureCode(error: unknown, fallback: string): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    && /^runtime_command_[a-z0-9_]+$/.test(error.code) ? error.code : fallback
}

function safeRecoveryErrorCode(error: unknown): string {
  return runtimeCommandFailureCode(error, 'runtime_command_fact_spine_unavailable')
}

let sharedRuntimeCommandFactCoordinator: RuntimeCommandFactCoordinator | undefined
let sharedRuntimeCommandRecoverySummary: RuntimeCommandRecoverySummary | undefined
let sharedRuntimeCommandFactSpineInitialization:
  | Promise<RuntimeCommandRecoverySummary>
  | undefined

export function setRuntimeCommandFactSpineInitialization(
  initialization: Promise<RuntimeCommandRecoverySummary> | undefined,
): void {
  sharedRuntimeCommandFactSpineInitialization = initialization
  void initialization?.then(summary => {
    if (sharedRuntimeCommandFactSpineInitialization === initialization) sharedRuntimeCommandRecoverySummary = summary
  }, () => undefined)
}

export function getRuntimeCommandFactUnavailableReason(): string {
  return sharedRuntimeCommandFactCoordinator?.unavailableReason?.()
    ?? sharedRuntimeCommandRecoverySummary?.reasonCode
    ?? 'runtime_command_fact_spine_unavailable'
}

export async function waitForRuntimeCommandFactSpineReadiness(): Promise<
  | Readonly<{ status: 'ready' }>
  | Readonly<{ status: 'unavailable'; reasonCode: string }>
> {
  if (sharedRuntimeCommandFactCoordinator?.readiness() === 'ready') {
    return Object.freeze({ status: 'ready' })
  }
  const initialization = sharedRuntimeCommandFactSpineInitialization
  if (!initialization) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: getRuntimeCommandFactUnavailableReason(),
    })
  }
  try {
    const summary = await initialization
    return summary.status === 'ready' && sharedRuntimeCommandFactCoordinator?.readiness() === 'ready'
      ? Object.freeze({ status: 'ready' })
      : Object.freeze({
          status: 'unavailable',
          reasonCode: summary.reasonCode ?? getRuntimeCommandFactUnavailableReason(),
        })
  } catch (error) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: safeRecoveryErrorCode(error),
    })
  }
}

export function initializeRuntimeCommandFactSpine(options: {
  store: RuntimeCommandFactStore
  projector: RuntimeCommandOutboxProjector
  executionCredentialFactory?: RuntimeCommandExecutionCredentialFactory
  recoveryDecisions?: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision>
  createCommandId?: () => string
  now?: () => string
}): RuntimeCommandRecoverySummary {
  if (sharedRuntimeCommandRecoverySummary) {
    return sharedRuntimeCommandRecoverySummary
  }
  try {
    const store = options.store
    const projector = options.projector
    const coordinator = createRuntimeCommandFactCoordinator({
      store,
      projector,
      ...(options.executionCredentialFactory
        ? { executionCredentialFactory: options.executionCredentialFactory }
        : {}),
      ...(options.recoveryDecisions ? { recoveryDecisions: options.recoveryDecisions } : {}),
      ...(options.createCommandId ? { createCommandId: options.createCommandId } : {}),
      ...(options.now ? { now: options.now } : {}),
    })
    const summary = coordinator.initializeAndRecover()
    sharedRuntimeCommandFactCoordinator = summary.status === 'ready'
      ? coordinator
      : undefined
    sharedRuntimeCommandRecoverySummary = summary
    return summary
  } catch (error) {
    sharedRuntimeCommandFactCoordinator = undefined
    sharedRuntimeCommandRecoverySummary = {
      status: 'unavailable',
      reasonCode: safeRecoveryErrorCode(error),
      orphaned: 0,
      projected: 0,
      blocked: 0,
      pending: 0,
      retained: 0,
      settled: 0,
    }
    return sharedRuntimeCommandRecoverySummary
  }
}

export function getRuntimeCommandFactCoordinator(): RuntimeCommandFactCoordinator | undefined {
  return sharedRuntimeCommandFactCoordinator
}

export function shutdownRuntimeCommandFactSpine(): void {
  const coordinator = sharedRuntimeCommandFactCoordinator
  sharedRuntimeCommandFactCoordinator = undefined
  sharedRuntimeCommandRecoverySummary = undefined
  coordinator?.dispose?.()
}

export function setRuntimeCommandFactCoordinatorForTests(
  coordinator: RuntimeCommandFactCoordinator | undefined,
): void {
  if (sharedRuntimeCommandFactCoordinator !== coordinator) {
    sharedRuntimeCommandFactCoordinator?.dispose?.()
  }
  sharedRuntimeCommandFactCoordinator = coordinator
  sharedRuntimeCommandRecoverySummary = undefined
}

// SPDX-License-Identifier: MPL-2.0
import { getDb } from '../../persistence/database/app-database'
import {
  createRuntimeDurableExecutionOutboxProjector,
  type RuntimeDurableExecutionLedgerAppender,
  type RuntimeDurableExecutionOutboxDrainResult,
  type RuntimeDurableExecutionOutboxProjector,
} from '../runtime-events/runtime-durable-execution-outbox-projector'
import {
  MainHostDurableExecutionObserverError,
  createMainHostDurableExecutionObserver,
  type MainHostDurableExecutionCommit,
  type MainHostDurableExecutionObserver,
  type MainHostDurableExecutionProjectionAcknowledgement,
} from './main-host-durable-execution-observer'
import {
  RuntimeDurableExecutionStoreError,
  createRuntimeDurableExecutionStore,
  type RuntimeDurableExecutionStore,
} from './runtime-durable-execution-store'

export type RuntimeDurableExecutionControlPlaneErrorCode =
  | 'runtime_durable_execution_control_plane_unavailable'
  | 'runtime_durable_execution_persistence_failed'
  | 'runtime_durable_execution_outbox_projection_failed'
  | 'runtime_durable_execution_outbox_projection_blocked'
  | 'runtime_durable_execution_recovery_budget_exhausted'

export class RuntimeDurableExecutionControlPlaneError extends Error {
  readonly code: RuntimeDurableExecutionControlPlaneErrorCode

  constructor(code: RuntimeDurableExecutionControlPlaneErrorCode) {
    super(code)
    this.name = 'RuntimeDurableExecutionControlPlaneError'
    this.code = code
  }
}

export type RuntimeDurableExecutionControlPlaneStartupSummary = Readonly<
  | {
      status: 'ready'
      recovered: number
      projected: number
    }
  | {
      status: 'unavailable'
      reasonCode: RuntimeDurableExecutionControlPlaneErrorCode
      recovered: number
      projected: number
    }
>

export interface RuntimeDurableExecutionControlPlaneDependencies {
  readonly store: RuntimeDurableExecutionStore
  readonly projector: RuntimeDurableExecutionOutboxProjector
  readonly publishObserver: (
    observer: MainHostDurableExecutionObserver | undefined,
    revoke?: () => void,
  ) => void
  readonly now?: () => string
  readonly isActive?: () => boolean
  readonly recoveryPolicy?: Readonly<{
    batchLimit?: number
    maxRows?: number
    maxWallClockMs?: number
    now?: () => number
    yieldToEventLoop?: () => Promise<void>
  }>
}

const RECOVERY_REASON_CODE = 'host_restart_before_effect_observation'
const RECOVERY_BATCH_LIMIT = 500

export async function initializeRuntimeDurableExecutionControlPlaneWithDependencies(
  input: RuntimeDurableExecutionControlPlaneDependencies,
): Promise<RuntimeDurableExecutionControlPlaneStartupSummary> {
  input.publishObserver(undefined)
  const progress = { recovered: 0, projected: 0 }
  let observerActive = false

  try {
    const policy = normalizeRecoveryPolicy(input.recoveryPolicy, input.isActive)
    assertRecoveryActive(policy)
    input.store.ensureSchema()
    const startedAt = policy.now()

    await recoverAdmittedExecutions(input.store, {
      ...policy,
      observedAt: input.now ?? (() => new Date().toISOString()),
      startedAt,
    }, progress)
    await drainStartupOutbox(input.store, input.projector, {
      ...policy,
      startedAt,
    }, progress)
    assertRecoveryActive(policy)

    const revokeObserver = (): void => {
      if (!observerActive) return
      observerActive = false
      input.publishObserver(undefined)
    }
    const acknowledgeCommittedOutbox = (
      commit: MainHostDurableExecutionCommit,
    ): MainHostDurableExecutionProjectionAcknowledgement => {
      const row = input.store.getOutbox(commit.outboxId)
      if (!row || row.outboxId !== commit.outboxId || row.invocationId !== commit.invocationId || row.sequence !== commit.sequence) {
        throw controlPlaneError('runtime_durable_execution_outbox_projection_failed')
      }
      // Acknowledge this invocation's transition. Other pending/blocked
      // records remain in the outbox for diagnosis and restart recovery.
      if (row.state === 'pending') input.projector.projectPending(row)
      const stored = input.store.getOutbox(commit.outboxId)
      if (!stored || stored.outboxId !== row.outboxId || stored.invocationId !== row.invocationId
        || stored.sequence !== row.sequence || stored.state !== 'projected') {
        throw controlPlaneError(stored?.state === 'blocked'
          ? 'runtime_durable_execution_outbox_projection_blocked'
          : 'runtime_durable_execution_outbox_projection_failed')
      }
      return Object.freeze({ outboxId: row.outboxId, state: 'projected' as const })
    }

    const durableObserver = createMainHostDurableExecutionObserver({
      store: input.store,
      now: input.now,
      onCommitted: acknowledgeCommittedOutbox,
    })
    observerActive = true
    const publishedObserver = createRevocableObserver(
      durableObserver,
      () => observerActive,
    )
    input.publishObserver(publishedObserver, revokeObserver)
    return Object.freeze({ status: 'ready', ...progress })
  } catch (error) {
    observerActive = false
    input.publishObserver(undefined)
    return unavailableSummary(normalizeControlPlaneError(error).code, progress.recovered, progress.projected)
  }
}

function createRevocableObserver(
  observer: MainHostDurableExecutionObserver,
  isActive: () => boolean,
): MainHostDurableExecutionObserver {
  const assertActive = (): void => {
    if (!isActive()) {
      throw new MainHostDurableExecutionObserverError(
        'main_host_durable_execution_projection_failed',
      )
    }
  }
  const revocable: MainHostDurableExecutionObserver = {
    admit(input) {
      assertActive()
      return observer.admit(input)
    },
    markEffect(lease, evidence) {
      assertActive()
      return observer.markEffect(lease, evidence)
    },
    settleResult(lease, result) {
      assertActive()
      return observer.settleResult(lease, result)
    },
    settleUnknown(lease, reasonCode) {
      assertActive()
      return observer.settleUnknown(lease, reasonCode)
    },
  }
  return Object.freeze(revocable)
}

type NormalizedRecoveryPolicy = Readonly<{
  batchLimit: number
  maxRows: number
  maxWallClockMs: number
  now: () => number
  yieldToEventLoop: () => Promise<void>
  isActive: () => boolean
}>

type RecoveryProgress = { recovered: number; projected: number }

async function recoverAdmittedExecutions(
  store: RuntimeDurableExecutionStore,
  policy: NormalizedRecoveryPolicy & Readonly<{
    observedAt: () => string
    startedAt: number
  }>,
  progress: RecoveryProgress,
): Promise<void> {
  let recovered = 0
  if (!store.hasAdmitted()) return
  while (recovered < policy.maxRows) {
    await policy.yieldToEventLoop()
    assertRecoveryActive(policy)
    assertWithinBudget(policy.now(), policy.startedAt, policy.maxWallClockMs)
    const remaining = policy.maxRows - recovered
    const limit = Math.min(policy.batchLimit, remaining)
    const batch = store.recoverAdmittedAsUnknown({
      reasonCode: RECOVERY_REASON_CODE,
      observedAt: policy.observedAt(),
      limit,
    })
    if (batch.length > limit) {
      throw controlPlaneError('runtime_durable_execution_persistence_failed')
    }
    recovered += batch.length
    progress.recovered += batch.length
    if (batch.length < limit) return
    if (recovered === policy.maxRows) {
      const hasMore = store.hasAdmitted()
      if (!hasMore) return
      break
    }
  }
  throw controlPlaneError('runtime_durable_execution_recovery_budget_exhausted')
}

async function drainStartupOutbox(
  store: RuntimeDurableExecutionStore,
  projector: RuntimeDurableExecutionOutboxProjector,
  policy: NormalizedRecoveryPolicy & Readonly<{ startedAt: number }>,
  progress: RecoveryProgress,
): Promise<void> {
  let attempted = 0
  // Completion wins over the work budget, including after a slow final batch.
  if (store.listPendingOutbox(1).length === 0) return
  while (attempted < policy.maxRows) {
    await policy.yieldToEventLoop()
    assertRecoveryActive(policy)
    assertWithinBudget(policy.now(), policy.startedAt, policy.maxWallClockMs)
    const limit = Math.min(policy.batchLimit, policy.maxRows - attempted)
    const drained = projector.drainPending(limit)
    assertDrainResult(drained, limit)
    attempted += drained.attempted
    progress.projected += drained.projected
    if (drained.pending > 0) {
      // The attempted records remain recoverable. Avoid a tight retry loop
      // and let new operations acknowledge their own durable transitions.
      return
    }
    if (store.listPendingOutbox(1).length === 0) return
    if (drained.attempted === 0) {
      throw controlPlaneError('runtime_durable_execution_outbox_projection_failed')
    }
  }
  throw controlPlaneError('runtime_durable_execution_recovery_budget_exhausted')
}

function assertDrainResult(
  result: RuntimeDurableExecutionOutboxDrainResult,
  limit: number,
): void {
  const values = [result.attempted, result.projected, result.blocked, result.pending]
  if (
    values.some((value) => !Number.isSafeInteger(value) || value < 0)
    || result.attempted > limit
    || result.projected + result.blocked + result.pending !== result.attempted
  ) throw controlPlaneError('runtime_durable_execution_outbox_projection_failed')
}

function assertWithinBudget(now: number, startedAt: number, maxWallClockMs: number): void {
  if (
    !Number.isFinite(now)
    || !Number.isFinite(startedAt)
    || now - startedAt >= maxWallClockMs
  ) throw controlPlaneError('runtime_durable_execution_recovery_budget_exhausted')
}

function normalizeRecoveryPolicy(
  policy: RuntimeDurableExecutionControlPlaneDependencies['recoveryPolicy'],
  isActive: (() => boolean) | undefined,
): NormalizedRecoveryPolicy {
  return Object.freeze({
    batchLimit: positiveBudget(policy?.batchLimit, RECOVERY_BATCH_LIMIT, 500),
    maxRows: positiveBudget(policy?.maxRows, Infinity),
    maxWallClockMs: positiveBudget(policy?.maxWallClockMs, Infinity),
    now: policy?.now ?? Date.now,
    yieldToEventLoop: policy?.yieldToEventLoop ?? yieldRuntimeDurableExecutionStartup,
    isActive: isActive ?? (() => true),
  })
}

function assertRecoveryActive(policy: NormalizedRecoveryPolicy): void {
  if (!policy.isActive()) throw controlPlaneError('runtime_durable_execution_control_plane_unavailable')
}

function positiveBudget(value: number | undefined, fallback: number, ceiling?: number): number {
  if (value === undefined) return fallback
  if (
    !Number.isSafeInteger(value)
    || value <= 0
    || (ceiling !== undefined && value > ceiling)
  ) throw controlPlaneError('runtime_durable_execution_control_plane_unavailable')
  return value
}

function yieldRuntimeDurableExecutionStartup(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function unavailableSummary(
  reasonCode: RuntimeDurableExecutionControlPlaneErrorCode,
  recovered: number,
  projected: number,
): RuntimeDurableExecutionControlPlaneStartupSummary {
  return Object.freeze({ status: 'unavailable', reasonCode, recovered, projected })
}

function controlPlaneError(
  code: RuntimeDurableExecutionControlPlaneErrorCode,
): RuntimeDurableExecutionControlPlaneError {
  return new RuntimeDurableExecutionControlPlaneError(code)
}

function normalizeControlPlaneError(error: unknown): RuntimeDurableExecutionControlPlaneError {
  if (error instanceof RuntimeDurableExecutionControlPlaneError) return error
  if (error instanceof RuntimeDurableExecutionStoreError) {
    return controlPlaneError('runtime_durable_execution_persistence_failed')
  }
  return controlPlaneError('runtime_durable_execution_control_plane_unavailable')
}

let sharedObserver: MainHostDurableExecutionObserver | undefined
let sharedInitialization:
  | Promise<RuntimeDurableExecutionControlPlaneStartupSummary>
  | undefined
let sharedObserverRevocation: (() => void) | undefined
let sharedGeneration = 0
let sharedLedger: RuntimeDurableExecutionLedgerAppender | undefined

export function initializeRuntimeDurableExecutionControlPlane(input: Readonly<{
  ledger: RuntimeDurableExecutionLedgerAppender
}>): Promise<RuntimeDurableExecutionControlPlaneStartupSummary> {
  if (sharedInitialization) return sharedInitialization
  sharedLedger = input.ledger
  const generation = ++sharedGeneration
  sharedObserver = undefined
  sharedInitialization = initializeProductionRuntimeDurableExecutionControlPlane({
    ledger: input.ledger,
    isActive: () => generation === sharedGeneration,
    publishObserver: (observer, revoke) => {
      if (generation !== sharedGeneration) return
      sharedObserver = observer
      sharedObserverRevocation = observer ? revoke : undefined
    },
  }).then(summary => {
    // Only unfinished startup work may resume. Published/revoked live observers
    // and blocked or corrupt outboxes retain their existing fail-closed state.
    if (generation === sharedGeneration && summary.status === 'unavailable'
        && summary.reasonCode === 'runtime_durable_execution_recovery_budget_exhausted') {
      sharedInitialization = undefined
    }
    return summary
  })
  return sharedInitialization
}

async function initializeProductionRuntimeDurableExecutionControlPlane(input: Readonly<{
  ledger: RuntimeDurableExecutionLedgerAppender
  isActive: () => boolean
  publishObserver: (
    observer: MainHostDurableExecutionObserver | undefined,
    revoke?: () => void,
  ) => void
}>): Promise<RuntimeDurableExecutionControlPlaneStartupSummary> {
  try {
    const store = createRuntimeDurableExecutionStore(getDb())
    const projector = createRuntimeDurableExecutionOutboxProjector({
      store,
      ledger: input.ledger,
    })
    return initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store,
      projector,
      publishObserver: input.publishObserver,
      isActive: input.isActive,
    })
  } catch (error) {
    input.publishObserver(undefined)
    return unavailableSummary(normalizeControlPlaneError(error).code, 0, 0)
  }
}

export function getMainHostDurableExecutionObserver():
  | MainHostDurableExecutionObserver
  | undefined {
  return sharedObserver
}

export async function resolveMainHostDurableExecutionObserver(): Promise<
  MainHostDurableExecutionObserver | undefined
> {
  if (sharedObserver) return sharedObserver
  const initialization = sharedInitialization ?? (sharedLedger
    ? initializeRuntimeDurableExecutionControlPlane({ ledger: sharedLedger }) : undefined)
  if (!initialization) return undefined
  const generation = sharedGeneration
  try {
    await initialization
  } catch {
    return undefined
  }
  return generation === sharedGeneration ? sharedObserver : undefined
}

export function shutdownRuntimeDurableExecutionControlPlane(): void {
  const revokeObserver = sharedObserverRevocation
  sharedGeneration += 1
  sharedObserver = undefined
  sharedObserverRevocation = undefined
  sharedInitialization = undefined
  sharedLedger = undefined
  revokeObserver?.()
}

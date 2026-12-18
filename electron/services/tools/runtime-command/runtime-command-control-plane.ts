// SPDX-License-Identifier: MPL-2.0
import { RuntimeCommandFactError } from '@shared/commands/runtimeCommandFactSpine'
import type {
  RuntimeCommandFactRecoveryDecision,
  RuntimeCommandRecoverySummary,
} from './runtime-command-fact-coordinator'
import type { RuntimeCommandFactStore } from './runtime-command-fact-store'
import type {
  RuntimeCommandLifecycleLedgerAppender,
  RuntimeCommandOutboxProjector,
} from './runtime-command-outbox-projector'
import type { RuntimeCommandExecutionCredentialFactory } from './runtime-command-execution-credential'
import type { RuntimeCommandControlCoordinator } from './runtime-command-control-coordinator'
import type { RuntimeCommandExecutionSupervisor } from './runtime-command-execution-supervisor'
import { getDb } from '../../persistence/database/app-database'
import { createRuntimeCommandFactStore } from './runtime-command-fact-store'
import { createRuntimeCommandOutboxProjector } from './runtime-command-outbox-projector'
import { createRuntimeCommandExecutionControlStore } from '../../sandbox/native/runtime-command-execution-control-store'
import {
  createElectronRuntimeCommandExecutionCredentialProtector,
  createRuntimeCommandExecutionCredentialFactory,
} from './runtime-command-execution-credential'
import { createRuntimeCommandControlCoordinator } from './runtime-command-control-coordinator'
import {
  createRuntimeCommandExecutionSupervisor,
  setRuntimeCommandExecutionSupervisor,
} from './runtime-command-execution-supervisor'
import {
  createRuntimeCommandBrokerClient,
  type RuntimeCommandBrokerClient,
} from './runtime-command-broker-client'
import {
  initializeRuntimeCommandFactSpine,
  setRuntimeCommandFactSpineInitialization,
  shutdownRuntimeCommandFactSpine,
} from './runtime-command-fact-coordinator'

export interface RuntimeCommandControlPlaneStartupSummary extends RuntimeCommandRecoverySummary {
  recovered: number
}

export interface RuntimeCommandControlPlaneDependencies {
  factStore: RuntimeCommandFactStore
  projector: RuntimeCommandOutboxProjector
  credentialFactory: RuntimeCommandExecutionCredentialFactory
  controlCoordinator: RuntimeCommandControlCoordinator
  supervisor: RuntimeCommandExecutionSupervisor
  initializeFactSpine(options: {
    store: RuntimeCommandFactStore
    projector: RuntimeCommandOutboxProjector
    executionCredentialFactory: RuntimeCommandExecutionCredentialFactory
    recoveryDecisions: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision>
  }): RuntimeCommandRecoverySummary
  setSupervisor(supervisor: RuntimeCommandExecutionSupervisor | undefined): void
  shutdownFactSpine?(): void
  failureCleanup?(): void
  signal?: AbortSignal
  outboxRecoveryPolicy?: {
    batchLimit?: number
    maxRows?: number
    maxWallClockMs?: number
    now?: () => number
    yieldToEventLoop?: () => Promise<void>
  }
}

const OUTBOX_RECOVERY_BATCH_LIMIT = 500

export async function initializeRuntimeCommandControlPlaneWithDependencies(
  input: RuntimeCommandControlPlaneDependencies,
): Promise<RuntimeCommandControlPlaneStartupSummary> {
  input.setSupervisor(undefined)
  try {
    input.signal?.throwIfAborted()
    input.factStore.ensureSchema()
    try {
      await drainOldOutboxBeforeControlRecovery(
        input.factStore,
        input.projector,
        input.outboxRecoveryPolicy,
        input.signal,
      )
    } catch (error) {
      input.signal?.throwIfAborted()
      console.warn('[Command] Deferred command outbox projection', safeControlPlaneErrorCode(error))
    }
    const controlRecovery = await input.controlCoordinator.reconcileBeforeFactRecovery(input.signal)
    input.signal?.throwIfAborted()
    const factRecovery = input.initializeFactSpine({
      store: input.factStore,
      projector: input.projector,
      executionCredentialFactory: input.credentialFactory,
      recoveryDecisions: controlRecovery.decisions,
    })
    if (factRecovery.status !== 'ready') {
      input.shutdownFactSpine?.()
      try {
        input.failureCleanup?.()
      } catch {
        // Execution remains unavailable and no target/process fallback is permitted.
      }
      return { ...factRecovery, recovered: 0 }
    }

    input.setSupervisor(input.supervisor)
    return { ...factRecovery, recovered: 0 }
  } catch (error) {
    if (!input.signal?.aborted) {
      input.setSupervisor(undefined)
      input.shutdownFactSpine?.()
    }
    try {
      input.failureCleanup?.()
    } catch {
      // Readiness is already fail-closed. Cleanup must not replace the stable cause code.
    }
    return unavailableSummary(safeControlPlaneErrorCode(error))
  }
}

async function drainOldOutboxBeforeControlRecovery(
  store: RuntimeCommandFactStore,
  projector: RuntimeCommandOutboxProjector,
  policy: RuntimeCommandControlPlaneDependencies['outboxRecoveryPolicy'],
  signal: AbortSignal | undefined,
): Promise<void> {
  const batchLimit = positiveBudget(policy?.batchLimit, OUTBOX_RECOVERY_BATCH_LIMIT)
  const maxRows = positiveBudget(policy?.maxRows, Infinity)
  const maxWallClockMs = positiveBudget(policy?.maxWallClockMs, Infinity)
  const now = policy?.now ?? Date.now
  const yieldToEventLoop = policy?.yieldToEventLoop ?? yieldRuntimeCommandStartup
  const startedAt = now()
  let attemptedRows = 0

  while (attemptedRows < maxRows) {
    if (store.listPendingOutbox(1).length === 0) return
    await yieldToEventLoop()
    signal?.throwIfAborted()
    if (elapsedBudgetMs(now(), startedAt) >= maxWallClockMs) {
      throw new RuntimeCommandFactError('runtime_command_outbox_projection_failed')
    }
    const remainingRows = maxRows - attemptedRows
    const currentBatchLimit = Math.min(batchLimit, remainingRows)
    const drained = projector.drainPending(currentBatchLimit)
    if (
      !Number.isSafeInteger(drained.attempted)
      || drained.attempted < 0
      || drained.attempted > currentBatchLimit
    ) {
      throw new RuntimeCommandFactError('runtime_command_outbox_projection_failed')
    }
    attemptedRows += drained.attempted
    if (drained.pending > 0) {
      return // The fact coordinator retries transient projection failures after recovery.
    }
    const remaining = store.listPendingOutbox(1)
    if (remaining.length === 0) return
    if (drained.attempted === 0) {
      throw new RuntimeCommandFactError('runtime_command_outbox_projection_failed')
    }
    if (
      attemptedRows >= maxRows
      || elapsedBudgetMs(now(), startedAt) >= maxWallClockMs
    ) {
      throw new RuntimeCommandFactError('runtime_command_outbox_projection_failed')
    }
  }
  throw new RuntimeCommandFactError('runtime_command_outbox_projection_failed')
}

function yieldRuntimeCommandStartup(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function positiveBudget(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : fallback
}

function elapsedBudgetMs(now: number, startedAt: number): number {
  return Math.max(0, now - startedAt)
}

function safeControlPlaneErrorCode(error: unknown): string {
  if (error instanceof RuntimeCommandFactError) return error.code
  if (
    error
    && typeof error === 'object'
    && 'code' in error
    && typeof error.code === 'string'
    && /^runtime_command_[a-z0-9_]{3,127}$/.test(error.code)
  ) {
    return error.code
  }
  return 'runtime_command_fact_spine_unavailable'
}

function unavailableSummary(reasonCode: string): RuntimeCommandControlPlaneStartupSummary {
  return {
    status: 'unavailable',
    reasonCode,
    orphaned: 0,
    projected: 0,
    blocked: 0,
    pending: 0,
    retained: 0,
    settled: 0,
    recovered: 0,
  }
}

let sharedControlPlaneInitialization: Promise<RuntimeCommandControlPlaneStartupSummary> | undefined
let sharedStartupController: AbortController | undefined
let sharedBrokerClient: RuntimeCommandBrokerClient | undefined

export function initializeRuntimeCommandControlPlane(input: {
  ledger: RuntimeCommandLifecycleLedgerAppender
}): Promise<RuntimeCommandControlPlaneStartupSummary> {
  if (sharedControlPlaneInitialization) return sharedControlPlaneInitialization
  sharedStartupController = new AbortController()
  sharedControlPlaneInitialization = initializeProductionRuntimeCommandControlPlane(input, sharedStartupController.signal)
  setRuntimeCommandFactSpineInitialization(sharedControlPlaneInitialization)
  return sharedControlPlaneInitialization
}

async function initializeProductionRuntimeCommandControlPlane(input: {
  ledger: RuntimeCommandLifecycleLedgerAppender
}, signal: AbortSignal): Promise<RuntimeCommandControlPlaneStartupSummary> {
  setRuntimeCommandExecutionSupervisor(undefined)
  try {
    const protector = createElectronRuntimeCommandExecutionCredentialProtector()
    let protectorAvailable = false
    try {
      protectorAvailable = await protector.isAvailable()
    } catch {
      protectorAvailable = false
    }
    if (!protectorAvailable) {
      return unavailableSummary('runtime_command_execution_credential_protection_unavailable')
    }
    const database = getDb()
    const factStore = createRuntimeCommandFactStore(database)
    const controlStore = createRuntimeCommandExecutionControlStore(database)
    const projector = createRuntimeCommandOutboxProjector({
      store: factStore,
      ledger: input.ledger,
    })
    const credentialFactory = createRuntimeCommandExecutionCredentialFactory({ protector })
    const client = createRuntimeCommandBrokerClient()
    sharedBrokerClient = client
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore })
    const controlCoordinator = createRuntimeCommandControlCoordinator({
      factStore,
      controlStore,
      credentialFactory,
      reconnector: client,
    })
    return initializeRuntimeCommandControlPlaneWithDependencies({
      factStore,
      projector,
      credentialFactory,
      controlCoordinator,
      supervisor,
      initializeFactSpine: initializeRuntimeCommandFactSpine,
      setSupervisor: setRuntimeCommandExecutionSupervisor,
      shutdownFactSpine: shutdownRuntimeCommandFactSpine,
      failureCleanup: () => client.shutdownOwner(),
      signal,
    })
  } catch (error) {
    setRuntimeCommandExecutionSupervisor(undefined)
    shutdownRuntimeCommandFactSpine()
    return unavailableSummary(safeControlPlaneErrorCode(error))
  }
}

export function shutdownRuntimeCommandControlPlane(): void {
  sharedStartupController?.abort()
  sharedStartupController = undefined
  const client = sharedBrokerClient
  sharedBrokerClient = undefined
  sharedControlPlaneInitialization = undefined
  setRuntimeCommandFactSpineInitialization(undefined)
  setRuntimeCommandExecutionSupervisor(undefined)
  if (client && 'shutdownOwner' in client && typeof client.shutdownOwner === 'function') {
    void client.shutdownOwner()
  }
  shutdownRuntimeCommandFactSpine()
}

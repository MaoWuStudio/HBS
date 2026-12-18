// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import { runtimeCommandCommittedHandoffTerminalVersions } from '@shared/commands/runtimeCommandExecutionIdentity'
import {
  decideRuntimeCommandExecutionRecovery,
  validateTerminalObservationOrNull,
  validateRuntimeCommandExecutionControlRecord,
  type RuntimeCommandExecutionBrokerSnapshot,
} from './runtime-command-execution-identity'
import type {
  RuntimeCommandAggregate,
  RuntimeCommandJournalEvent,
} from '@shared/commands/runtimeCommandFactSpine'
import { runtimeCommandEventId } from '@shared/commands/runtimeCommandFactSpine'
import { MAX_HOST_TIMER_DELAY_MS } from '@shared/runtime/hostTimerDelay'
import { runtimeCommandFailureCode, type RuntimeCommandFactRecoveryDecision } from './runtime-command-fact-coordinator'
import type {
  RuntimeCommandExecutionControlRecord as StoredExecutionControl,
  RuntimeCommandExecutionControlJournalEvent,
  RuntimeCommandExecutionControlStore,
} from '../../sandbox/native/runtime-command-execution-control-store'
import type { RuntimeCommandExecutionCredentialFactory } from './runtime-command-execution-credential'
import type { RuntimeCommandFactStore } from './runtime-command-fact-store'
import {
  validateRuntimeCommandBrokerTerminalReceipt,
  type RuntimeCommandBrokerTerminalPayload,
} from './runtime-command-broker-protocol'

export interface RuntimeCommandBrokerReconnectResult {
  readonly snapshot: RuntimeCommandBrokerTerminalPayload
}

export interface RuntimeCommandBrokerReconnectPort {
  reconnect(input: {
    commandId: string
    executionId: string
    leaseToken: string
    leaseEpoch: number
    controlVersion: number
    brokerEndpointRef: string
    terminalControlVersions?: readonly number[]
    signal?: AbortSignal
  }): Promise<unknown>
}

export interface RuntimeCommandControlRecoveryResult {
  decisions: ReadonlyMap<string, RuntimeCommandFactRecoveryDecision>
}

export interface RuntimeCommandControlCoordinator {
  reconcileBeforeFactRecovery(signal?: AbortSignal): Promise<RuntimeCommandControlRecoveryResult>
}

const RECOVERY_PAGE_SIZE = 500
const DEFAULT_RECOVERY_CONCURRENCY = 8

export function createRuntimeCommandControlCoordinator(input: {
  factStore: RuntimeCommandFactStore
  controlStore: RuntimeCommandExecutionControlStore
  credentialFactory: RuntimeCommandExecutionCredentialFactory
  reconnector: RuntimeCommandBrokerReconnectPort
  now?: () => string
  recoveryBudgetMs?: number
  recoveryConcurrency?: number
}): RuntimeCommandControlCoordinator {
  const now = input.now ?? (() => new Date().toISOString())
  const recoveryBudgetMs = input.recoveryBudgetMs === undefined ? undefined
    : boundedPositiveInteger(input.recoveryBudgetMs, 0, MAX_HOST_TIMER_DELAY_MS)
  const recoveryConcurrency = boundedPositiveInteger(
    input.recoveryConcurrency,
    DEFAULT_RECOVERY_CONCURRENCY,
    32,
  )

  return {
    async reconcileBeforeFactRecovery(signal) {
      signal?.throwIfAborted()
      input.controlStore.ensureSchema()
      const decisions = new Map<string, RuntimeCommandFactRecoveryDecision>()
      const deadlineAt = recoveryBudgetMs === undefined ? undefined : Date.now() + recoveryBudgetMs
      let afterCommandId: string | undefined
      for (;;) {
        signal?.throwIfAborted()
        const ids = input.controlStore.listRecoveryCommandIds(RECOVERY_PAGE_SIZE, afterCommandId)
        if (!ids.length) break
        for (let offset = 0; offset < ids.length; offset += recoveryConcurrency) {
          signal?.throwIfAborted()
          await Promise.all(ids.slice(offset, offset + recoveryConcurrency).map(async id => {
            try {
              const control = input.controlStore.getByCommandId(id)
              if (control) await recoverControl(control, deadlineAt, decisions, signal)
            } catch (error) {
              signal?.throwIfAborted()
              decisions.set(id, { action: 'retain' })
              console.warn('[Command] Retained command during control recovery', id, runtimeCommandFailureCode(error, 'runtime_command_execution_recovery_unknown'))
            }
          }))
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        const last = ids[ids.length - 1]!
        if (afterCommandId !== undefined && last <= afterCommandId) throw new Error('runtime_command_execution_recovery_unknown')
        afterCommandId = last
      }
      signal?.throwIfAborted()
      return { decisions }
    },
  }

  async function recoverControl(
    initialControl: StoredExecutionControl,
    deadlineAt: number | undefined,
    decisions: Map<string, RuntimeCommandFactRecoveryDecision>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    const aggregate = input.factStore.getAggregate(initialControl.commandId)
    if (!aggregate) {
      markUnknown(input.controlStore, initialControl, now())
      decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      return
    }
    const journal = input.factStore.listJournal(initialControl.commandId)
    const latest = exactAggregateJournalHead(aggregate, journal)
    if (!latest) {
      markUnknown(input.controlStore, initialControl, now())
      decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      return
    }
    if (aggregate.finalStateKnown) {
      const settled = rollForwardAuthoritativeSettlement(initialControl, aggregate, latest)
      if (settled) {
        decisions.set(initialControl.commandId, settledFactDecision(settled))
      } else {
        const latestControl = input.controlStore.getByExecutionId(initialControl.executionId)
          ?? initialControl
        markUnknown(input.controlStore, latestControl, now())
        decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      }
      return
    }
    if (initialControl.state === 'settled' && initialControl.finalStateKnown) {
      decisions.set(initialControl.commandId, settledFactDecision(initialControl))
      return
    }
    if (initialControl.targetProcessSpawnState !== 'started' && initialControl.state !== 'unknown') {
      markUnknown(input.controlStore, initialControl, now())
      decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      return
    }

    const aggregateRecovery = {
      commandId: aggregate.commandId,
      state: aggregate.state,
      version: aggregate.version,
      lastEventId: aggregate.lastEventId,
      lastPayloadSha256: latest.payloadSha256,
      executionId: initialControl.executionId,
    }
    const recoveredLease = recoverLeaseToken(initialControl)
    const leaseToken = typeof recoveredLease === 'string' || recoveredLease === undefined
      ? recoveredLease
      : await recoveredLease
    signal?.throwIfAborted()
    if (!leaseToken || deadlineAt !== undefined && Date.now() >= deadlineAt) {
      markUnknown(input.controlStore, initialControl, now())
      decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      return
    }

    if (initialControl.state === 'unknown') {
      const terminalControlVersions = [
        initialControl.version,
        initialControl.version + 1,
        initialControl.version + 2,
      ].filter(Number.isSafeInteger)
      const reconnect = await reconnectBeforeDeadline({
        control: initialControl,
        leaseToken,
        deadlineAt,
        terminalControlVersions,
        signal,
      })
      signal?.throwIfAborted()
      const terminal = exactTerminalDecision(
        reconnect?.snapshot,
        initialControl,
        terminalControlVersions,
      )
      if (
        terminal?.action === 'settle'
        && exactLateTerminalMatchesFactTruth(aggregate, journal, terminal.payload)
      ) {
        const converged = rollForwardLateUnknownSettlement(initialControl, terminal)
        decisions.set(
          initialControl.commandId,
          converged ? settledFactDecision(converged) : { action: 'orphan_unknown' },
        )
      } else {
        decisions.set(initialControl.commandId, { action: 'orphan_unknown' })
      }
      return
    }

    let control = initialControl
    if (
      aggregate.state === 'termination_requested'
      && control.state !== 'termination_requested'
    ) {
      const rolled = rollForwardAuthoritativeTerminationIntent(control, aggregate, latest)
      if (!rolled) {
        const latestControl = input.controlStore.getByExecutionId(control.executionId) ?? control
        markUnknown(input.controlStore, latestControl, now())
        decisions.set(control.commandId, { action: 'orphan_unknown' })
        return
      }
      control = rolled
    }

    const terminalControlVersions = control.state === 'termination_requested'
      ? [control.version, control.version + 1]
      : control.state === 'handoff_pending'
        ? [control.version, control.version + 1, control.version + 2]
        : [control.version + 1, control.version + 2]
    let reconnect = await reconnectBeforeDeadline({
      control,
      leaseToken,
      deadlineAt,
      terminalControlVersions,
      signal,
    })
    signal?.throwIfAborted()

    if (!reconnect && control.state === 'handoff_pending') {
      // The broker may already have committed the handoff before the Host lost its ACK.
      reconnect = await reconnectBeforeDeadline({
        control, leaseToken, deadlineAt, signal, leaseEpoch: control.leaseEpoch + 1,
        terminalControlVersions: runtimeCommandCommittedHandoffTerminalVersions(control.version),
      })
      signal?.throwIfAborted()
    }

    const decision = decideRuntimeCommandExecutionRecovery({
      aggregate: aggregateRecovery,
      control: toSafeControlRecord(control),
      broker: reconnect ? normalizeBrokerRecoverySnapshot(reconnect.snapshot) : undefined,
    })
    if (decision.action === 'settle') {
      if (control.state === 'termination_requested') {
        const intent = exactDurableTerminationIntent(input.controlStore, control)
        if (
          !intent
          || decision.implicitTerminationRequested
          || (decision.controlVersion !== control.version && decision.terminal.reasonCode !== intent.reasonCode)
        ) {
          markUnknown(input.controlStore, control, now())
          decisions.set(control.commandId, { action: 'orphan_unknown' })
          return
        }
      }
      persistRecoveredSettlement(input.controlStore, control, decision, now())
      decisions.set(control.commandId, settlementFactDecision(decision.terminal))
      return
    }
    markUnknown(input.controlStore, control, now())
    decisions.set(control.commandId, { action: 'orphan_unknown' })
  }

  function rollForwardAuthoritativeTerminationIntent(
    control: StoredExecutionControl,
    aggregate: RuntimeCommandAggregate,
    latestFact: RuntimeCommandJournalEvent,
  ): StoredExecutionControl | undefined {
    const reasonCode = aggregate.terminalReasonCode
    if (
      !reasonCode
      || !SAFE_TERMINATION_REASON.test(reasonCode)
      || !['foreground_owned', 'handoff_pending', 'background_owned'].includes(control.state)
      || control.targetProcessSpawnState !== 'started'
      || control.finalStateKnown
      || !isExactAuthoritativeTermination(aggregate, latestFact, control, reasonCode)
    ) return undefined
    const appendInput = {
      executionId: control.executionId,
      expectedVersion: control.version,
      eventType: 'termination_requested' as const,
      payload: {
        targetProcessSpawnState: 'started' as const,
        reasonCode,
      },
      observedAt: normalizeTimestamp(now()),
    }
    try {
      const rolled = input.controlStore.append(appendInput).control
      return exactTerminationRequestedControl(rolled, control, reasonCode) ? rolled : undefined
    } catch {
      const concurrent = input.controlStore.getByExecutionId(control.executionId)
      return concurrent && exactTerminationRequestedControl(concurrent, control, reasonCode)
        ? concurrent
        : undefined
    }
  }

  function rollForwardLateUnknownSettlement(
    control: StoredExecutionControl,
    decision: Extract<RuntimeCommandFactRecoveryDecision, { action: 'settle' }>,
  ): StoredExecutionControl | undefined {
    const appendInput = {
      executionId: control.executionId,
      expectedVersion: control.version,
      eventType: 'settled' as const,
      payload: decision.payload,
      observedAt: normalizeTimestamp(now()),
    }
    try {
      const settled = input.controlStore.append(appendInput).control
      return exactLateUnknownSettlementControl(settled, control, decision.payload)
        ? settled
        : undefined
    } catch {
      const concurrent = input.controlStore.getByExecutionId(control.executionId)
      return concurrent && exactLateUnknownSettlementControl(concurrent, control, decision.payload)
        ? concurrent
        : undefined
    }
  }

  function rollForwardAuthoritativeSettlement(
    control: StoredExecutionControl,
    aggregate: RuntimeCommandAggregate,
    latestFact: RuntimeCommandJournalEvent,
  ): StoredExecutionControl | undefined {
    if (!isExactAuthoritativeSettlement(aggregate, latestFact)) return undefined
    if (control.state === 'settled') {
      return exactSettledControl(control, control, aggregate, true) ? control : undefined
    }
    if (
      control.state === 'unknown'
      || control.commandId !== aggregate.commandId
      || control.targetProcessSpawnState !== aggregate.targetProcessSpawnState
      || control.finalStateKnown
    ) return undefined
    if (control.state === 'termination_requested') {
      const durableIntent = exactDurableTerminationIntent(input.controlStore, control)
      if (!durableIntent || durableIntent.reasonCode !== aggregate.terminalReasonCode) return undefined
    } else if (
      control.terminalReasonCode !== undefined
      && control.terminalReasonCode !== aggregate.terminalReasonCode
    ) {
      return undefined
    }
    const appendInput = {
      executionId: control.executionId,
      expectedVersion: control.version,
      eventType: 'settled' as const,
      payload: aggregateTerminalPayload(aggregate),
      observedAt: normalizeTimestamp(now()),
    }
    try {
      const rolled = input.controlStore.append(appendInput).control
      return exactSettledControl(rolled, control, aggregate, false) ? rolled : undefined
    } catch {
      const concurrent = input.controlStore.getByExecutionId(control.executionId)
      return concurrent && exactSettledControl(concurrent, control, aggregate, false)
        ? concurrent
        : undefined
    }
  }

  function recoverLeaseToken(
    control: StoredExecutionControl,
  ): string | Promise<string | undefined> | undefined {
    try {
      const recovered = input.credentialFactory.recoverLeaseToken({
        executionId: control.executionId,
        leaseTokenSha256: control.leaseTokenSha256,
        encryptedLeaseCredential: control.encryptedLeaseCredential,
      })
      if (typeof recovered === 'string') {
        return recovered
      }
      return recovered.catch(() => undefined)
    } catch {
      return undefined
    }
  }

  async function reconnectBeforeDeadline(options: {
    control: StoredExecutionControl
    leaseToken: string
    leaseEpoch?: number
    deadlineAt: number | undefined
    terminalControlVersions?: readonly number[]
    signal?: AbortSignal
  }): Promise<RuntimeCommandBrokerReconnectResult | undefined> {
    options.signal?.throwIfAborted()
    const remainingMs = options.deadlineAt === undefined ? undefined : options.deadlineAt - Date.now()
    if (remainingMs !== undefined && remainingMs <= 0) return undefined
    const abortController = new AbortController()
    let reconnect: Promise<unknown>
    try {
      reconnect = input.reconnector.reconnect({
        commandId: options.control.commandId,
        executionId: options.control.executionId,
        leaseToken: options.leaseToken,
        leaseEpoch: options.leaseEpoch ?? options.control.leaseEpoch,
        controlVersion: options.control.version,
        brokerEndpointRef: options.control.brokerEndpointRef,
        ...(options.terminalControlVersions
          ? { terminalControlVersions: options.terminalControlVersions }
          : {}),
        signal: abortController.signal,
      })
    } catch {
      abortController.abort()
      return undefined
    }
    return new Promise((resolve, reject) => {
      let completed = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (completed) return
        completed = true
        cleanup()
        abortController.abort(options.signal?.reason)
        reject(options.signal?.reason)
      }
      const finish = (value: unknown) => {
        if (completed) return
        completed = true
        cleanup()
        resolve(normalizeTerminalReconnectResult(value, options.leaseToken))
      }
      if (remainingMs !== undefined) timer = setTimeout(() => {
        if (completed) return
        completed = true
        cleanup()
        abortController.abort()
        resolve(undefined)
      }, remainingMs)
      timer?.unref?.()
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) onAbort()
      void reconnect.then(
        (value) => finish(value),
        () => finish(undefined),
      )
    })
  }
}

type SettledRecoveryDecision = Extract<
  ReturnType<typeof decideRuntimeCommandExecutionRecovery>,
  { action: 'settle' }
>

const SAFE_TERMINATION_REASON = /^[a-z0-9_.-]{1,128}$/

function exactAggregateJournalHead(
  aggregate: RuntimeCommandAggregate,
  journal: readonly RuntimeCommandJournalEvent[],
): RuntimeCommandJournalEvent | undefined {
  const latest = journal[journal.length - 1]
  if (
    !latest
    || aggregate.schemaVersion !== 1
    || latest.commandId !== aggregate.commandId
    || latest.sequence !== aggregate.version
    || latest.eventId !== aggregate.lastEventId
    || latest.eventType !== aggregate.state
    || latest.payloadSha256 !== sha256(latest.payloadJson)
  ) return undefined
  return latest
}

function exactLateTerminalMatchesFactTruth(
  aggregate: RuntimeCommandAggregate,
  journal: readonly RuntimeCommandJournalEvent[],
  payload: Extract<RuntimeCommandFactRecoveryDecision, { action: 'settle' }>['payload'],
): boolean {
  const latest = journal[journal.length - 1]
  if (
    !latest
    || !factPayloadMatchesAggregate(latest, aggregate)
    || payload.finalStateKnown !== true
    || payload.targetProcessSpawnState === 'unknown'
  ) return false

  if (aggregate.state !== 'orphaned_unconfirmed') {
    return aggregate.finalStateKnown === false
      && aggregate.targetProcessSpawnState !== 'unknown'
      && payload.targetProcessSpawnState === aggregate.targetProcessSpawnState
  }
  if (
    aggregate.targetProcessSpawnState !== 'unknown'
    || aggregate.finalStateKnown
    || aggregate.terminalReasonCode !== 'runtime_command_orphaned_unconfirmed'
    || aggregate.version <= 1
  ) return false

  const previous = journal[journal.length - 2]
  if (
    !previous
    || previous.commandId !== aggregate.commandId
    || previous.sequence !== aggregate.version - 1
    || previous.eventId !== runtimeCommandEventId(aggregate.commandId, aggregate.version - 1)
    || previous.payloadSha256 !== sha256(previous.payloadJson)
  ) return false
  const expectedTarget = previous.eventType === 'prepared'
    ? 'not_started'
    : previous.eventType === 'spawn_observed'
      || previous.eventType === 'backgrounded'
      || previous.eventType === 'termination_requested'
      ? 'started'
      : undefined
  if (!expectedTarget || payload.targetProcessSpawnState !== expectedTarget) return false

  let previousPayload: unknown
  try {
    previousPayload = JSON.parse(previous.payloadJson) as unknown
  } catch {
    return false
  }
  if (!previousPayload || typeof previousPayload !== 'object' || Array.isArray(previousPayload)) {
    return false
  }
  const value = previousPayload as Record<string, unknown>
  return value.schemaVersion === 1
    && value.commandId === aggregate.commandId
    && value.sequence === aggregate.version - 1
    && value.eventType === previous.eventType
    && value.aggregateState === previous.eventType
    && value.targetProcessSpawnState === expectedTarget
    && value.finalStateKnown === false
}

function isExactAuthoritativeTermination(
  aggregate: RuntimeCommandAggregate,
  latest: RuntimeCommandJournalEvent,
  control: StoredExecutionControl,
  reasonCode: string,
): boolean {
  return aggregate.commandId === control.commandId
    && aggregate.state === 'termination_requested'
    && aggregate.targetProcessSpawnState === 'started'
    && aggregate.finalStateKnown === false
    && aggregate.terminalReasonCode === reasonCode
    && latest.eventType === 'termination_requested'
    && factPayloadMatchesAggregate(latest, aggregate)
}

function isExactAuthoritativeSettlement(
  aggregate: RuntimeCommandAggregate,
  latest: RuntimeCommandJournalEvent,
): boolean {
  return aggregate.state === 'settled'
    && aggregate.finalStateKnown === true
    && latest.eventType === 'settled'
    && factPayloadMatchesAggregate(latest, aggregate)
}

function factPayloadMatchesAggregate(
  event: RuntimeCommandJournalEvent,
  aggregate: RuntimeCommandAggregate,
): boolean {
  let payload: unknown
  try {
    payload = JSON.parse(event.payloadJson) as unknown
  } catch {
    return false
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const value = payload as Record<string, unknown>
  return value.schemaVersion === aggregate.schemaVersion
    && value.commandId === aggregate.commandId
    && value.sequence === aggregate.version
    && value.eventType === aggregate.state
    && value.aggregateState === aggregate.state
    && value.targetProcessSpawnState === aggregate.targetProcessSpawnState
    && value.finalStateKnown === aggregate.finalStateKnown
    && value.reasonCode === aggregate.terminalReasonCode
    && value.exitCode === aggregate.exitCode
    && value.signal === aggregate.signal
}

function aggregateTerminalPayload(aggregate: RuntimeCommandAggregate) {
  return {
    targetProcessSpawnState: aggregate.targetProcessSpawnState,
    finalStateKnown: true as const,
    ...(aggregate.terminalReasonCode
      ? { reasonCode: aggregate.terminalReasonCode }
      : {}),
    ...(aggregate.exitCode !== undefined ? { exitCode: aggregate.exitCode } : {}),
    ...(aggregate.signal !== undefined ? { signal: aggregate.signal } : {}),
  }
}

function exactSettledControl(
  candidate: StoredExecutionControl,
  previous: StoredExecutionControl,
  aggregate: RuntimeCommandAggregate,
  alreadySettled: boolean,
): boolean {
  return candidate.commandId === previous.commandId
    && candidate.executionId === previous.executionId
    && candidate.leaseTokenSha256 === previous.leaseTokenSha256
    && candidate.leaseEpoch === previous.leaseEpoch
    && candidate.brokerEndpointRef === previous.brokerEndpointRef
    && candidate.version === previous.version + (alreadySettled ? 0 : 1)
    && candidate.state === 'settled'
    && candidate.targetProcessSpawnState === aggregate.targetProcessSpawnState
    && candidate.finalStateKnown === true
    && candidate.terminalReasonCode === aggregate.terminalReasonCode
    && candidate.exitCode === aggregate.exitCode
    && candidate.signal === aggregate.signal
}

function exactTerminationRequestedControl(
  candidate: StoredExecutionControl,
  previous: StoredExecutionControl,
  reasonCode: string,
): boolean {
  return candidate.commandId === previous.commandId
    && candidate.executionId === previous.executionId
    && candidate.leaseTokenSha256 === previous.leaseTokenSha256
    && candidate.leaseEpoch === previous.leaseEpoch
    && candidate.brokerEndpointRef === previous.brokerEndpointRef
    && candidate.version === previous.version + 1
    && candidate.state === 'termination_requested'
    && candidate.targetProcessSpawnState === 'started'
    && candidate.finalStateKnown === false
    && candidate.terminalReasonCode === reasonCode
    && JSON.stringify(candidate.backgroundedReceipt) === JSON.stringify(previous.backgroundedReceipt)
}

function exactLateUnknownSettlementControl(
  candidate: StoredExecutionControl,
  previous: StoredExecutionControl,
  payload: Extract<RuntimeCommandFactRecoveryDecision, { action: 'settle' }>['payload'],
): boolean {
  return previous.state === 'unknown'
    && candidate.commandId === previous.commandId
    && candidate.executionId === previous.executionId
    && candidate.leaseTokenSha256 === previous.leaseTokenSha256
    && candidate.leaseEpoch === previous.leaseEpoch
    && candidate.brokerEndpointRef === previous.brokerEndpointRef
    && candidate.version === previous.version + 1
    && candidate.state === 'settled'
    && candidate.targetProcessSpawnState === payload.targetProcessSpawnState
    && candidate.finalStateKnown === true
    && candidate.terminalReasonCode === payload.reasonCode
    && candidate.exitCode === payload.exitCode
    && candidate.signal === payload.signal
}

function exactDurableTerminationIntent(
  store: RuntimeCommandExecutionControlStore,
  control: StoredExecutionControl,
): { reasonCode: string } | undefined {
  if (
    control.state !== 'termination_requested'
    || control.targetProcessSpawnState !== 'started'
    || typeof control.terminalReasonCode !== 'string'
    || !SAFE_TERMINATION_REASON.test(control.terminalReasonCode)
  ) return undefined
  let journal: readonly RuntimeCommandExecutionControlJournalEvent[]
  try {
    journal = store.listJournal(control.executionId)
  } catch {
    return undefined
  }
  const event = journal[journal.length - 1]
  if (
    !event
    || event.commandId !== control.commandId
    || event.executionId !== control.executionId
    || event.sequence !== control.version
    || event.eventId !== control.lastEventId
    || event.eventType !== 'termination_requested'
    || event.payloadSha256 !== sha256(event.payloadJson)
  ) return undefined
  try {
    const payload = JSON.parse(event.payloadJson) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
    const value = payload as Record<string, unknown>
    if (
      Object.keys(value).sort().join('\0') !== ['reasonCode', 'targetProcessSpawnState'].sort().join('\0')
      || value.reasonCode !== control.terminalReasonCode
      || value.targetProcessSpawnState !== control.targetProcessSpawnState
    ) return undefined
    return { reasonCode: control.terminalReasonCode }
  } catch {
    return undefined
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function persistRecoveredSettlement(
  store: RuntimeCommandExecutionControlStore,
  control: StoredExecutionControl,
  decision: SettledRecoveryDecision,
  observedAt: string,
): void {
  let expectedVersion = control.version
  if (decision.implicitTerminationRequested) {
    store.append({
      executionId: control.executionId,
      expectedVersion,
      eventType: 'termination_requested',
      payload: {
        targetProcessSpawnState: decision.terminal.targetProcessSpawnState,
        ...(decision.terminal.reasonCode ? { reasonCode: decision.terminal.reasonCode } : {}),
      },
      observedAt: normalizeTimestamp(observedAt),
    })
    expectedVersion += 1
  }
  store.append({
    executionId: control.executionId,
    expectedVersion,
    eventType: 'settled',
    payload: {
      targetProcessSpawnState: decision.terminal.targetProcessSpawnState,
      finalStateKnown: true,
      ...(decision.nativeControlVersion !== undefined ? { nativeControlVersion: decision.nativeControlVersion } : {}),
      ...(decision.reconciledLeaseEpoch !== undefined ? { leaseEpoch: decision.reconciledLeaseEpoch } : {}),
      ...(decision.terminal.reasonCode ? { reasonCode: decision.terminal.reasonCode } : {}),
      ...(decision.terminal.exitCode !== undefined ? { exitCode: decision.terminal.exitCode } : {}),
      ...(decision.terminal.signal !== undefined ? { signal: decision.terminal.signal } : {}),
    },
    observedAt: normalizeTimestamp(observedAt),
  })
  if (decision.nativeControlVersion === undefined && expectedVersion + 1 !== decision.controlVersion) {
    throw new Error('runtime_command_execution_recovery_unknown')
  }
}

function settledFactDecision(control: StoredExecutionControl): RuntimeCommandFactRecoveryDecision {
  return {
    action: 'settle',
    payload: {
      targetProcessSpawnState: control.targetProcessSpawnState,
      finalStateKnown: true,
      ...(control.terminalReasonCode ? { reasonCode: control.terminalReasonCode } : {}),
      ...(control.exitCode !== undefined ? { exitCode: control.exitCode } : {}),
      ...(control.signal !== undefined ? { signal: control.signal } : {}),
    },
  }
}

function settlementFactDecision(
  terminal: SettledRecoveryDecision['terminal'],
): RuntimeCommandFactRecoveryDecision {
  return {
    action: 'settle',
    payload: {
      targetProcessSpawnState: terminal.targetProcessSpawnState,
      finalStateKnown: true,
      ...(terminal.reasonCode ? { reasonCode: terminal.reasonCode } : {}),
      ...(terminal.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
      ...(terminal.signal !== undefined ? { signal: terminal.signal } : {}),
    },
  }
}

function exactTerminalDecision(
  snapshot: RuntimeCommandExecutionBrokerSnapshot | undefined,
  control: StoredExecutionControl,
  allowedControlVersions: readonly number[],
): RuntimeCommandFactRecoveryDecision | undefined {
  const normalized = snapshot ? normalizeBrokerRecoverySnapshot(snapshot) : undefined
  if (!normalized || typeof normalized !== 'object') return undefined
  const value = normalized as Record<string, unknown>
  if (
    value.commandId !== control.commandId
    || value.executionId !== control.executionId
    || value.leaseTokenHash !== control.leaseTokenSha256
    || value.leaseEpoch !== control.leaseEpoch
    || !allowedControlVersions.includes(value.controlVersion as number)
    || value.state !== 'settled'
    || value.observation !== 'terminated_confirmed'
    || !value.terminal
    || typeof value.terminal !== 'object'
  ) return undefined
  const terminal = validateTerminalObservationOrNull(value.terminal)
  return terminal ? settlementFactDecision(terminal) : undefined
}

function boundedPositiveInteger(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error('runtime_command_execution_recovery_unknown')
  }
  return value
}

function normalizeTerminalReconnectResult(
  input: unknown,
  leaseToken: string,
): RuntimeCommandBrokerReconnectResult | undefined {
  if (!isPlainRecord(input) || !hasExactOwnKeys(input, ['snapshot'])) return undefined
  try {
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(
      input.snapshot as RuntimeCommandBrokerTerminalPayload,
      leaseToken,
    )
    return { snapshot: receipt.payload }
  } catch {
    return undefined
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return prototype === Object.prototype || prototype === null
}

function hasExactOwnKeys(value: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value)
  return keys.length === expected.length
    && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function normalizeBrokerRecoverySnapshot(
  snapshot: RuntimeCommandExecutionBrokerSnapshot,
): RuntimeCommandExecutionBrokerSnapshot | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const value = snapshot as Record<string, unknown>
  const common = {
    commandId: value.commandId,
    executionId: value.executionId,
    leaseTokenHash: value.leaseTokenHash,
    leaseEpoch: value.leaseEpoch,
    controlVersion: value.controlVersion,
  }
  if (
    value.ownershipState === 'settled'
    && value.observation === 'terminal_observed'
    && value.finalStateKnown === true
  ) {
    return {
      ...common,
      state: 'settled',
      observation: 'terminated_confirmed',
      terminal: {
        finalStateKnown: true,
        targetProcessSpawnState: value.targetProcessSpawnState,
        reasonCode: value.reasonCode,
        exitCode: value.exitCode,
        signal: value.signal,
      },
    }
  }
  if (
    value.ownershipState === 'unknown'
    && value.observation === 'outcome_unknown'
    && value.finalStateKnown === false
  ) return { ...common, state: 'unknown', observation: 'unknown' }
  return undefined
}

function toSafeControlRecord(control: StoredExecutionControl) {
  const observation = control.state === 'reserved' || control.state === 'unknown'
    ? 'unknown'
    : control.state === 'settled'
      ? 'terminated_confirmed'
      : 'alive'
  return validateRuntimeCommandExecutionControlRecord({
    schemaVersion: 1,
    commandId: control.commandId,
    executionId: control.executionId,
    leaseTokenHash: control.leaseTokenSha256,
    leaseEpoch: control.leaseEpoch,
    version: control.version,
    state: control.state,
    observation,
    ...(control.backgroundedReceipt
      ? { backgroundedReceipt: control.backgroundedReceipt }
      : {}),
  })
}

function markUnknown(
  store: RuntimeCommandExecutionControlStore,
  control: StoredExecutionControl,
  observedAt: string,
): void {
  if (control.state === 'unknown' || control.state === 'settled') return
  store.append({
    executionId: control.executionId,
    expectedVersion: control.version,
    eventType: 'marked_unknown',
    payload: {
      targetProcessSpawnState: 'unknown',
      finalStateKnown: false,
      reasonCode: 'runtime_command_execution_recovery_unknown',
    },
    observedAt: normalizeTimestamp(observedAt),
  })
}

function normalizeTimestamp(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw new Error('runtime_command_execution_recovery_unknown')
  return new Date(timestamp).toISOString()
}

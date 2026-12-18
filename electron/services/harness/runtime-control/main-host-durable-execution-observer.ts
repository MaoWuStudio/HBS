// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'

import type {
  MainOwnedWorkspaceFileMutationEffectEvidence,
} from '../../tools/workspace-files/main-owned-workspace-capability-executor'
import {
  digestCanonicalRuntimeJson,
} from './canonical-runtime-json'
import {
  RuntimeDurableExecutionStoreError,
  type RuntimeDurableExecutionRecord,
  type RuntimeDurableExecutionAppendResult,
  type RuntimeDurableExecutionStore,
} from './runtime-durable-execution-store'

const INVOCATION_DIGEST_DOMAIN = 'hbs.main-host-durable-execution.invocation.v1'
const CAPABILITY_DIGEST_DOMAIN = 'hbs.main-host-durable-execution.capability.v1'
const WORKSPACE_DIGEST_DOMAIN = 'hbs.main-host-durable-execution.workspace.v1'
const INTENT_DIGEST_DOMAIN = 'hbs.main-host-durable-execution.intent.v1'
const EFFECT_EVIDENCE_DIGEST_DOMAIN = 'hbs.main-host-durable-execution.effect-evidence.v1'

export type MainHostDurableExecutionObserverErrorCode =
  | 'main_host_durable_execution_invalid_input'
  | 'main_host_durable_execution_intent_diverged'
  | 'main_host_durable_execution_state_conflict'
  | 'main_host_durable_execution_result_invalid'
  | 'main_host_durable_execution_projection_failed'
  | 'main_host_durable_execution_persistence_failed'

export class MainHostDurableExecutionObserverError extends Error {
  readonly code: MainHostDurableExecutionObserverErrorCode

  constructor(code: MainHostDurableExecutionObserverErrorCode) {
    super(code)
    this.name = 'MainHostDurableExecutionObserverError'
    this.code = code
  }
}

export type MainHostDurableMutationCapability = Pick<
  RuntimeCapabilityEntry,
  'id' | 'name' | 'kind' | 'actionKind' | 'sourceRef'
>

export interface MainHostDurableExecutionAdmissionInput {
  readonly sessionId: string
  readonly stableInvocationIdentity: string
  readonly capability: Readonly<MainHostDurableMutationCapability>
  readonly args: Readonly<Record<string, unknown>>
  readonly workspaceId: string
  readonly workspaceRoot: string
}

export interface MainHostDurableExecutionLease {
  readonly invocationId: string
  readonly version: number
  readonly state: 'admitted' | 'effect'
}

export type MainHostDurableExecutionAdmission =
  | Readonly<{
      kind: 'fresh'
      lease: MainHostDurableExecutionLease
    }>
  | Readonly<{
      kind: 'result_recorded'
      invocationId: string
      resultDigest: string
    }>
  | Readonly<{
      kind: 'blocked'
      invocationId: string
      state: 'admitted' | 'effect' | 'unknown'
    }>

export interface MainHostDurableExecutionResultBinding {
  readonly invocationId: string
  readonly resultDigest: string
}

export interface MainHostDurableExecutionCommit {
  readonly outboxId: string
  readonly invocationId: string
  readonly sequence: number
}

export interface MainHostDurableExecutionProjectionAcknowledgement {
  readonly outboxId: string
  readonly state: 'projected'
}

export interface MainHostDurableExecutionObserver {
  admit(input: MainHostDurableExecutionAdmissionInput): MainHostDurableExecutionAdmission
  markEffect(
    lease: MainHostDurableExecutionLease,
    evidence: Readonly<MainOwnedWorkspaceFileMutationEffectEvidence>,
  ): MainHostDurableExecutionLease
  settleResult(
    lease: MainHostDurableExecutionLease,
    result: Readonly<RuntimeCapabilityExecutionResult>,
  ): MainHostDurableExecutionResultBinding
  settleUnknown(
    lease: MainHostDurableExecutionLease,
    reasonCode: string,
  ): Readonly<{
    invocationId: string
    state: 'unknown'
  }>
}

export function createMainHostDurableExecutionObserver(input: Readonly<{
  store: RuntimeDurableExecutionStore
  now?: () => string
  onCommitted?: (
    commit: MainHostDurableExecutionCommit,
  ) => MainHostDurableExecutionProjectionAcknowledgement
}>): MainHostDurableExecutionObserver {
  const now = input.now ?? (() => new Date().toISOString())

  const acknowledgeCommit = (append: RuntimeDurableExecutionAppendResult): void => {
    if (!input.onCommitted) return
    try {
      const acknowledgement = input.onCommitted(Object.freeze({
        outboxId: append.outbox.outboxId,
        invocationId: append.outbox.invocationId,
        sequence: append.outbox.sequence,
      }))
      if (
        !isPlainDataRecord(acknowledgement)
        || acknowledgement.outboxId !== append.outbox.outboxId
        || acknowledgement.state !== 'projected'
      ) throw observerError('main_host_durable_execution_projection_failed')
    } catch {
      throw observerError('main_host_durable_execution_projection_failed')
    }
  }

  const run = <T>(operation: () => T): T => {
    try {
      return operation()
    } catch (error) {
      throw normalizeObserverError(error)
    }
  }

  const observer: MainHostDurableExecutionObserver = {
    admit(admissionInput: MainHostDurableExecutionAdmissionInput) {
      return run(() => {
        const identity = prepareAdmissionIdentity(admissionInput)
        const admitted = input.store.admit({
          ...identity,
          capabilityId: admissionInput.capability.id,
          capabilityName: admissionInput.capability.name,
          sessionId: admissionInput.sessionId,
          observedAt: now(),
        })
        if (!admitted.exactRetry) acknowledgeCommit(admitted)
        return projectAdmission(admitted.record, admitted.exactRetry)
      })
    },

    markEffect(
      lease: MainHostDurableExecutionLease,
      evidence: Readonly<MainOwnedWorkspaceFileMutationEffectEvidence>,
    ) {
      return run(() => {
        assertLease(lease)
        if (lease.state !== 'admitted') {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        const current = input.store.get(lease.invocationId)
        if (
          !current
          || current.version !== lease.version
          || current.state !== lease.state
        ) throw observerError('main_host_durable_execution_state_conflict')
        if (current.capabilityName !== evidence.capability) {
          throw observerError('main_host_durable_execution_invalid_input')
        }
        assertEffectEvidence(evidence)
        const evidenceDigest = digestOrThrow({
          domain: EFFECT_EVIDENCE_DIGEST_DOMAIN,
          capability: evidence.capability,
          evidenceCode: evidence.evidenceCode,
          contentDigest: evidence.contentDigest,
          created: evidence.created,
          byteLength: evidence.byteLength,
        })
        const effect = input.store.markEffect({
          invocationId: lease.invocationId,
          expectedVersion: lease.version,
          reasonCode: evidence.evidenceCode,
          evidenceDigest,
          observedAt: now(),
        })
        acknowledgeCommit(effect)
        if (effect.record.state !== 'effect') {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        return freezeLease(effect.record)
      })
    },

    settleResult(
      lease: MainHostDurableExecutionLease,
      result: Readonly<RuntimeCapabilityExecutionResult>,
    ) {
      return run(() => {
        assertLease(lease)
        if (lease.state === 'admitted' && !isProvenPreEffectResult(result)) {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        const settled = input.store.settleResult({
          invocationId: lease.invocationId,
          expectedVersion: lease.version,
          result,
          observedAt: now(),
        })
        acknowledgeCommit(settled)
        if (settled.record.state !== 'result' || !settled.record.resultDigest) {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        return Object.freeze({
          invocationId: settled.record.invocationId,
          resultDigest: settled.record.resultDigest,
        })
      })
    },

    settleUnknown(lease: MainHostDurableExecutionLease, reasonCode: string) {
      return run(() => {
        assertLease(lease)
        if (lease.state !== 'admitted') {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        const settled = input.store.settleUnknown({
          invocationId: lease.invocationId,
          expectedVersion: lease.version,
          reasonCode,
          observedAt: now(),
        })
        acknowledgeCommit(settled)
        if (settled.record.state !== 'unknown') {
          throw observerError('main_host_durable_execution_state_conflict')
        }
        return Object.freeze({
          invocationId: settled.record.invocationId,
          state: 'unknown' as const,
        })
      })
    },
  }
  return Object.freeze(observer)
}

function prepareAdmissionIdentity(input: MainHostDurableExecutionAdmissionInput): Readonly<{
  invocationId: string
  intentDigest: string
  capabilityDigest: string
  workspaceDigest: string
}> {
  assertNonEmptyString(input.sessionId)
  assertNonEmptyString(input.stableInvocationIdentity)
  assertNonEmptyString(input.workspaceId)
  assertNonEmptyString(input.workspaceRoot)
  if (!isPlainDataRecord(input.args)) {
    throw observerError('main_host_durable_execution_invalid_input')
  }
  assertCapability(input.capability)

  const invocationId = digestOrThrow({
    domain: INVOCATION_DIGEST_DOMAIN,
    sessionId: input.sessionId,
    stableInvocationIdentity: input.stableInvocationIdentity,
  })
  const capabilityDigest = digestOrThrow({
    domain: CAPABILITY_DIGEST_DOMAIN,
    id: input.capability.id,
    name: input.capability.name,
    kind: input.capability.kind,
    actionKind: input.capability.actionKind ?? null,
    sourceRef: {
      kind: input.capability.sourceRef.kind,
      id: input.capability.sourceRef.id,
      name: input.capability.sourceRef.name,
      scope: input.capability.sourceRef.scope ?? null,
      source: input.capability.sourceRef.source ?? null,
    },
  })
  const workspaceDigest = digestOrThrow({
    domain: WORKSPACE_DIGEST_DOMAIN,
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
  const intentDigest = digestOrThrow({
    domain: INTENT_DIGEST_DOMAIN,
    invocationId,
    sessionId: input.sessionId,
    capabilityDigest,
    workspaceDigest,
    args: input.args,
  })
  return Object.freeze({
    invocationId,
    intentDigest,
    capabilityDigest,
    workspaceDigest,
  })
}

function projectAdmission(
  record: RuntimeDurableExecutionRecord,
  exactRetry: boolean,
): MainHostDurableExecutionAdmission {
  if (!exactRetry && record.state === 'admitted') {
    return Object.freeze({
      kind: 'fresh' as const,
      lease: freezeLease(record),
    })
  }
  if (record.state === 'result' && record.resultDigest) {
    return Object.freeze({
      kind: 'result_recorded' as const,
      invocationId: record.invocationId,
      resultDigest: record.resultDigest,
    })
  }
  if (record.state === 'admitted' || record.state === 'effect' || record.state === 'unknown') {
    return Object.freeze({
      kind: 'blocked' as const,
      invocationId: record.invocationId,
      state: record.state,
    })
  }
  throw observerError('main_host_durable_execution_state_conflict')
}

function freezeLease(
  record: Pick<RuntimeDurableExecutionRecord, 'invocationId' | 'version' | 'state'>,
): MainHostDurableExecutionLease {
  if (record.state !== 'admitted' && record.state !== 'effect') {
    throw observerError('main_host_durable_execution_state_conflict')
  }
  return Object.freeze({
    invocationId: record.invocationId,
    version: record.version,
    state: record.state,
  })
}

function assertLease(value: MainHostDurableExecutionLease): void {
  if (
    !value
    || typeof value !== 'object'
    || !/^[0-9a-f]{64}$/u.test(value.invocationId)
    || !Number.isSafeInteger(value.version)
    || value.version < 1
    || (value.state !== 'admitted' && value.state !== 'effect')
  ) throw observerError('main_host_durable_execution_invalid_input')
}

function assertCapability(value: Readonly<MainHostDurableMutationCapability>): void {
  if (
    !value
    || typeof value !== 'object'
    || (value.name !== 'file_write' && value.name !== 'file_edit')
    || value.actionKind !== 'write'
  ) throw observerError('main_host_durable_execution_invalid_input')
  assertNonEmptyString(value.id)
  assertNonEmptyString(value.kind)
  assertNonEmptyString(value.sourceRef?.kind)
  assertNonEmptyString(value.sourceRef?.id)
  assertNonEmptyString(value.sourceRef?.name)
  if (value.sourceRef.scope !== undefined) assertNonEmptyString(value.sourceRef.scope)
  if (value.sourceRef.source !== undefined) assertNonEmptyString(value.sourceRef.source)
}

function assertEffectEvidence(
  value: Readonly<MainOwnedWorkspaceFileMutationEffectEvidence>,
): void {
  if (
    !isPlainDataRecord(value)
    || value.evidenceCode !== 'host_authorized_file_replace_committed'
    || (value.capability !== 'file_write' && value.capability !== 'file_edit')
    || typeof value.created !== 'boolean'
    || !Number.isSafeInteger(value.byteLength)
    || value.byteLength < 0
  ) throw observerError('main_host_durable_execution_invalid_input')
  assertNonEmptyString(value.contentDigest)
}

function isProvenPreEffectResult(
  value: Readonly<RuntimeCapabilityExecutionResult>,
): boolean {
  if (!Array.isArray(value.auditEvents) || value.auditEvents.length === 0) return false
  const terminal = value.auditEvents[value.auditEvents.length - 1]
  if (!isPlainDataRecord(terminal)) return false
  const data = terminal.data
  return isPlainDataRecord(data) && data.targetStarted === false
}

function assertNonEmptyString(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    throw observerError('main_host_durable_execution_invalid_input')
  }
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== 'string') return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(descriptor?.enumerable && 'value' in descriptor)
  })
}

function digestOrThrow(value: unknown): string {
  const digest = digestCanonicalRuntimeJson(value)
  if (!digest) throw observerError('main_host_durable_execution_invalid_input')
  return digest
}

function normalizeObserverError(error: unknown): MainHostDurableExecutionObserverError {
  if (error instanceof MainHostDurableExecutionObserverError) return error
  if (!(error instanceof RuntimeDurableExecutionStoreError)) {
    return observerError('main_host_durable_execution_persistence_failed')
  }
  switch (error.code) {
    case 'runtime_durable_execution_invalid_input':
      return observerError('main_host_durable_execution_invalid_input')
    case 'runtime_durable_execution_intent_diverged':
      return observerError('main_host_durable_execution_intent_diverged')
    case 'runtime_durable_execution_result_snapshot_invalid':
    case 'runtime_durable_execution_result_schema_invalid':
    case 'runtime_durable_execution_result_replay_diverged':
      return observerError('main_host_durable_execution_result_invalid')
    case 'runtime_durable_execution_not_found':
    case 'runtime_durable_execution_replay_diverged':
    case 'runtime_durable_execution_version_conflict':
    case 'runtime_durable_execution_invalid_transition':
      return observerError('main_host_durable_execution_state_conflict')
    default:
      return observerError('main_host_durable_execution_persistence_failed')
  }
}

function observerError(
  code: MainHostDurableExecutionObserverErrorCode,
): MainHostDurableExecutionObserverError {
  return new MainHostDurableExecutionObserverError(code)
}

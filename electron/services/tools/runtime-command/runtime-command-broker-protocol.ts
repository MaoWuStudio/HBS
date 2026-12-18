// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCommandBackgroundedReceipt,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import { RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES } from '@shared/commands/runtimeCommandLimits'
import { isWindowsCommandSandboxSetupDiagnosticCode } from '@shared/commands/windowsCommandSandboxDiagnostics'
import { createHash, createHmac, timingSafeEqual } from 'crypto'
import {
  validateRuntimeCommandBackgroundedReceipt,
  validateRuntimeCommandExecutionId,
} from './runtime-command-execution-identity'
import {
  normalizeRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'

export const RUNTIME_COMMAND_BROKER_PROTOCOL_VERSION = 1 as const
/** Bootstrap v7 separates the startup watchdog from target execution time. */
export const RUNTIME_COMMAND_BROKER_BOOTSTRAP_PROTOCOL_VERSION = 15 as const
export const BROKER_BOOTSTRAP_MAX_BYTES = 8 * 1024 * 1024
export const BROKER_CONTROL_MAX_BYTES = 64 * 1024
// Legacy native launch/output-accounting ceiling. Output continues draining
// past this value and is bounded only in retained Host projections.
export const RUNTIME_COMMAND_HARD_MAX_OUTPUT_BYTES = RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES

export type RuntimeCommandBrokerProtocolErrorCode =
  | 'runtime_command_broker_protocol_rejected'
  | 'runtime_command_broker_frame_too_large'
  | 'runtime_command_broker_receipt_invalid'

export class RuntimeCommandBrokerProtocolError extends Error {
  readonly name = 'RuntimeCommandBrokerProtocolError'

  constructor(readonly code: RuntimeCommandBrokerProtocolErrorCode) {
    super(code)
  }
}

export interface RuntimeCommandBrokerHandoffControl {
  type: 'handoff_commit'
  schemaVersion: 1
  executionId: string
  leaseToken: string
  leaseEpoch: number
  journalSequence: number
  aggregateVersion: number
  journalEventId: string
  payloadSha256: string
}

export type RuntimeCommandBrokerOwnershipState =
  | 'foreground_owned'
  | 'background_owned'
  | 'termination_requested'
  | 'settled'
  | 'unknown'

export type RuntimeCommandBrokerObservation =
  | 'not_started'
  | 'target_spawn_observed'
  | 'handoff_pending'
  | 'handoff_committed'
  | 'lease_extended'
  | 'termination_requested'
  | 'terminal_observed'
  | 'outcome_unknown'

export type RuntimeCommandBrokerTargetProcessSpawnState = 'not_started' | 'started' | 'unknown'

export type RuntimeCommandRunnerFailureStage =
  | 'spawn_request_validation'
  | 'runner_identity_validation'
  | 'authorization_validation'
  | 'policy_root_capture'
  | 'policy_root_pre_spawn_revalidation'
  | 'target_preparation'
  | 'commit_validation'
  | 'policy_root_commit_revalidation'
  | 'authorization_commit_validation'
  | 'target_resume'
  | 'post_start_control'

export type RuntimeCommandBrokerControlRequestType =
  | 'stdin'
  | 'close_stdin'
  | 'resize_terminal'
  | 'terminate'
  | 'extend_lease'
  | 'handoff_pending'
  | 'handoff_commit'

export type RuntimeCommandBrokerEventType =
  | 'status'
  | 'target_started'
  | 'output'
  | 'control_accepted'
  | 'protocol_error'
  | 'terminal'
  | 'unknown'

type RuntimeCommandRestrictedSandboxJobEvidence =
  | {
      readonly schemaVersion: 1
      readonly jobLimitFlags: 0x2000
      readonly jobAllowsBreakaway: false
    }
  | {
      readonly schemaVersion: 2
      readonly jobLimitFlags: 0x2800
      readonly jobAllowsBreakaway: true
    }
  | {
      readonly schemaVersion: 3
      readonly jobLimitFlags: 0x2800
      readonly jobAllowsBreakaway: true
      readonly terminalSession: RuntimeCommandTerminalSession
    }

type RuntimeCommandElevatedSandboxEvidence = {
  readonly type: 'codex_native_windows_elevated'
  readonly policySha256: string
  readonly networkAccess: 'restricted' | 'enabled'
  readonly filesystemEnforcement: 'acl_and_write_restricted_token'
  readonly networkEnforcement:
    | 'windows_firewall_offline_account'
    | 'online_account'
    | 'managed_proxy_offline_account'
  readonly processTreeEnforcement: 'atomic_job_assignment'
  readonly setupDeepReadinessVerified: true
  readonly runtimeAclPolicyApplied: true
  readonly nullDeviceAclApplied: boolean
  readonly setupWasLaunched: boolean
  readonly runnerProcessId: number
  readonly targetProcessId: number
  readonly runnerAccountSid: string
  readonly restrictedTokenFlags: number
  readonly restrictingSidsSha256: string
  readonly privateDesktopUsed: boolean
  readonly privateDesktopName: string | null
  readonly pipeClientPidVerified: true
  readonly targetTokenReverified: true
  readonly atomicJobMembershipReverified: true
  readonly managedNetworkProxy?: Readonly<RuntimeCommandManagedNetworkProxyEvidence>
}

export interface RuntimeCommandManagedNetworkProxyEvidence {
  readonly proxyPorts: readonly number[]
  readonly restrictingSidSha256: `sha256:${string}`
  readonly allowLocalBinding: boolean
  readonly configSha256: `sha256:${string}`
  readonly restrictingSidInToken: true
}

type RuntimeCommandUnelevatedSandboxEvidence = {
  readonly type: 'codex_native_windows_unelevated'
  readonly policySha256: string
  readonly networkAccess: 'restricted' | 'enabled'
  readonly filesystemEnforcement: 'capability_acl_and_write_restricted_token'
  readonly networkEnforcement: 'environment_offline_controls' | 'enabled'
  readonly processTreeEnforcement: 'atomic_job_assignment'
  readonly runtimeAclPolicyApplied: true
  readonly nullDeviceAclApplied: boolean
  readonly targetProcessId: number
  readonly currentUserSid: string
  readonly restrictedTokenFlags: number
  readonly restrictingSidsSha256: string
  readonly privateDesktopUsed: boolean
  readonly privateDesktopName: string | null
  readonly targetTokenReverified: true
  readonly atomicJobMembershipReverified: true
  readonly environmentOfflineControlsApplied: boolean
}

export type RuntimeCommandSandboxEvidence =
  | {
      readonly type: 'explicit_host_full_access'
      readonly schemaVersion: 1
      readonly policySha256: string
      readonly filesystemEnforcement: 'not_enforced'
      readonly networkEnforcement: 'not_enforced'
      readonly processTreeEnforcement: 'atomic_job_assignment'
      readonly jobLimitFlags: 0x2000
      readonly atomicJobMembershipReverified: true
    }
  | {
      readonly type: 'explicit_host_full_access'
      readonly schemaVersion: 2
      readonly policySha256: string
      readonly filesystemEnforcement: 'not_enforced'
      readonly networkEnforcement: 'not_enforced'
      readonly processTreeEnforcement: 'atomic_job_assignment'
      readonly jobLimitFlags: 0x2000
      readonly atomicJobMembershipReverified: true
      readonly terminalSession: RuntimeCommandTerminalSession
    }
  | (RuntimeCommandElevatedSandboxEvidence & RuntimeCommandRestrictedSandboxJobEvidence)
  | (RuntimeCommandUnelevatedSandboxEvidence & RuntimeCommandRestrictedSandboxJobEvidence)

interface RuntimeCommandBrokerEnvelopeCommon {
  type: RuntimeCommandBrokerEventType
  schemaVersion: 1
  executionId: string
  commandId: string
  leaseTokenHash: string
  controlVersion: number
  brokerEventSequence: number
  ownershipState: RuntimeCommandBrokerOwnershipState
  state: RuntimeCommandBrokerOwnershipState
  observation: RuntimeCommandBrokerObservation
  leaseEpoch: number
}

export type RuntimeCommandBrokerEnvelope =
  | (RuntimeCommandBrokerEnvelopeCommon & {
      type: 'status'
      targetProcessSpawnState: RuntimeCommandBrokerTargetProcessSpawnState
      finalStateKnown: false
      deadlineAtMs: number
      foregroundDeadlineAtMs?: number
      hardSafetyDeadlineAtMs?: number
      backgroundLeaseDeadlineAtMs?: number
      sandboxEvidence?: RuntimeCommandSandboxEvidence
    })
  | (RuntimeCommandBrokerEnvelopeCommon & {
      type: 'target_started'
      ownershipState: 'foreground_owned'
      state: 'foreground_owned'
      observation: 'target_spawn_observed'
      controlVersion: 2
      targetProcessSpawnState: 'started'
      finalStateKnown: false
      deadlineAtMs: number
      foregroundDeadlineAtMs: number
      hardSafetyDeadlineAtMs: number
      sandboxEvidence?: RuntimeCommandSandboxEvidence
    })
  | (RuntimeCommandBrokerEnvelopeCommon & {
      type: 'output'
      stream: 'stdout' | 'stderr'
      chunkBase64: string
    })
  | (RuntimeCommandBrokerEnvelopeCommon & {
      type: 'control_accepted'
      requestType: RuntimeCommandBrokerControlRequestType
      deadlineAtMs: number
      foregroundDeadlineAtMs?: number
      hardSafetyDeadlineAtMs?: number
      backgroundLeaseDeadlineAtMs?: number
    })
  | (RuntimeCommandBrokerEnvelopeCommon & {
      type: 'protocol_error'
      reasonCode: 'runtime_command_broker_protocol_rejected'
    })
  | (RuntimeCommandBrokerEnvelopeCommon & RuntimeCommandBrokerTerminalFields & {
      type: 'terminal'
      ownershipState: 'settled'
      state: 'settled'
      observation: 'terminal_observed'
      targetProcessSpawnState: 'started'
      finalStateKnown: true
      sandboxEvidence?: RuntimeCommandSandboxEvidence
    })
  | (RuntimeCommandBrokerEnvelopeCommon & RuntimeCommandBrokerTerminalFields & {
      type: 'unknown'
      ownershipState: 'unknown'
      state: 'unknown'
      observation: 'outcome_unknown'
      targetProcessSpawnState: 'unknown'
      finalStateKnown: false
      sandboxEvidence?: RuntimeCommandSandboxEvidence
    })

interface RuntimeCommandBrokerTerminalFields {
  targetProcessSpawnState: RuntimeCommandBrokerTargetProcessSpawnState
  finalStateKnown: boolean
  reasonCode: string
  windowsErrorCode?: number
  runnerStage?: RuntimeCommandRunnerFailureStage
  setupIssueCodes?: string[]
  exitCode: number | null
  signal: string | null
  outputBytes: number
  outputTruncated: boolean
  observedAtMs: number
  sandboxEvidence?: RuntimeCommandSandboxEvidence
}

export type RuntimeCommandBrokerTerminalPayload =
  | RuntimeCommandBrokerKnownTerminalPayload
  | RuntimeCommandBrokerUnknownTerminalPayload

interface RuntimeCommandBrokerTerminalPayloadCommon {
  schemaVersion: 1
  executionId: string
  commandId: string
  leaseTokenHash: string
  controlVersion: number
  brokerEventSequence: number
  leaseEpoch: number
  ownershipState: 'settled' | 'unknown'
  observation: 'terminal_observed' | 'outcome_unknown'
  targetProcessSpawnState: RuntimeCommandBrokerTargetProcessSpawnState
  finalStateKnown: boolean
  reasonCode: string
  windowsErrorCode?: number
  runnerStage?: RuntimeCommandRunnerFailureStage
  setupIssueCodes?: string[]
  exitCode: number | null
  signal: string | null
  outputBytes: number
  outputTruncated: boolean
  observedAtMs: number
  sandboxEvidence?: RuntimeCommandSandboxEvidence
}

export interface RuntimeCommandBrokerKnownTerminalPayload
  extends RuntimeCommandBrokerTerminalPayloadCommon {
  ownershipState: 'settled'
  observation: 'terminal_observed'
  finalStateKnown: true
}

export interface RuntimeCommandBrokerUnknownTerminalPayload
  extends RuntimeCommandBrokerTerminalPayloadCommon {
  ownershipState: 'unknown'
  observation: 'outcome_unknown'
  finalStateKnown: false
}

export interface RuntimeCommandBrokerTerminalReceipt {
  payload: RuntimeCommandBrokerTerminalPayload
  hmacSha256: string
}

const SHA256 = /^[a-f0-9]{64}$/
const SAFE_REASON = /^[a-z0-9_.-]{1,128}$/
const SAFE_SIGNAL = /^SIG[A-Z0-9]{1,13}$/
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const EVENT_TYPES = new Set<RuntimeCommandBrokerEnvelope['type']>([
  'status',
  'target_started',
  'output',
  'control_accepted',
  'protocol_error',
  'terminal',
  'unknown',
])
const OWNERSHIP_STATES = new Set<RuntimeCommandBrokerOwnershipState>([
  'foreground_owned',
  'background_owned',
  'termination_requested',
  'settled',
  'unknown',
])
const OBSERVATIONS = new Set<RuntimeCommandBrokerObservation>([
  'not_started',
  'target_spawn_observed',
  'handoff_pending',
  'handoff_committed',
  'lease_extended',
  'termination_requested',
  'terminal_observed',
  'outcome_unknown',
])
const TARGET_SPAWN_STATES = new Set<RuntimeCommandBrokerTargetProcessSpawnState>([
  'not_started',
  'started',
  'unknown',
])
const RUNNER_FAILURE_STAGES = new Set<RuntimeCommandRunnerFailureStage>([
  'spawn_request_validation',
  'runner_identity_validation',
  'authorization_validation',
  'policy_root_capture',
  'policy_root_pre_spawn_revalidation',
  'target_preparation',
  'commit_validation',
  'policy_root_commit_revalidation',
  'authorization_commit_validation',
  'target_resume',
  'post_start_control',
])
const CONTROL_REQUEST_TYPES = new Set<RuntimeCommandBrokerControlRequestType>([
  'stdin',
  'close_stdin',
  'resize_terminal',
  'terminate',
  'extend_lease',
  'handoff_pending',
  'handoff_commit',
])
const COMMON_EVENT_KEYS = new Set([
  'type', 'schemaVersion', 'executionId', 'commandId', 'leaseTokenHash', 'controlVersion',
  'brokerEventSequence', 'ownershipState', 'state', 'observation', 'leaseEpoch',
])

export function encodeRuntimeCommandBrokerFrame(value: unknown, maxBytes: number): Buffer {
  const limit = positiveBound(maxBytes)
  let body: Buffer
  try {
    body = Buffer.from(JSON.stringify(value), 'utf8')
  } catch {
    throw protocolError('runtime_command_broker_protocol_rejected')
  }
  if (body.length === 0 || body.length > limit) {
    throw protocolError('runtime_command_broker_frame_too_large')
  }
  const result = Buffer.allocUnsafe(4 + body.length)
  result.writeUInt32BE(body.length, 0)
  body.copy(result, 4)
  return result
}

export function decodeRuntimeCommandBrokerFrame(frame: Buffer, maxBytes: number): unknown {
  const limit = positiveBound(maxBytes)
  if (!Buffer.isBuffer(frame) || frame.length < 6) {
    throw protocolError('runtime_command_broker_protocol_rejected')
  }
  const length = frame.readUInt32BE(0)
  if (length === 0 || length > limit) throw protocolError('runtime_command_broker_frame_too_large')
  if (frame.length !== length + 4) throw protocolError('runtime_command_broker_protocol_rejected')
  try {
    const value = JSON.parse(frame.subarray(4).toString('utf8')) as unknown
    if (!isRecord(value)) throw new Error('not object')
    return value
  } catch {
    throw protocolError('runtime_command_broker_protocol_rejected')
  }
}

export function createRuntimeCommandBrokerHandoffControl(input: {
  executionId: string
  leaseToken: string
  leaseEpoch: number
  receipt: RuntimeCommandBackgroundedReceipt
}): RuntimeCommandBrokerHandoffControl {
  const receipt = validateRuntimeCommandBackgroundedReceipt(input.receipt)
  return {
    type: 'handoff_commit',
    schemaVersion: 1,
    executionId: validateRuntimeCommandExecutionId(input.executionId),
    leaseToken: validateLeaseToken(input.leaseToken),
    leaseEpoch: positiveInteger(input.leaseEpoch),
    journalSequence: receipt.sequence,
    aggregateVersion: receipt.aggregateVersion,
    journalEventId: receipt.eventId,
    payloadSha256: receipt.payloadSha256,
  }
}

export function validateRuntimeCommandBrokerEnvelope(value: unknown, lifetime?: 'host_owned'): RuntimeCommandBrokerEnvelope {
  if (!isRecord(value) || value.schemaVersion !== 1 || !EVENT_TYPES.has(value.type as never)) reject()
  const common = normalizeEnvelopeCommon(value)

  switch (common.type) {
    case 'status': {
      const hasSandboxEvidence = hasOwn(value, 'sandboxEvidence')
      const targetProcessSpawnState = validateTargetSpawnState(value.targetProcessSpawnState)
      const targetStarted = targetProcessSpawnState === 'started'
      const hasBackgroundLeaseDeadline = hasOwn(value, 'backgroundLeaseDeadlineAtMs')
      if (!targetStarted && hasBackgroundLeaseDeadline) reject()
      requireExactKeys(value, plus(
        COMMON_EVENT_KEYS,
        'targetProcessSpawnState',
        'finalStateKnown',
        'deadlineAtMs',
        ...(targetStarted ? ['foregroundDeadlineAtMs', 'hardSafetyDeadlineAtMs'] : []),
        ...(hasBackgroundLeaseDeadline ? ['backgroundLeaseDeadlineAtMs'] : []),
        ...(hasSandboxEvidence ? ['sandboxEvidence'] : []),
      ))
      if (value.finalStateKnown !== false) reject()
      const deadlines = targetStarted
        ? validateStartedDeadlineFields(value, hasBackgroundLeaseDeadline, lifetime)
        : { deadlineAtMs: positiveInteger(value.deadlineAtMs) }
      if (hasSandboxEvidence && targetProcessSpawnState !== 'started') reject()
      const sandboxEvidence = hasSandboxEvidence
        ? validateRuntimeCommandSandboxEvidence(value.sandboxEvidence)
        : undefined
      validateLiveState(common, targetProcessSpawnState)
      if (targetStarted) {
        validateBackgroundLeaseDeadlinePresence(common, hasBackgroundLeaseDeadline)
      }
      return {
        ...common,
        type: 'status',
        targetProcessSpawnState,
        finalStateKnown: false,
        ...deadlines,
        ...(sandboxEvidence ? { sandboxEvidence } : {}),
      }
    }
    case 'target_started': {
      const hasSandboxEvidence = Object.prototype.hasOwnProperty.call(value, 'sandboxEvidence')
      requireExactKeys(value, plus(
        COMMON_EVENT_KEYS,
        'targetProcessSpawnState',
        'finalStateKnown',
        'deadlineAtMs',
        'foregroundDeadlineAtMs',
        'hardSafetyDeadlineAtMs',
        ...(hasSandboxEvidence ? ['sandboxEvidence'] : []),
      ))
      if (
        common.ownershipState !== 'foreground_owned'
        || common.state !== 'foreground_owned'
        || common.observation !== 'target_spawn_observed'
        || common.controlVersion !== 2
        || value.targetProcessSpawnState !== 'started'
        || value.finalStateKnown !== false
      ) reject()
      const sandboxEvidence = hasSandboxEvidence
        ? validateRuntimeCommandSandboxEvidence(value.sandboxEvidence)
        : undefined
      const deadlines = validateStartedDeadlineFields(value, false, lifetime)
      return {
        ...common,
        type: 'target_started',
        ownershipState: 'foreground_owned',
        state: 'foreground_owned',
        observation: 'target_spawn_observed',
        controlVersion: 2,
        targetProcessSpawnState: 'started',
        finalStateKnown: false,
        ...deadlines,
        ...(sandboxEvidence ? { sandboxEvidence } : {}),
      }
    }
    case 'output': {
      requireExactKeys(value, plus(COMMON_EVENT_KEYS, 'stream', 'chunkBase64'))
      validateLiveState(common)
      if (value.stream !== 'stdout' && value.stream !== 'stderr') reject()
      const chunkBase64 = validateOutputChunk(value.chunkBase64)
      return { ...common, type: 'output', stream: value.stream, chunkBase64 }
    }
    case 'control_accepted': {
      const targetStarted = common.observation !== 'not_started'
      const hasBackgroundLeaseDeadline = hasOwn(value, 'backgroundLeaseDeadlineAtMs')
      if (!targetStarted && hasBackgroundLeaseDeadline) reject()
      requireExactKeys(value, plus(
        COMMON_EVENT_KEYS,
        'requestType',
        'deadlineAtMs',
        ...(targetStarted ? ['foregroundDeadlineAtMs', 'hardSafetyDeadlineAtMs'] : []),
        ...(hasBackgroundLeaseDeadline ? ['backgroundLeaseDeadlineAtMs'] : []),
      ))
      if (!CONTROL_REQUEST_TYPES.has(value.requestType as never)) reject()
      const requestType = value.requestType as RuntimeCommandBrokerControlRequestType
      const deadlines = targetStarted
        ? validateStartedDeadlineFields(value, hasBackgroundLeaseDeadline, lifetime)
        : { deadlineAtMs: positiveInteger(value.deadlineAtMs) }
      validateControlAccepted(common, requestType)
      if (targetStarted) {
        validateBackgroundLeaseDeadlinePresence(common, hasBackgroundLeaseDeadline)
      }
      return { ...common, type: 'control_accepted', requestType, ...deadlines }
    }
    case 'protocol_error': {
      requireExactKeys(value, plus(COMMON_EVENT_KEYS, 'reasonCode'))
      validateLiveState(common)
      if (value.reasonCode !== 'runtime_command_broker_protocol_rejected') reject()
      return { ...common, type: 'protocol_error', reasonCode: value.reasonCode }
    }
    case 'terminal': {
      const hasSandboxEvidence = hasOwn(value, 'sandboxEvidence')
      const hasWindowsErrorCode = hasOwn(value, 'windowsErrorCode')
      const hasRunnerStage = hasOwn(value, 'runnerStage')
      const hasSetupIssueCodes = hasOwn(value, 'setupIssueCodes')
      requireExactKeys(value, terminalEventKeys(
        hasSandboxEvidence,
        hasWindowsErrorCode,
        hasRunnerStage,
        hasSetupIssueCodes,
      ))
      const terminal = normalizeTerminalFields(value)
      const sandboxEvidence = hasSandboxEvidence
        ? validateRuntimeCommandSandboxEvidence(value.sandboxEvidence)
        : undefined
      if (
        common.ownershipState !== 'settled'
        || common.state !== 'settled'
        || common.observation !== 'terminal_observed'
        || terminal.targetProcessSpawnState !== 'started'
        || terminal.finalStateKnown !== true
      ) reject()
      return {
        ...common,
        type: 'terminal',
        ownershipState: 'settled',
        state: 'settled',
        observation: 'terminal_observed',
        ...terminal,
        targetProcessSpawnState: 'started',
        finalStateKnown: true,
        ...(sandboxEvidence ? { sandboxEvidence } : {}),
      }
    }
    case 'unknown': {
      const hasSandboxEvidence = hasOwn(value, 'sandboxEvidence')
      const hasWindowsErrorCode = hasOwn(value, 'windowsErrorCode')
      const hasRunnerStage = hasOwn(value, 'runnerStage')
      const hasSetupIssueCodes = hasOwn(value, 'setupIssueCodes')
      requireExactKeys(value, terminalEventKeys(
        hasSandboxEvidence,
        hasWindowsErrorCode,
        hasRunnerStage,
        hasSetupIssueCodes,
      ))
      const terminal = normalizeTerminalFields(value)
      const sandboxEvidence = hasSandboxEvidence
        ? validateRuntimeCommandSandboxEvidence(value.sandboxEvidence)
        : undefined
      if (
        common.ownershipState !== 'unknown'
        || common.state !== 'unknown'
        || common.observation !== 'outcome_unknown'
        || terminal.targetProcessSpawnState !== 'unknown'
        || terminal.finalStateKnown !== false
      ) reject()
      return {
        ...common,
        type: 'unknown',
        ownershipState: 'unknown',
        state: 'unknown',
        observation: 'outcome_unknown',
        ...terminal,
        targetProcessSpawnState: 'unknown',
        finalStateKnown: false,
        ...(sandboxEvidence ? { sandboxEvidence } : {}),
      }
    }
  }
  return reject()
}

export function validateRuntimeCommandBrokerTerminalReceipt(
  value: unknown,
  leaseToken: string,
): RuntimeCommandBrokerTerminalPayload {
  try {
    if (!isRecord(value) || !hasExactKeys(value, new Set(['payload', 'hmacSha256']))) {
      throw new Error('invalid receipt envelope')
    }
    const tokenBytes = decodeLeaseToken(leaseToken)
    if (!isRecord(value.payload)) throw new Error('invalid terminal payload')
    const serializedPayload = value.payload
    const payload = validateTerminalPayload(serializedPayload, tokenBytes)
    if (typeof value.hmacSha256 !== 'string' || !SHA256.test(value.hmacSha256)) {
      throw new Error('invalid receipt hmac')
    }
    // Native signs its serde field order. Authenticate the exact decoded wire
    // object before returning the separately normalized payload.
    const expected = receiptHmac(serializedPayload, tokenBytes)
    if (!timingSafeEqual(Buffer.from(value.hmacSha256, 'hex'), Buffer.from(expected, 'hex'))) {
      throw new Error('receipt hmac mismatch')
    }
    return payload
  } catch {
    throw protocolError('runtime_command_broker_receipt_invalid')
  }
}

export namespace validateRuntimeCommandBrokerTerminalReceipt {
  export function create(
    value: RuntimeCommandBrokerTerminalPayload,
    leaseToken: string,
  ): RuntimeCommandBrokerTerminalReceipt {
    try {
      const tokenBytes = decodeLeaseToken(leaseToken)
      const payload = validateTerminalPayload(value, tokenBytes)
      return { payload, hmacSha256: receiptHmac(payload, tokenBytes) }
    } catch {
      throw protocolError('runtime_command_broker_receipt_invalid')
    }
  }
}

function normalizeEnvelopeCommon(value: Record<string, unknown>): RuntimeCommandBrokerEnvelopeCommon {
  const type = value.type as RuntimeCommandBrokerEnvelope['type']
  const executionId = validateSafeId(value.executionId, 'runtime-execution-')
  const commandId = validateSafeId(value.commandId, 'runtime-command-')
  if (typeof value.leaseTokenHash !== 'string' || !SHA256.test(value.leaseTokenHash)) reject()
  const controlVersion = positiveInteger(value.controlVersion)
  const brokerEventSequence = positiveInteger(value.brokerEventSequence)
  if (!OWNERSHIP_STATES.has(value.ownershipState as never)) reject()
  const ownershipState = value.ownershipState as RuntimeCommandBrokerOwnershipState
  if (value.state !== ownershipState) reject()
  if (!OBSERVATIONS.has(value.observation as never)) reject()
  const observation = value.observation as RuntimeCommandBrokerObservation
  const leaseEpoch = positiveInteger(value.leaseEpoch)
  return {
    type,
    schemaVersion: 1,
    executionId,
    commandId,
    leaseTokenHash: value.leaseTokenHash,
    controlVersion,
    brokerEventSequence,
    ownershipState,
    state: ownershipState,
    observation,
    leaseEpoch,
  }
}

function validateLiveState(
  value: RuntimeCommandBrokerEnvelopeCommon,
  targetProcessSpawnState?: RuntimeCommandBrokerTargetProcessSpawnState,
): void {
  if (value.ownershipState === 'settled' || value.ownershipState === 'unknown') reject()
  switch (value.observation) {
    case 'not_started':
      if (
        value.ownershipState !== 'foreground_owned'
        || value.controlVersion !== 1
        || (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'not_started')
      ) reject()
      return
    case 'target_spawn_observed':
      if (
        value.ownershipState !== 'foreground_owned'
        || value.controlVersion !== 2
        || (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'started')
      ) reject()
      return
    case 'handoff_pending':
      if (
        value.ownershipState !== 'foreground_owned'
        || value.controlVersion !== 3
        || (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'started')
      ) reject()
      return
    case 'handoff_committed':
      if (
        value.ownershipState !== 'background_owned'
        || value.controlVersion !== 4
        || (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'started')
      ) reject()
      return
    case 'lease_extended':
      if (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'started') reject()
      return
    case 'termination_requested':
      if (
        value.ownershipState !== 'termination_requested'
        || (targetProcessSpawnState !== undefined && targetProcessSpawnState !== 'started')
      ) reject()
      return
    case 'terminal_observed':
    case 'outcome_unknown':
      reject()
  }
}

function validateControlAccepted(
  common: RuntimeCommandBrokerEnvelopeCommon,
  requestType: RuntimeCommandBrokerControlRequestType,
): void {
  validateLiveState(common)
  switch (requestType) {
    case 'handoff_pending':
      if (
        common.ownershipState !== 'foreground_owned'
        || common.observation !== 'handoff_pending'
        || common.controlVersion !== 3
      ) reject()
      return
    case 'handoff_commit':
      if (
        common.ownershipState !== 'background_owned'
        || common.observation !== 'handoff_committed'
        || common.controlVersion !== 4
      ) reject()
      return
    case 'terminate':
      if (
        common.ownershipState !== 'termination_requested'
        || common.observation !== 'termination_requested'
      ) reject()
      return
    case 'extend_lease':
      if (common.observation !== 'lease_extended') reject()
      return
    case 'stdin':
    case 'close_stdin':
    case 'resize_terminal':
      if (common.ownershipState === 'termination_requested') reject()
  }
}

export function validateRuntimeCommandSandboxEvidence(
  value: unknown,
): RuntimeCommandSandboxEvidence {
  if (!isRecord(value) || typeof value.type !== 'string') reject()
  if (value.type === 'explicit_host_full_access') {
    const currentEvidence = value.schemaVersion === 2
    requireExactKeys(value, new Set([
      'type', 'schemaVersion', 'policySha256', 'filesystemEnforcement',
      'networkEnforcement', 'processTreeEnforcement', 'jobLimitFlags',
      'atomicJobMembershipReverified',
      ...(currentEvidence ? ['terminalSession'] : []),
    ]))
    const terminalSession = currentEvidence
      ? normalizeEvidenceTerminalSession(value.terminalSession)
      : undefined
    if (
      (value.schemaVersion !== 1 && value.schemaVersion !== 2)
      || !isPolicyBinding(value.policySha256)
      || value.filesystemEnforcement !== 'not_enforced'
      || value.networkEnforcement !== 'not_enforced'
      || value.processTreeEnforcement !== 'atomic_job_assignment'
      || value.jobLimitFlags !== 0x2000
      || value.atomicJobMembershipReverified !== true
    ) reject()
    const common = {
      type: 'explicit_host_full_access' as const,
      policySha256: value.policySha256,
      filesystemEnforcement: 'not_enforced' as const,
      networkEnforcement: 'not_enforced' as const,
      processTreeEnforcement: 'atomic_job_assignment' as const,
      jobLimitFlags: 0x2000 as const,
      atomicJobMembershipReverified: true as const,
    }
    return currentEvidence
      ? Object.freeze({ ...common, schemaVersion: 2 as const, terminalSession: terminalSession! })
      : Object.freeze({ ...common, schemaVersion: 1 as const })
  }
  if (value.type === 'codex_native_windows_unelevated') {
    const currentEvidence = value.schemaVersion === 3
    requireExactKeys(value, new Set([
      'type', 'schemaVersion', 'policySha256', 'networkAccess', 'filesystemEnforcement',
      'networkEnforcement', 'processTreeEnforcement', 'runtimeAclPolicyApplied',
      'nullDeviceAclApplied', 'targetProcessId', 'currentUserSid', 'restrictedTokenFlags',
      'restrictingSidsSha256', 'privateDesktopUsed', 'privateDesktopName', 'jobLimitFlags',
      'targetTokenReverified', 'atomicJobMembershipReverified', 'jobAllowsBreakaway',
      'environmentOfflineControlsApplied',
      ...(currentEvidence ? ['terminalSession'] : []),
    ]))
    const jobEvidence = normalizeRestrictedSandboxJobEvidence(value)
    const networkTuple = value.networkAccess === 'restricted'
      ? value.networkEnforcement === 'environment_offline_controls'
        && value.environmentOfflineControlsApplied === true
      : value.networkAccess === 'enabled'
        && value.networkEnforcement === 'enabled'
        && value.environmentOfflineControlsApplied === false
    if (
      !isPolicyBinding(value.policySha256)
      || !networkTuple
      || value.filesystemEnforcement !== 'capability_acl_and_write_restricted_token'
      || value.processTreeEnforcement !== 'atomic_job_assignment'
      || value.runtimeAclPolicyApplied !== true
      || typeof value.nullDeviceAclApplied !== 'boolean'
      || !Number.isSafeInteger(value.targetProcessId) || (value.targetProcessId as number) <= 0
      || typeof value.currentUserSid !== 'string'
      || !/^S-1-(?:\d+-){1,14}\d+$/.test(value.currentUserSid)
      || value.restrictedTokenFlags !== 0x0d
      || !isPolicyBinding(value.restrictingSidsSha256)
      || !isValidPrivateDesktopEvidence(value.privateDesktopUsed, value.privateDesktopName)
      || value.targetTokenReverified !== true
      || value.atomicJobMembershipReverified !== true
    ) reject()
    return Object.freeze({
      type: 'codex_native_windows_unelevated',
      ...jobEvidence,
      policySha256: value.policySha256,
      networkAccess: value.networkAccess as 'restricted' | 'enabled',
      filesystemEnforcement: 'capability_acl_and_write_restricted_token',
      networkEnforcement: value.networkEnforcement as 'environment_offline_controls' | 'enabled',
      processTreeEnforcement: 'atomic_job_assignment',
      runtimeAclPolicyApplied: true,
      nullDeviceAclApplied: value.nullDeviceAclApplied,
      targetProcessId: value.targetProcessId as number,
      currentUserSid: value.currentUserSid as string,
      restrictedTokenFlags: 0x0d,
      restrictingSidsSha256: value.restrictingSidsSha256 as string,
      privateDesktopUsed: value.privateDesktopUsed as boolean,
      privateDesktopName: value.privateDesktopName as string | null,
      targetTokenReverified: true,
      atomicJobMembershipReverified: true,
      environmentOfflineControlsApplied: value.environmentOfflineControlsApplied as boolean,
    })
  }
  const hasManagedNetworkProxy = Object.prototype.hasOwnProperty.call(
    value,
    'managedNetworkProxy',
  )
  const managedNetworkProxy = hasManagedNetworkProxy
    ? normalizeManagedNetworkProxyEvidence(value.managedNetworkProxy)
    : undefined
  const currentEvidence = value.schemaVersion === 3
  requireExactKeys(value, new Set([
    'type', 'schemaVersion', 'policySha256', 'networkAccess', 'filesystemEnforcement',
    'networkEnforcement', 'processTreeEnforcement', 'setupDeepReadinessVerified',
    'runtimeAclPolicyApplied', 'nullDeviceAclApplied', 'setupWasLaunched',
    'runnerProcessId', 'targetProcessId',
    'runnerAccountSid', 'restrictedTokenFlags', 'restrictingSidsSha256',
    'privateDesktopUsed', 'privateDesktopName', 'jobLimitFlags', 'pipeClientPidVerified',
    'targetTokenReverified', 'atomicJobMembershipReverified', 'jobAllowsBreakaway',
    ...(hasManagedNetworkProxy ? ['managedNetworkProxy'] : []),
    ...(currentEvidence ? ['terminalSession'] : []),
  ]))
  const jobEvidence = normalizeRestrictedSandboxJobEvidence(value)
  const networkTuple = managedNetworkProxy
    ? value.networkAccess === 'enabled'
      && value.networkEnforcement === 'managed_proxy_offline_account'
    : value.networkAccess === 'restricted'
      ? value.networkEnforcement === 'windows_firewall_offline_account'
      : value.networkAccess === 'enabled' && value.networkEnforcement === 'online_account'
  if (
    value.type !== 'codex_native_windows_elevated'
    || !isPolicyBinding(value.policySha256)
    || !networkTuple
    || value.filesystemEnforcement !== 'acl_and_write_restricted_token'
    || value.processTreeEnforcement !== 'atomic_job_assignment'
    || value.setupDeepReadinessVerified !== true
    || value.runtimeAclPolicyApplied !== true
    || typeof value.nullDeviceAclApplied !== 'boolean'
    || typeof value.setupWasLaunched !== 'boolean'
    || !Number.isSafeInteger(value.runnerProcessId) || (value.runnerProcessId as number) <= 0
    || !Number.isSafeInteger(value.targetProcessId) || (value.targetProcessId as number) <= 0
    || typeof value.runnerAccountSid !== 'string'
    || !/^S-1-(?:\d+-){1,14}\d+$/.test(value.runnerAccountSid)
    || value.restrictedTokenFlags !== 0x0d
    || !isPolicyBinding(value.restrictingSidsSha256)
    || !isValidPrivateDesktopEvidence(value.privateDesktopUsed, value.privateDesktopName)
    || value.pipeClientPidVerified !== true
    || value.targetTokenReverified !== true
    || value.atomicJobMembershipReverified !== true
  ) reject()
  return Object.freeze({
    type: 'codex_native_windows_elevated',
    ...jobEvidence,
    policySha256: value.policySha256,
    networkAccess: value.networkAccess as 'restricted' | 'enabled',
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: value.networkEnforcement as
      | 'windows_firewall_offline_account'
      | 'online_account'
      | 'managed_proxy_offline_account',
    processTreeEnforcement: 'atomic_job_assignment',
    setupDeepReadinessVerified: true,
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: value.nullDeviceAclApplied,
    setupWasLaunched: value.setupWasLaunched as boolean,
    runnerProcessId: value.runnerProcessId as number,
    targetProcessId: value.targetProcessId as number,
    runnerAccountSid: value.runnerAccountSid as string,
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: value.restrictingSidsSha256 as string,
    privateDesktopUsed: value.privateDesktopUsed as boolean,
    privateDesktopName: value.privateDesktopName as string | null,
    pipeClientPidVerified: true,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    ...(managedNetworkProxy ? { managedNetworkProxy } : {}),
  })
}

function normalizeManagedNetworkProxyEvidence(
  value: unknown,
): Readonly<RuntimeCommandManagedNetworkProxyEvidence> {
  if (!isRecord(value)) reject()
  requireExactKeys(value, new Set([
    'proxyPorts', 'restrictingSidSha256', 'allowLocalBinding', 'configSha256',
    'restrictingSidInToken',
  ]))
  if (!Array.isArray(value.proxyPorts)
    || value.proxyPorts.length < 1
    || value.proxyPorts.length > 2
    || Object.keys(value.proxyPorts).length !== value.proxyPorts.length
    || value.proxyPorts.some((port) => (
      !Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65_535
    ))
    || !isPolicyBinding(value.restrictingSidSha256)
    || typeof value.allowLocalBinding !== 'boolean'
    || !isPolicyBinding(value.configSha256)
    || value.restrictingSidInToken !== true
  ) reject()
  const proxyPorts = value.proxyPorts as number[]
  if (new Set(proxyPorts).size !== proxyPorts.length
    || proxyPorts.some((port, index) => index > 0 && port <= proxyPorts[index - 1]!)) reject()
  return Object.freeze({
    proxyPorts: Object.freeze([...proxyPorts]),
    restrictingSidSha256: value.restrictingSidSha256 as `sha256:${string}`,
    allowLocalBinding: value.allowLocalBinding,
    configSha256: value.configSha256 as `sha256:${string}`,
    restrictingSidInToken: true,
  })
}

function normalizeRestrictedSandboxJobEvidence(
  value: Readonly<Record<string, unknown>>,
): RuntimeCommandRestrictedSandboxJobEvidence {
  if (
    value.schemaVersion === 1
    && value.jobLimitFlags === 0x2000
    && value.jobAllowsBreakaway === false
  ) {
    return Object.freeze({
      schemaVersion: 1,
      jobLimitFlags: 0x2000,
      jobAllowsBreakaway: false,
    })
  }
  if (
    value.schemaVersion === 2
    && value.jobLimitFlags === 0x2800
    && value.jobAllowsBreakaway === true
  ) {
    return Object.freeze({
      schemaVersion: 2,
      jobLimitFlags: 0x2800,
      jobAllowsBreakaway: true,
    })
  }
  if (
    value.schemaVersion === 3
    && value.jobLimitFlags === 0x2800
    && value.jobAllowsBreakaway === true
  ) {
    return Object.freeze({
      schemaVersion: 3,
      jobLimitFlags: 0x2800,
      jobAllowsBreakaway: true,
      terminalSession: normalizeEvidenceTerminalSession(value.terminalSession),
    })
  }
  reject()
}

export function runtimeCommandSandboxEvidenceTerminalSession(
  evidence: Readonly<RuntimeCommandSandboxEvidence>,
): RuntimeCommandTerminalSession | undefined {
  return 'terminalSession' in evidence ? evidence.terminalSession : undefined
}

function normalizeEvidenceTerminalSession(value: unknown): RuntimeCommandTerminalSession {
  try {
    return normalizeRuntimeCommandTerminalSession(value)
  } catch {
    reject()
  }
}

function validateStartedDeadlineFields(
  value: Record<string, unknown>,
  hasBackgroundLeaseDeadline: boolean,
  lifetime?: 'host_owned',
): Readonly<{
  deadlineAtMs: number
  foregroundDeadlineAtMs: number
  hardSafetyDeadlineAtMs: number
  backgroundLeaseDeadlineAtMs?: number
}> {
  if (lifetime === 'host_owned') {
    if (hasBackgroundLeaseDeadline || value.deadlineAtMs !== 0 || value.foregroundDeadlineAtMs !== 0 || value.hardSafetyDeadlineAtMs !== 0) reject()
    return { deadlineAtMs: 0, foregroundDeadlineAtMs: 0, hardSafetyDeadlineAtMs: 0 }
  }
  const deadlineAtMs = positiveInteger(value.deadlineAtMs)
  const foregroundDeadlineAtMs = positiveInteger(value.foregroundDeadlineAtMs)
  const hardSafetyDeadlineAtMs = positiveInteger(value.hardSafetyDeadlineAtMs)
  const backgroundLeaseDeadlineAtMs = hasBackgroundLeaseDeadline
    ? positiveInteger(value.backgroundLeaseDeadlineAtMs)
    : undefined
  const expectedEffectiveDeadline = backgroundLeaseDeadlineAtMs === undefined
    ? hardSafetyDeadlineAtMs
    : Math.min(hardSafetyDeadlineAtMs, backgroundLeaseDeadlineAtMs)
  if (deadlineAtMs !== expectedEffectiveDeadline) reject()
  return {
    deadlineAtMs,
    foregroundDeadlineAtMs,
    hardSafetyDeadlineAtMs,
    ...(backgroundLeaseDeadlineAtMs === undefined ? {} : { backgroundLeaseDeadlineAtMs }),
  }
}

function validateBackgroundLeaseDeadlinePresence(
  common: RuntimeCommandBrokerEnvelopeCommon,
  present: boolean,
): void {
  if (common.ownershipState === 'background_owned' ? !present : (
    common.ownershipState === 'foreground_owned' && present
  )) reject()
}

function isValidPrivateDesktopEvidence(used: unknown, name: unknown): boolean {
  return used === true
    ? typeof name === 'string' && /^HBSSandboxDesktop-[a-f0-9]{32}$/.test(name)
    : used === false && name === null
}

function isPolicyBinding(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
}

function normalizeTerminalFields(value: Record<string, unknown>): RuntimeCommandBrokerTerminalFields {
  const targetProcessSpawnState = validateTargetSpawnState(value.targetProcessSpawnState)
  if (typeof value.finalStateKnown !== 'boolean') reject()
  const reasonCode = validateReason(value.reasonCode)
  const hasWindowsErrorCode = hasOwn(value, 'windowsErrorCode')
  const hasRunnerStage = hasOwn(value, 'runnerStage')
  const hasSetupIssueCodes = hasOwn(value, 'setupIssueCodes')
  const windowsErrorCode = hasWindowsErrorCode
    ? validateWindowsErrorCode(value.windowsErrorCode)
    : undefined
  const runnerStage = hasRunnerStage ? validateRunnerFailureStage(value.runnerStage) : undefined
  const setupIssueCodes = hasSetupIssueCodes
    ? validateSetupIssueCodes(value.setupIssueCodes)
    : undefined
  if (
    (hasWindowsErrorCode || hasRunnerStage || hasSetupIssueCodes)
    && (
      targetProcessSpawnState !== 'not_started'
      || (
        hasRunnerStage
          ? !isRunnerDiagnosticReason(reasonCode) || hasSetupIssueCodes
          : !reasonCode.startsWith('runtime_sandbox_')
      )
    )
  ) reject()
  const exitCode = validateExitCode(value.exitCode)
  const signal = validateSignal(value.signal)
  const outputBytes = nonnegativeInteger(value.outputBytes)
  if (typeof value.outputTruncated !== 'boolean') reject()
  const observedAtMs = positiveInteger(value.observedAtMs)
  return {
    targetProcessSpawnState,
    finalStateKnown: value.finalStateKnown,
    reasonCode,
    ...(windowsErrorCode !== undefined ? { windowsErrorCode } : {}),
    ...(runnerStage !== undefined ? { runnerStage } : {}),
    ...(setupIssueCodes !== undefined ? { setupIssueCodes } : {}),
    exitCode,
    signal,
    outputBytes,
    outputTruncated: value.outputTruncated,
    observedAtMs,
  }
}

function validateTerminalPayload(value: unknown, tokenBytes: Buffer): RuntimeCommandBrokerTerminalPayload {
  if (!isRecord(value)) throw new Error('invalid terminal payload')
  const hasSandboxEvidence = hasOwn(value, 'sandboxEvidence')
  const hasWindowsErrorCode = hasOwn(value, 'windowsErrorCode')
  const hasRunnerStage = hasOwn(value, 'runnerStage')
  const hasSetupIssueCodes = hasOwn(value, 'setupIssueCodes')
  const allowed = new Set([
    'schemaVersion', 'executionId', 'commandId', 'leaseTokenHash', 'controlVersion',
    'brokerEventSequence', 'leaseEpoch', 'ownershipState', 'observation',
    'targetProcessSpawnState', 'finalStateKnown', 'reasonCode', 'exitCode', 'signal',
    'outputBytes', 'outputTruncated', 'observedAtMs',
    ...(hasWindowsErrorCode ? ['windowsErrorCode'] : []),
    ...(hasRunnerStage ? ['runnerStage'] : []),
    ...(hasSetupIssueCodes ? ['setupIssueCodes'] : []),
    ...(hasSandboxEvidence ? ['sandboxEvidence'] : []),
  ])
  if (!hasExactKeys(value, allowed) || value.schemaVersion !== 1) throw new Error('invalid terminal payload')
  const executionId = validateSafeId(value.executionId, 'runtime-execution-')
  const commandId = validateSafeId(value.commandId, 'runtime-command-')
  const expectedLeaseTokenHash = createHash('sha256').update(tokenBytes).digest('hex')
  if (value.leaseTokenHash !== expectedLeaseTokenHash) throw new Error('lease token hash mismatch')
  const controlVersion = positiveInteger(value.controlVersion)
  const brokerEventSequence = positiveInteger(value.brokerEventSequence)
  const leaseEpoch = positiveInteger(value.leaseEpoch)
  const terminal = normalizeTerminalFields(value)
  const sandboxEvidence = hasSandboxEvidence
    ? validateRuntimeCommandSandboxEvidence(value.sandboxEvidence)
    : undefined
  const known = terminal.finalStateKnown === true
    && value.ownershipState === 'settled'
    && value.observation === 'terminal_observed'
  const unknown = terminal.finalStateKnown === false
    && value.ownershipState === 'unknown'
    && value.observation === 'outcome_unknown'
  if (!known && !unknown) throw new Error('terminal state mismatch')
  if (
    (known && terminal.targetProcessSpawnState === 'unknown')
    || (unknown && terminal.targetProcessSpawnState !== 'unknown')
    || (terminal.targetProcessSpawnState === 'not_started'
      && (terminal.exitCode !== null || terminal.signal !== null))
    || (unknown && (terminal.exitCode !== null || terminal.signal !== null))
  ) throw new Error('terminal target process state mismatch')
  if (known && terminal.targetProcessSpawnState === 'not_started' && controlVersion !== 2) {
    throw new Error('not-started terminal control version mismatch')
  }
  const common = {
    schemaVersion: 1 as const,
    executionId,
    commandId,
    leaseTokenHash: expectedLeaseTokenHash,
    controlVersion,
    brokerEventSequence,
    leaseEpoch,
  }
  if (known) {
    return {
      ...common,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      ...terminal,
      finalStateKnown: true,
      ...(sandboxEvidence ? { sandboxEvidence } : {}),
    }
  }
  return {
    ...common,
    ownershipState: 'unknown',
    observation: 'outcome_unknown',
    ...terminal,
    finalStateKnown: false,
    ...(sandboxEvidence ? { sandboxEvidence } : {}),
  }
}

function receiptHmac(
  payload: RuntimeCommandBrokerTerminalPayload | Record<string, unknown>,
  tokenBytes: Buffer,
): string {
  return createHmac('sha256', tokenBytes).update(JSON.stringify(payload)).digest('hex')
}

function validateLeaseToken(value: unknown): string {
  return decodeLeaseToken(value).toString('base64')
}

function decodeLeaseToken(value: unknown): Buffer {
  if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) reject()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== value) reject()
  return bytes
}

function validateSafeId(value: unknown, prefix: 'runtime-execution-' | 'runtime-command-'): string {
  if (
    typeof value !== 'string'
    || value.length <= prefix.length
    || value.length > 128
    || !value.startsWith(prefix)
    || !/^[A-Za-z0-9._:-]+$/.test(value.slice(prefix.length))
  ) reject()
  return value
}

function validateTargetSpawnState(value: unknown): RuntimeCommandBrokerTargetProcessSpawnState {
  if (!TARGET_SPAWN_STATES.has(value as never)) reject()
  return value as RuntimeCommandBrokerTargetProcessSpawnState
}

function validateOutputChunk(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || !CANONICAL_BASE64.test(value)) reject()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length === 0 || bytes.length > 64 * 1024 || bytes.toString('base64') !== value) reject()
  return value
}

function validateReason(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_REASON.test(value)) reject()
  return value
}

function validateSignal(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !SAFE_SIGNAL.test(value)) reject()
  return value
}

function validateExitCode(value: unknown): number | null {
  if (value === null) return null
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xffff_ffff) reject()
  return value as number
}

function validateWindowsErrorCode(value: unknown): number {
  if (
    !Number.isSafeInteger(value)
    || (value as number) <= 0
    || (value as number) > 0xffff_ffff
  ) reject()
  return value as number
}

function validateRunnerFailureStage(value: unknown): RuntimeCommandRunnerFailureStage {
  if (!RUNNER_FAILURE_STAGES.has(value as RuntimeCommandRunnerFailureStage)) reject()
  return value as RuntimeCommandRunnerFailureStage
}

function isRunnerDiagnosticReason(value: string): boolean {
  return value.startsWith('runtime_sandbox_')
    || value.startsWith('runtime_command_conpty_')
    || value.startsWith('hbs_command_')
}

function validateSetupIssueCodes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) reject()
  const codes = value.map((code) => {
    if (!isWindowsCommandSandboxSetupDiagnosticCode(code)) reject()
    return code
  })
  if (new Set(codes).size !== codes.length) reject()
  return codes
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) reject()
  return value as number
}

function nonnegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) reject()
  return value as number
}

function positiveBound(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 16 * 1024 * 1024) {
    throw protocolError('runtime_command_broker_protocol_rejected')
  }
  return value
}

function terminalEventKeys(
  hasSandboxEvidence = false,
  hasWindowsErrorCode = false,
  hasRunnerStage = false,
  hasSetupIssueCodes = false,
): Set<string> {
  return plus(
    COMMON_EVENT_KEYS,
    'targetProcessSpawnState', 'finalStateKnown', 'reasonCode', 'exitCode', 'signal',
    'outputBytes', 'outputTruncated', 'observedAtMs',
    ...(hasWindowsErrorCode ? ['windowsErrorCode'] : []),
    ...(hasRunnerStage ? ['runnerStage'] : []),
    ...(hasSetupIssueCodes ? ['setupIssueCodes'] : []),
    ...(hasSandboxEvidence ? ['sandboxEvidence'] : []),
  )
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function plus(base: ReadonlySet<string>, ...values: string[]): Set<string> {
  return new Set([...base, ...values])
}

function requireExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  if (!hasExactKeys(value, allowed)) reject()
}

function hasExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  const keys = Object.keys(value)
  return keys.length === allowed.size && keys.every((key) => allowed.has(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function reject(): never {
  throw protocolError('runtime_command_broker_protocol_rejected')
}

function protocolError(code: RuntimeCommandBrokerProtocolErrorCode): RuntimeCommandBrokerProtocolError {
  return new RuntimeCommandBrokerProtocolError(code)
}

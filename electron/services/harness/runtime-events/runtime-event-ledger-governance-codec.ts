// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import type Database from 'better-sqlite3'
import { getDb, getMessages, type DbMessage } from '../../persistence/database/app-database'
import type { RuntimeEventCarrierMessage } from '@shared/runtime/runtimeEventCarrier'
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraft,
  type RuntimeEventRef,
} from '@shared/runtime/runtimeEventEnvelope'
import {
  RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
  type RuntimeEventLedgerAppendResult,
  type RuntimeEventLedgerDenial,
  type RuntimeEventLedgerDenialListInput,
  type RuntimeEventLedgerDenialListResult,
  type RuntimeEventLedgerGetEventInput,
  type RuntimeEventLedgerGetEventResult,
  type RuntimeEventLedgerListInput,
  type RuntimeEventLedgerListResult,
  type RuntimeEventLedgerSkippedReason,
  type RuntimeEventLedgerSkippedRow,
  type RuntimeEventLedgerSyncInput,
  type RuntimeEventLedgerSyncResult,
  type RuntimeStorageLineageListInput,
  type RuntimeStorageLineageListResult,
} from '@shared/runtime/runtimeEventLedger'
import {
  RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_ACTION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_DECISION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_ACTION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_DECISION_SCHEMA_VERSION,
  RUNTIME_RECOVERY_CARD_ACTION_SCHEMA_VERSION,
  RUNTIME_RECOVERY_CARD_EXECUTION_DECISION_SCHEMA_VERSION,
  type RuntimePublicNpmjsReleaseGovernanceActionInput,
  type RuntimePublicNpmjsReleaseGovernanceActionReasonCode,
  type RuntimePublicNpmjsReleaseGovernanceActionResult,
  type RuntimePublicNpmjsReleaseGovernanceActionStatus,
  type RuntimePublicNpmjsReleaseGovernanceDecisionBehavior,
  type RuntimePublicNpmjsReleaseGovernanceDecisionInput,
  type RuntimePublicNpmjsReleaseGovernanceDecisionReasonCode,
  type RuntimePublicNpmjsReleaseGovernanceDecisionResult,
  type RuntimePublicNpmjsReleaseGovernanceDecisionStatus,
  type RuntimePublicNpmjsRevocationOperation,
  type RuntimePublicNpmjsRevocationOperationActionInput,
  type RuntimePublicNpmjsRevocationOperationActionReasonCode,
  type RuntimePublicNpmjsRevocationOperationActionResult,
  type RuntimePublicNpmjsRevocationOperationActionStatus,
  type RuntimePublicNpmjsRevocationOperationDecisionBehavior,
  type RuntimePublicNpmjsRevocationOperationDecisionInput,
  type RuntimePublicNpmjsRevocationOperationDecisionReasonCode,
  type RuntimePublicNpmjsRevocationOperationDecisionResult,
  type RuntimePublicNpmjsRevocationOperationDecisionStatus,
  type RuntimeRecoveryCardActionInput,
  type RuntimeRecoveryCardActionReasonCode,
  type RuntimeRecoveryCardActionResult,
  type RuntimeRecoveryCardActionStatus,
  type RuntimeRecoveryCardExecutionDecisionBehavior,
  type RuntimeRecoveryCardExecutionDecisionInput,
  type RuntimeRecoveryCardExecutionDecisionReasonCode,
  type RuntimeRecoveryCardExecutionDecisionResult,
  type RuntimeRecoveryCardExecutionDecisionStatus,
} from '@shared/runtime/runtimeGovernanceActions'
import {
  extractRuntimeEventDraftRecords,
  inspectRuntimeEventDraftCarrierParity,
  readRuntimeCapabilityExecutionDraftRecordFromMessage,
  readRuntimeEventDraftRecordsFromMessage,
  type RuntimeEventDraftIngestionSource,
  type RuntimeEventDraftRecord,
} from '@shared/runtime/events/runtimeEventDraftIngestion'
import type { RuntimeCapabilityExecutionBridgePayload } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import type { RuntimeCapabilityExecutionEventAppendSourceId } from './runtime-capability-execution-event-append-inventory'
import {
  prepareRuntimeEventWrite,
  sortRuntimeEvents,
  type RuntimeEvent,
  type RuntimeEventAppendResult,
  type RuntimeEventWriteDenyReason,
  type RuntimeEventWriteDenied,
} from '@shared/runtime/events/runtimeEventLedger'
import {
  getRuntimeRecoveryCardRequestActionsForEvent,
  isRuntimeRecoveryCardRequestAction,
  type RuntimeRecoveryCardRequestAction,
} from '@shared/runtime/recovery/runtimeRecoveryReadback'
import {
  buildStorageLineageFromRuntimeEvents,
  STORAGE_LINEAGE_SCHEMA_VERSION,
  type StorageLineageRecord,
  type StorageLineageSkippedRecord,
} from '@shared/runtime/governance/storageLineage'

type RuntimeEventLedgerRow = {
  id: string
  schema_version: string
  draft_id: string
  dedupe_key: string
  type: RuntimeEvent['type']
  timestamp: string
  ingested_at: string
  actor_ref: string
  session_id?: string | null
  turn_id?: string | null
  scope_id?: string | null
  action_intent_ref?: string | null
  host_tool_intent_ref?: string | null
  policy_decision_ref?: string | null
  tool_result_ref?: string | null
  recovery_policy_ref?: string | null
  source: RuntimeEvent['attribution']['source']
  status?: string | null
  executed: number
  user_action_required: number
  message_timestamp: number
  attribution_json: string
  facts_json: string
  lineage_json: string
}

type RuntimeEventDenialRow = {
  id: string
  draft_id?: string | null
  session_id?: string | null
  reason: RuntimeEventWriteDenyReason
  ingestion_source?: RuntimeEventDraftIngestionSource | null
  message_id?: string | null
  trace_id?: string | null
  trace_event_id?: string | null
  created_at: string
}

type RuntimeEventRefList = 'object' | 'evidence' | 'artifact' | 'storage'

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeTimestamp(value: Date | number | string | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

function parseJsonObject(
  value: string | null | undefined,
  reason: RuntimeEventLedgerSkippedReason,
): { value: Record<string, unknown> } | { skippedReason: RuntimeEventLedgerSkippedReason } {
  if (!value) return { value: {} }
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { value: parsed as Record<string, unknown> }
      : { skippedReason: reason }
  } catch {
    return { skippedReason: reason }
  }
}

export function createRuntimeRecoveryCardActionEventDraft(
  sourceEvent: RuntimeEvent,
  action: RuntimeRecoveryCardRequestAction,
): RuntimeEventDraft {
  const sessionId = optionalString(sourceEvent.sessionId) ?? 'runtime-session:unknown'
  const actionReason = action === 'request_main_recovery'
    ? 'main_recovery_executor_evidence_required'
    : 'post_recovery_readback_requested'
  const actionStatus = action === 'request_main_recovery'
    ? 'needs_user'
    : 'needs_observation'
  const actionHostToolIntentRef = action === 'request_main_recovery'
    ? 'runtime-capability:source.patch_pack.main_tree_rollback_recovery'
    : 'runtime-capability:source.patch_pack.post_recovery_readback'
  const safeObjectRefs = sourceEvent.objectRefs.filter((ref) => isSafeSourcePatchRefId(ref.id))
  const safeEvidenceRefs = sourceEvent.evidenceRefs.filter((ref) => isSafeSourcePatchRefId(ref.id))
  const identity = [
    'recovery-card-action-v0',
    sessionId,
    sourceEvent.id,
    sourceEvent.toolResultRef ?? 'tool:none',
    sourceEvent.recoveryPolicyRef ?? 'policy:none',
    action,
    safeObjectRefs.map((ref) => ref.id).join('|'),
    safeEvidenceRefs.map((ref) => ref.id).join('|'),
  ].join(':')
  const actionRequestRef = toRuntimeLedgerHashRef('runtime-recovery-card-action-request', identity)
  const actionEvidenceRef = toRuntimeLedgerHashRef('runtime-recovery-card-action-evidence', `${identity}:evidence`)
  const toolResultRef = `runtime-tool-result:runtime-recovery-card-action:${actionEvidenceRef}`
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(actionEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: new Date().toISOString(),
    actorRef: 'runtime-actor:main-recovery-card',
    sessionId,
    actionIntentRef: `runtime-recovery-card-action:${action}`,
    hostToolIntentRef: actionHostToolIntentRef,
    toolResultRef,
    recoveryPolicyRef: sourceEvent.recoveryPolicyRef,
    objectRefs: [
      {
        kind: 'object',
        id: sourceEvent.id,
        label: 'source-runtime-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeObjectRefs,
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: actionRequestRef,
        label: 'recovery-card-action-request',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: actionEvidenceRef,
        label: 'recovery-card-action-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeEvidenceRefs,
    ],
    artifactRefs: [],
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: actionHostToolIntentRef,
      capabilityName: actionHostToolIntentRef.replace(/^runtime-capability:/, ''),
      capabilityKind: 'runtime.recovery_card_action',
    },
    facts: {
      status: actionStatus,
      sourceStatus: 'recovery_card_action_requested',
      executed: false,
      retryable: false,
      userActionRequired: true,
      reasonCode: actionReason,
      risk: 'critical',
    },
  }
}

export function createRuntimeRecoveryCardActionDraftRecord(draft: RuntimeEventDraft): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-action-request')?.id ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export function createRuntimePublicNpmjsReleaseGovernanceActionEventDraft(sourceEvent: RuntimeEvent): RuntimeEventDraft {
  const sessionId = optionalString(sourceEvent.sessionId) ?? 'runtime-session:unknown'
  const safeObjectRefs = sourceEvent.objectRefs.filter((ref) => isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id))
  const safeEvidenceRefs = sourceEvent.evidenceRefs.filter((ref) => isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id))
  const safeArtifactRefs = sourceEvent.artifactRefs.filter((ref) => isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id))
  const identity = [
    'public-npmjs-release-governance-action-v0',
    sessionId,
    sourceEvent.id,
    sourceEvent.toolResultRef ?? 'tool:none',
    sourceEvent.policyDecisionRef ?? 'policy:none',
    safeObjectRefs.map((ref) => ref.id).join('|'),
    safeEvidenceRefs.map((ref) => ref.id).join('|'),
    safeArtifactRefs.map((ref) => ref.id).join('|'),
  ].join(':')
  const actionRequestRef = toRuntimeLedgerHashRef('runtime-public-npmjs-release-governance-action-request', identity)
  const actionEvidenceRef = toRuntimeLedgerHashRef(
    'runtime-public-npmjs-release-governance-action-evidence',
    `${identity}:evidence`,
  )
  const toolResultRef = `runtime-tool-result:runtime-public-npmjs-release-governance-action:${actionEvidenceRef}`
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(actionEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: new Date().toISOString(),
    actorRef: 'runtime-actor:main-public-npmjs-release-governance',
    sessionId,
    actionIntentRef: 'runtime-public-npmjs-release-governance-action:request_release_governance',
    hostToolIntentRef: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record',
    toolResultRef,
    objectRefs: [
      {
        kind: 'object',
        id: sourceEvent.id,
        label: 'source-public-npmjs-publication-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeObjectRefs,
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: actionRequestRef,
        label: 'public-npmjs-release-governance-action-request',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: actionEvidenceRef,
        label: 'public-npmjs-release-governance-action-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeEvidenceRefs,
    ],
    artifactRefs: safeArtifactRefs,
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record',
      capabilityName: 'source.patch_pack.npm_family.public_npmjs.release_governance.record',
      capabilityKind: 'runtime.public_npmjs_release_governance_action',
    },
    facts: {
      status: 'needs_user',
      sourceStatus: 'public_npmjs_release_governance_action_requested',
      executed: false,
      retryable: false,
      userActionRequired: true,
      reasonCode: 'public_npmjs_release_governance_evidence_required',
      risk: 'critical',
    },
  }
}

export function createRuntimePublicNpmjsReleaseGovernanceActionDraftRecord(draft: RuntimeEventDraft): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'public-npmjs-release-governance-action-request')?.id
      ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export function createRuntimePublicNpmjsRevocationOperationActionEventDraft(
  sourceEvent: RuntimeEvent,
  operation: RuntimePublicNpmjsRevocationOperation,
): RuntimeEventDraft {
  const sessionId = optionalString(sourceEvent.sessionId) ?? 'runtime-session:unknown'
  const safeObjectRefs = sourceEvent.objectRefs.filter((ref) => isSafePublicNpmjsRevocationOperationRefId(ref.id))
  const safeEvidenceRefs = sourceEvent.evidenceRefs.filter((ref) => isSafePublicNpmjsRevocationOperationRefId(ref.id))
  const safeArtifactRefs = sourceEvent.artifactRefs.filter((ref) => isSafePublicNpmjsRevocationOperationRefId(ref.id))
  const identity = [
    'public-npmjs-revocation-operation-action-v0',
    sessionId,
    sourceEvent.id,
    operation,
    sourceEvent.toolResultRef ?? 'tool:none',
    sourceEvent.policyDecisionRef ?? 'policy:none',
    safeObjectRefs.map((ref) => ref.id).join('|'),
    safeEvidenceRefs.map((ref) => ref.id).join('|'),
    safeArtifactRefs.map((ref) => ref.id).join('|'),
  ].join(':')
  const actionRequestRef = toRuntimeLedgerHashRef('runtime-public-npmjs-revocation-operation-action-request', identity)
  const actionEvidenceRef = toRuntimeLedgerHashRef(
    'runtime-public-npmjs-revocation-operation-action-evidence',
    `${identity}:evidence`,
  )
  const toolResultRef = `runtime-tool-result:runtime-public-npmjs-revocation-operation-action:${actionEvidenceRef}`
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(actionEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: new Date().toISOString(),
    actorRef: 'runtime-actor:main-public-npmjs-revocation-operation',
    sessionId,
    actionIntentRef: `runtime-public-npmjs-revocation-operation-action:request_${operation}`,
    hostToolIntentRef: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
    toolResultRef,
    objectRefs: [
      {
        kind: 'object',
        id: sourceEvent.id,
        label: 'source-public-npmjs-release-governance-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeObjectRefs,
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: actionRequestRef,
        label: 'public-npmjs-revocation-operation-action-request',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: actionEvidenceRef,
        label: 'public-npmjs-revocation-operation-action-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeEvidenceRefs,
    ],
    artifactRefs: safeArtifactRefs,
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
      capabilityName: 'source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
      capabilityKind: 'runtime.public_npmjs_revocation_operation_action',
    },
    facts: {
      status: 'needs_user',
      sourceStatus: 'public_npmjs_revocation_operation_action_requested',
      executed: false,
      retryable: false,
      userActionRequired: true,
      reasonCode: 'public_npmjs_revocation_operation_evidence_required',
      risk: 'critical',
    },
  }
}

export function createRuntimePublicNpmjsRevocationOperationActionDraftRecord(
  draft: RuntimeEventDraft,
): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'public-npmjs-revocation-operation-action-request')?.id
      ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export interface NormalizedRuntimeRecoveryCardExecutionDecision {
  source: 'main-authored'
  behavior: RuntimeRecoveryCardExecutionDecisionBehavior
  policySourceRef: string
  createdAt: string
  expiresAt: string
}

export function createRuntimeRecoveryCardExecutionDecisionEventDraft(input: {
  sourceActionEvent: RuntimeEvent
  action: RuntimeRecoveryCardRequestAction
  decision: NormalizedRuntimeRecoveryCardExecutionDecision
}): RuntimeEventDraft {
  const sessionId = optionalString(input.sourceActionEvent.sessionId) ?? 'runtime-session:unknown'
  const sourceActionRequestRef = findRuntimeRecoveryCardActionRef(input.sourceActionEvent, 'recovery-card-action-request')
  const sourceActionEvidenceRef = findRuntimeRecoveryCardActionRef(input.sourceActionEvent, 'recovery-card-action-evidence')
  const safeActionObjectRefs = input.sourceActionEvent.objectRefs.filter((ref) => isSafeRecoveryExecutionDecisionRefId(ref.id))
  const safeActionEvidenceRefs = input.sourceActionEvent.evidenceRefs.filter((ref) => isSafeRecoveryExecutionDecisionRefId(ref.id))
  const executionStatus = input.decision.behavior === 'deny'
    ? 'denied'
    : input.action === 'request_main_recovery'
      ? 'needs_user'
      : 'needs_observation'
  const executionReason = input.decision.behavior === 'deny'
    ? 'recovery_card_execution_denied'
    : input.action === 'request_main_recovery'
      ? 'main_recovery_executor_evidence_required'
      : 'post_recovery_readback_evidence_required'
  const actionHostToolIntentRef = input.action === 'request_main_recovery'
    ? 'runtime-capability:source.patch_pack.main_tree_rollback_recovery'
    : 'runtime-capability:source.patch_pack.post_recovery_readback'
  const identity = [
    'recovery-card-execution-decision-v0',
    sessionId,
    input.sourceActionEvent.id,
    input.sourceActionEvent.toolResultRef ?? 'tool:none',
    input.sourceActionEvent.recoveryPolicyRef ?? 'policy:none',
    input.action,
    input.decision.behavior,
    input.decision.policySourceRef,
    input.decision.createdAt,
    input.decision.expiresAt,
    sourceActionRequestRef ?? 'action-request:none',
    sourceActionEvidenceRef ?? 'action-evidence:none',
  ].join(':')
  const executionDecisionRef = toRuntimeLedgerHashRef('runtime-recovery-card-execution-decision', identity)
  const executionEvidenceRef = toRuntimeLedgerHashRef('runtime-recovery-card-execution-evidence', `${identity}:evidence`)
  const toolResultRef = `runtime-tool-result:runtime-recovery-card-execution-decision:${executionEvidenceRef}`
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(executionEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: input.decision.createdAt,
    actorRef: 'runtime-actor:main-recovery-card-execution',
    sessionId,
    actionIntentRef: `runtime-recovery-card-execution-decision:${input.action}`,
    hostToolIntentRef: actionHostToolIntentRef,
    policyDecisionRef: executionDecisionRef,
    toolResultRef,
    recoveryPolicyRef: input.sourceActionEvent.recoveryPolicyRef,
    objectRefs: [
      {
        kind: 'object',
        id: input.sourceActionEvent.id,
        label: 'source-recovery-card-action-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionObjectRefs,
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: executionDecisionRef,
        label: 'recovery-card-execution-decision',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: executionEvidenceRef,
        label: 'recovery-card-execution-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: input.decision.policySourceRef,
        label: 'main-policy-source',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionEvidenceRefs,
    ],
    artifactRefs: [],
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: actionHostToolIntentRef,
      capabilityName: actionHostToolIntentRef.replace(/^runtime-capability:/, ''),
      capabilityKind: 'runtime.recovery_card_execution_decision',
    },
    facts: {
      status: executionStatus,
      sourceStatus: 'recovery_card_execution_decision_recorded',
      executed: false,
      retryable: false,
      userActionRequired: input.decision.behavior === 'approve',
      reasonCode: executionReason,
      risk: 'critical',
    },
  }
}

export function createRuntimeRecoveryCardExecutionDecisionDraftRecord(draft: RuntimeEventDraft): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-execution-decision')?.id ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export type PublicNpmjsReleaseGovernanceDecisionRefs = {
  sourcePatchPackId: string
  publicNpmjsPublicationEvidenceRef: string
  publicNpmjsReleaseLedgerRef: string
  publicNpmjsReleaseLedgerReadbackRef: string
  publicNpmjsReleaseLedgerEvidenceRef: string
  publicNpmjsRevocationOperationStrategyRef: string
  publicNpmjsRevocationOperationEvidenceRef: string
  publicNpmjsDeprecateOperationRef: string
  publicNpmjsUnpublishOperationRef: string
}

export interface NormalizedRuntimePublicNpmjsReleaseGovernanceDecision {
  source: 'main-authored'
  behavior: RuntimePublicNpmjsReleaseGovernanceDecisionBehavior
  policySourceRef: string
  createdAt: string
  expiresAt: string
}

export function createRuntimePublicNpmjsReleaseGovernanceDecisionEventDraft(input: {
  sourceActionEvent: RuntimeEvent
  governanceRefs: PublicNpmjsReleaseGovernanceDecisionRefs
  decision: NormalizedRuntimePublicNpmjsReleaseGovernanceDecision
}): RuntimeEventDraft {
  const sessionId = optionalString(input.sourceActionEvent.sessionId) ?? 'runtime-session:unknown'
  const sourceActionRequestRef = findPublicNpmjsReleaseGovernanceActionRef(
    input.sourceActionEvent,
    'public-npmjs-release-governance-action-request',
  )
  const sourceActionEvidenceRef = findPublicNpmjsReleaseGovernanceActionRef(
    input.sourceActionEvent,
    'public-npmjs-release-governance-action-evidence',
  )
  const safeActionObjectRefs = input.sourceActionEvent.objectRefs.filter((ref) => (
    isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id)
  ))
  const safeActionEvidenceRefs = input.sourceActionEvent.evidenceRefs.filter((ref) => (
    isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id)
  ))
  const safeActionArtifactRefs = input.sourceActionEvent.artifactRefs.filter((ref) => (
    isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id)
  ))
  const evidenceIds = Object.values(input.governanceRefs).join('|')
  const identity = [
    'public-npmjs-release-governance-decision-v0',
    sessionId,
    input.sourceActionEvent.id,
    input.sourceActionEvent.toolResultRef ?? 'tool:none',
    input.decision.behavior,
    input.decision.policySourceRef,
    input.decision.createdAt,
    input.decision.expiresAt,
    sourceActionRequestRef ?? 'action-request:none',
    sourceActionEvidenceRef ?? 'action-evidence:none',
    evidenceIds,
  ].join(':')
  const governanceDecisionRef = toRuntimeLedgerHashRef('runtime-public-npmjs-release-governance-decision', identity)
  const governanceDecisionEvidenceRef = toRuntimeLedgerHashRef(
    'runtime-public-npmjs-release-governance-decision-evidence',
    `${identity}:evidence`,
  )
  const toolResultRef = `runtime-tool-result:runtime-public-npmjs-release-governance-decision:${governanceDecisionEvidenceRef}`
  const status = input.decision.behavior === 'deny' ? 'denied' : 'needs_user'
  const reasonCode = input.decision.behavior === 'deny'
    ? 'public_npmjs_release_governance_denied'
    : 'public_npmjs_release_governance_evidence_required'
  const governanceEvidenceRefs: RuntimeEventRef[] = [
    runtimeLedgerRef('object', input.governanceRefs.sourcePatchPackId, 'source-patch-pack'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsPublicationEvidenceRef, 'npm-family-public-npmjs-publication-evidence'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsReleaseLedgerRef, 'npm-family-public-npmjs-release-ledger'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsReleaseLedgerReadbackRef, 'npm-family-public-npmjs-release-ledger-readback'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsReleaseLedgerEvidenceRef, 'npm-family-public-npmjs-release-ledger-evidence'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsRevocationOperationStrategyRef, 'npm-family-public-npmjs-revocation-operation-strategy'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsRevocationOperationEvidenceRef, 'npm-family-public-npmjs-revocation-operation-evidence'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsDeprecateOperationRef, 'npm-family-public-npmjs-deprecate-operation'),
    runtimeLedgerRef('evidence', input.governanceRefs.publicNpmjsUnpublishOperationRef, 'npm-family-public-npmjs-unpublish-operation'),
  ]
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(governanceDecisionEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: input.decision.createdAt,
    actorRef: 'runtime-actor:main-public-npmjs-release-governance-decision',
    sessionId,
    actionIntentRef: 'runtime-public-npmjs-release-governance-decision:record_release_governance',
    hostToolIntentRef: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record',
    policyDecisionRef: governanceDecisionRef,
    toolResultRef,
    objectRefs: [
      {
        kind: 'object',
        id: input.sourceActionEvent.id,
        label: 'source-public-npmjs-release-governance-action-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionObjectRefs,
      ...governanceEvidenceRefs.filter((ref) => ref.kind === 'object'),
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: governanceDecisionRef,
        label: 'public-npmjs-release-governance-decision',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: governanceDecisionEvidenceRef,
        label: 'public-npmjs-release-governance-decision-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: input.decision.policySourceRef,
        label: 'main-policy-source',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionEvidenceRefs,
      ...governanceEvidenceRefs.filter((ref) => ref.kind === 'evidence'),
    ],
    artifactRefs: safeActionArtifactRefs,
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record',
      capabilityName: 'source.patch_pack.npm_family.public_npmjs.release_governance.record',
      capabilityKind: 'runtime.public_npmjs_release_governance_decision',
    },
    facts: {
      status,
      sourceStatus: 'public_npmjs_release_governance_decision_recorded',
      executed: false,
      retryable: false,
      userActionRequired: input.decision.behavior === 'approve',
      reasonCode,
      risk: 'critical',
    },
  }
}

export function createRuntimePublicNpmjsReleaseGovernanceDecisionDraftRecord(draft: RuntimeEventDraft): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'public-npmjs-release-governance-decision')?.id
      ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export type PublicNpmjsRevocationOperationDecisionRefs = {
  sourcePatchPackId: string
  publicNpmjsReleaseGovernanceRunRef: string
  publicNpmjsReleaseGovernanceEvidenceRef: string
  publicNpmjsReleaseLedgerRef: string
  publicNpmjsReleaseLedgerReadbackRef: string
  publicNpmjsRevocationOperationStrategyRef: string
  publicNpmjsRevocationOperationEvidenceRef: string
  publicNpmjsOperationRef: string
  publicNpmjsPlannedOperationReadbackRef: string
  publicNpmjsPublicationEvidenceRef: string
  publicNpmjsBackendRef: string
  publicNpmjsBackendProofRef: string
  publicNpmjsUploadReadbackRef: string
  publicNpmjsPackageVersionReadbackRef: string
  publicNpmjsDistributionReadbackRef: string
  publicNpmjsRevocationReadinessRef: string
  publicRegistryOpsRunbookGateRef: string
  publicRegistryOpsRunbookEvidenceRef: string
  publicRegistryOpsFinalConfirmationRef: string
  publicRegistryEgressPolicyRef: string
  publicRegistryEgressProofRef: string
  publicRegistryTokenBrokerRuntimeRef: string
  publicRegistryTokenMaterialRedactionEvidenceRef: string
  governanceDecisionRef: string
  governanceDecisionEvidenceRef: string
}

export interface NormalizedRuntimePublicNpmjsRevocationOperationDecision {
  source: 'main-authored'
  behavior: RuntimePublicNpmjsRevocationOperationDecisionBehavior
  policySourceRef: string
  createdAt: string
  expiresAt: string
}

export function createRuntimePublicNpmjsRevocationOperationDecisionEventDraft(input: {
  sourceActionEvent: RuntimeEvent
  operation: RuntimePublicNpmjsRevocationOperation
  operationRefs: PublicNpmjsRevocationOperationDecisionRefs
  decision: NormalizedRuntimePublicNpmjsRevocationOperationDecision
}): RuntimeEventDraft {
  const sessionId = optionalString(input.sourceActionEvent.sessionId) ?? 'runtime-session:unknown'
  const sourceActionRequestRef = findPublicNpmjsRevocationOperationActionRef(
    input.sourceActionEvent,
    'public-npmjs-revocation-operation-action-request',
  )
  const sourceActionEvidenceRef = findPublicNpmjsRevocationOperationActionRef(
    input.sourceActionEvent,
    'public-npmjs-revocation-operation-action-evidence',
  )
  const safeActionObjectRefs = input.sourceActionEvent.objectRefs.filter((ref) => (
    isSafePublicNpmjsRevocationOperationDecisionInputRefId(ref.id)
  ))
  const safeActionEvidenceRefs = input.sourceActionEvent.evidenceRefs.filter((ref) => (
    isSafePublicNpmjsRevocationOperationDecisionInputRefId(ref.id)
  ))
  const safeActionArtifactRefs = input.sourceActionEvent.artifactRefs.filter((ref) => (
    isSafePublicNpmjsRevocationOperationDecisionInputRefId(ref.id)
  ))
  const evidenceIds = Object.values(input.operationRefs).join('|')
  const identity = [
    'public-npmjs-revocation-operation-decision-v0',
    sessionId,
    input.sourceActionEvent.id,
    input.operation,
    input.sourceActionEvent.toolResultRef ?? 'tool:none',
    input.decision.behavior,
    input.decision.policySourceRef,
    input.decision.createdAt,
    input.decision.expiresAt,
    sourceActionRequestRef ?? 'action-request:none',
    sourceActionEvidenceRef ?? 'action-evidence:none',
    evidenceIds,
  ].join(':')
  const operationDecisionRef = toRuntimeLedgerHashRef('runtime-public-npmjs-revocation-operation-decision', identity)
  const operationEvidenceRef = toRuntimeLedgerHashRef(
    'runtime-public-npmjs-revocation-operation-decision-evidence',
    `${identity}:evidence`,
  )
  const toolResultRef = `runtime-tool-result:runtime-public-npmjs-revocation-operation-decision:${operationEvidenceRef}`
  const status = input.decision.behavior === 'deny' ? 'denied' : 'needs_user'
  const reasonCode = input.decision.behavior === 'deny'
    ? 'public_npmjs_revocation_operation_denied'
    : 'public_npmjs_revocation_operation_evidence_required'
  const operationEvidenceRefs: RuntimeEventRef[] = [
    runtimeLedgerRef('object', input.operationRefs.sourcePatchPackId, 'source-patch-pack'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsReleaseGovernanceRunRef, 'npm-family-public-npmjs-release-governance-run'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsReleaseGovernanceEvidenceRef, 'npm-family-public-npmjs-release-governance-evidence'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsReleaseLedgerRef, 'npm-family-public-npmjs-release-ledger'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsReleaseLedgerReadbackRef, 'npm-family-public-npmjs-release-ledger-readback'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsRevocationOperationStrategyRef, 'npm-family-public-npmjs-revocation-operation-strategy'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsRevocationOperationEvidenceRef, 'npm-family-public-npmjs-revocation-operation-evidence'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsOperationRef, `npm-family-public-npmjs-${input.operation}-operation`),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsPlannedOperationReadbackRef, `npm-family-public-npmjs-${input.operation}-operation-readback`),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsPublicationEvidenceRef, 'npm-family-public-npmjs-publication-evidence'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsBackendRef, 'npm-family-public-npmjs-backend'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsBackendProofRef, 'npm-family-public-npmjs-backend-proof'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsUploadReadbackRef, 'npm-family-public-npmjs-upload-readback'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsPackageVersionReadbackRef, 'npm-family-public-npmjs-package-version-readback'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsDistributionReadbackRef, 'npm-family-public-npmjs-distribution-readback'),
    runtimeLedgerRef('evidence', input.operationRefs.publicNpmjsRevocationReadinessRef, 'npm-family-public-npmjs-revocation-readiness'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryOpsRunbookGateRef, 'npm-family-public-registry-ops-runbook-gate'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryOpsRunbookEvidenceRef, 'npm-family-public-registry-ops-runbook-evidence'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryOpsFinalConfirmationRef, 'npm-family-public-registry-ops-final-confirmation'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryEgressPolicyRef, 'npm-family-public-registry-egress-policy'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryEgressProofRef, 'npm-family-public-registry-egress-proof'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryTokenBrokerRuntimeRef, 'npm-family-public-registry-token-broker-runtime'),
    runtimeLedgerRef('evidence', input.operationRefs.publicRegistryTokenMaterialRedactionEvidenceRef, 'npm-family-public-registry-token-material-redaction-evidence'),
    runtimeLedgerRef('evidence', input.operationRefs.governanceDecisionRef, 'public-npmjs-release-governance-decision'),
    runtimeLedgerRef('evidence', input.operationRefs.governanceDecisionEvidenceRef, 'public-npmjs-release-governance-decision-evidence'),
  ]
  return {
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:runtime.capability.execution:${safeRuntimeEventIdPart(operationEvidenceRef)}`,
    type: 'runtime.capability.execution',
    timestamp: input.decision.createdAt,
    actorRef: 'runtime-actor:main-public-npmjs-revocation-operation-decision',
    sessionId,
    actionIntentRef: `runtime-public-npmjs-revocation-operation-decision:${input.operation}`,
    hostToolIntentRef: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
    policyDecisionRef: operationDecisionRef,
    toolResultRef,
    objectRefs: [
      {
        kind: 'object',
        id: input.sourceActionEvent.id,
        label: 'source-public-npmjs-revocation-operation-action-event',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionObjectRefs,
      ...operationEvidenceRefs.filter((ref) => ref.kind === 'object'),
    ],
    evidenceRefs: [
      {
        kind: 'evidence',
        id: operationDecisionRef,
        label: 'public-npmjs-revocation-operation-decision',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: operationEvidenceRef,
        label: 'public-npmjs-revocation-operation-decision-evidence',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      {
        kind: 'evidence',
        id: input.decision.policySourceRef,
        label: 'main-policy-source',
        source: 'runtime-event-ledger',
        quality: 'strong',
      },
      ...safeActionEvidenceRefs,
      ...operationEvidenceRefs.filter((ref) => ref.kind === 'evidence'),
    ],
    artifactRefs: safeActionArtifactRefs,
    storageRefs: [],
    attribution: {
      source: 'synthetic',
      capabilityId: 'runtime-capability:source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
      capabilityName: 'source.patch_pack.npm_family.public_npmjs.revocation_operation.executor',
      capabilityKind: 'runtime.public_npmjs_revocation_operation_decision',
    },
    facts: {
      status,
      sourceStatus: 'public_npmjs_revocation_operation_decision_recorded',
      executed: false,
      retryable: false,
      userActionRequired: input.decision.behavior === 'approve',
      reasonCode,
      risk: 'critical',
    },
  }
}

export function createRuntimePublicNpmjsRevocationOperationDecisionDraftRecord(
  draft: RuntimeEventDraft,
): RuntimeEventDraftRecord {
  return {
    draft,
    draftId: draft.id,
    messageId: draft.evidenceRefs.find((ref) => ref.label === 'public-npmjs-revocation-operation-decision')?.id
      ?? draft.id,
    messageRole: 'assistant',
    messageTimestamp: Date.now(),
    ingestionSource: 'message-meta',
  }
}

export function isPublicNpmjsPublicationEvent(event: RuntimeEvent): boolean {
  return event.type === 'runtime.capability.execution'
    && event.attribution.source === 'runtime-capability'
    && event.attribution.capabilityKind === 'source-patch-publication'
    && event.hostToolIntentRef === 'runtime-capability:source.patch_pack.npm_family.public_npmjs.publication.executor'
    && event.facts.status === 'published'
    && event.facts.reasonCode === 'npm_family_public_npmjs_publication_published'
    && event.facts.executed === true
    && event.evidenceRefs.some((ref) => (
      ref.label === 'npm-family-public-npmjs-publication-evidence'
      && isSafeSourcePatchRefId(ref.id)
    ))
}

export function isPublicNpmjsReleaseGovernanceActionEvent(event: RuntimeEvent): boolean {
  if (!isSafePublicNpmjsReleaseGovernanceActionEventId(event.id)) return false
  if (event.attribution.source !== 'synthetic') return false
  if (event.attribution.capabilityKind !== 'runtime.public_npmjs_release_governance_action') return false
  if (event.facts.sourceStatus !== 'public_npmjs_release_governance_action_requested') return false
  if (event.facts.executed === true) return false
  if (event.actionIntentRef !== 'runtime-public-npmjs-release-governance-action:request_release_governance') {
    return false
  }
  if (event.hostToolIntentRef !== 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record') {
    return false
  }
  return Boolean(
    findPublicNpmjsReleaseGovernanceActionRef(event, 'public-npmjs-release-governance-action-request')
    && findPublicNpmjsReleaseGovernanceActionRef(event, 'public-npmjs-release-governance-action-evidence'),
  )
}

export function isPublicNpmjsReleaseGovernanceEvent(event: RuntimeEvent): boolean {
  return event.type === 'runtime.capability.execution'
    && event.attribution.source === 'runtime-capability'
    && event.attribution.capabilityKind === 'source-patch-publication'
    && event.hostToolIntentRef === 'runtime-capability:source.patch_pack.npm_family.public_npmjs.release_governance.record'
    && event.facts.status === 'recorded'
    && event.facts.reasonCode === 'npm_family_public_npmjs_release_governance_recorded'
    && event.facts.executed === false
    && event.evidenceRefs.some((ref) => (
      ref.label === 'npm-family-public-npmjs-release-governance-evidence'
      && isSafeSourcePatchRefId(ref.id)
    ))
}

export function getPublicNpmjsRevocationOperationFromActionEvent(
  event: RuntimeEvent,
): RuntimePublicNpmjsRevocationOperation | null {
  if (!isSafePublicNpmjsRevocationOperationActionEventId(event.id)) return null
  if (event.attribution.source !== 'synthetic') return null
  if (event.attribution.capabilityKind !== 'runtime.public_npmjs_revocation_operation_action') return null
  if (event.facts.sourceStatus !== 'public_npmjs_revocation_operation_action_requested') return null
  if (event.facts.executed === true) return null
  if (!findPublicNpmjsRevocationOperationActionRef(event, 'public-npmjs-revocation-operation-action-request')) {
    return null
  }
  if (!findPublicNpmjsRevocationOperationActionRef(event, 'public-npmjs-revocation-operation-action-evidence')) {
    return null
  }
  const operation = normalizeRuntimePublicNpmjsRevocationOperation(
    typeof event.actionIntentRef === 'string'
      ? event.actionIntentRef.replace(/^runtime-public-npmjs-revocation-operation-action:request_/, '')
      : null,
  )
  if (!operation) return null
  return event.hostToolIntentRef === 'runtime-capability:source.patch_pack.npm_family.public_npmjs.revocation_operation.executor'
    ? operation
    : null
}

export function normalizeRuntimePublicNpmjsReleaseGovernanceDecision(
  value: RuntimePublicNpmjsReleaseGovernanceDecisionInput['decision'],
  nowInput?: RuntimePublicNpmjsReleaseGovernanceDecisionInput['now'],
): NormalizedRuntimePublicNpmjsReleaseGovernanceDecision | null {
  if (!value || value.source !== 'main-authored') return null
  const behavior = value.behavior === 'approve' || value.behavior === 'deny' ? value.behavior : null
  if (!behavior) return null
  const policySourceRef = normalizePublicNpmjsReleaseGovernancePolicySourceRef(value.policySourceRef)
  if (!policySourceRef) return null
  const createdAt = normalizeTimestamp(value.createdAt ?? nowInput ?? undefined)
  const expiresAt = normalizeTimestamp(value.expiresAt ?? Date.parse(createdAt) + 10 * 60 * 1000)
  return {
    source: 'main-authored',
    behavior,
    policySourceRef,
    createdAt,
    expiresAt,
  }
}

export function normalizeRuntimePublicNpmjsRevocationOperation(value: unknown): RuntimePublicNpmjsRevocationOperation | null {
  return value === 'deprecate' || value === 'unpublish' ? value : null
}

export function normalizeRuntimePublicNpmjsRevocationOperationDecision(
  value: RuntimePublicNpmjsRevocationOperationDecisionInput['decision'],
  nowInput?: RuntimePublicNpmjsRevocationOperationDecisionInput['now'],
): NormalizedRuntimePublicNpmjsRevocationOperationDecision | null {
  if (!value || value.source !== 'main-authored') return null
  const behavior = value.behavior === 'approve' || value.behavior === 'deny' ? value.behavior : null
  if (!behavior) return null
  const policySourceRef = normalizePublicNpmjsRevocationOperationPolicySourceRef(value.policySourceRef)
  if (!policySourceRef) return null
  const createdAt = normalizeTimestamp(value.createdAt ?? nowInput ?? undefined)
  const expiresAt = normalizeTimestamp(value.expiresAt ?? Date.parse(createdAt) + 10 * 60 * 1000)
  return {
    source: 'main-authored',
    behavior,
    policySourceRef,
    createdAt,
    expiresAt,
  }
}

export function normalizePublicNpmjsReleaseGovernanceDecisionRefs(
  value: RuntimePublicNpmjsReleaseGovernanceDecisionInput['governanceRefs'],
): PublicNpmjsReleaseGovernanceDecisionRefs | null {
  if (!value) return null
  const refs = {
    sourcePatchPackId: optionalString(value.sourcePatchPackId),
    publicNpmjsPublicationEvidenceRef: optionalString(value.publicNpmjsPublicationEvidenceRef),
    publicNpmjsReleaseLedgerRef: optionalString(value.publicNpmjsReleaseLedgerRef),
    publicNpmjsReleaseLedgerReadbackRef: optionalString(value.publicNpmjsReleaseLedgerReadbackRef),
    publicNpmjsReleaseLedgerEvidenceRef: optionalString(value.publicNpmjsReleaseLedgerEvidenceRef),
    publicNpmjsRevocationOperationStrategyRef: optionalString(value.publicNpmjsRevocationOperationStrategyRef),
    publicNpmjsRevocationOperationEvidenceRef: optionalString(value.publicNpmjsRevocationOperationEvidenceRef),
    publicNpmjsDeprecateOperationRef: optionalString(value.publicNpmjsDeprecateOperationRef),
    publicNpmjsUnpublishOperationRef: optionalString(value.publicNpmjsUnpublishOperationRef),
  }
  return Object.values(refs).every((ref): ref is string => Boolean(ref && isSafeSourcePatchRefId(ref)))
    ? refs as PublicNpmjsReleaseGovernanceDecisionRefs
    : null
}

export function normalizePublicNpmjsRevocationOperationDecisionRefs(
  value: RuntimePublicNpmjsRevocationOperationDecisionInput['operationRefs'],
): PublicNpmjsRevocationOperationDecisionRefs | null {
  if (!value) return null
  const refs = {
    sourcePatchPackId: optionalString(value.sourcePatchPackId),
    publicNpmjsReleaseGovernanceRunRef: optionalString(value.publicNpmjsReleaseGovernanceRunRef),
    publicNpmjsReleaseGovernanceEvidenceRef: optionalString(value.publicNpmjsReleaseGovernanceEvidenceRef),
    publicNpmjsReleaseLedgerRef: optionalString(value.publicNpmjsReleaseLedgerRef),
    publicNpmjsReleaseLedgerReadbackRef: optionalString(value.publicNpmjsReleaseLedgerReadbackRef),
    publicNpmjsRevocationOperationStrategyRef: optionalString(value.publicNpmjsRevocationOperationStrategyRef),
    publicNpmjsRevocationOperationEvidenceRef: optionalString(value.publicNpmjsRevocationOperationEvidenceRef),
    publicNpmjsOperationRef: optionalString(value.publicNpmjsOperationRef),
    publicNpmjsPlannedOperationReadbackRef: optionalString(value.publicNpmjsPlannedOperationReadbackRef),
    publicNpmjsPublicationEvidenceRef: optionalString(value.publicNpmjsPublicationEvidenceRef),
    publicNpmjsBackendRef: optionalString(value.publicNpmjsBackendRef),
    publicNpmjsBackendProofRef: optionalString(value.publicNpmjsBackendProofRef),
    publicNpmjsUploadReadbackRef: optionalString(value.publicNpmjsUploadReadbackRef),
    publicNpmjsPackageVersionReadbackRef: optionalString(value.publicNpmjsPackageVersionReadbackRef),
    publicNpmjsDistributionReadbackRef: optionalString(value.publicNpmjsDistributionReadbackRef),
    publicNpmjsRevocationReadinessRef: optionalString(value.publicNpmjsRevocationReadinessRef),
    publicRegistryOpsRunbookGateRef: optionalString(value.publicRegistryOpsRunbookGateRef),
    publicRegistryOpsRunbookEvidenceRef: optionalString(value.publicRegistryOpsRunbookEvidenceRef),
    publicRegistryOpsFinalConfirmationRef: optionalString(value.publicRegistryOpsFinalConfirmationRef),
    publicRegistryEgressPolicyRef: optionalString(value.publicRegistryEgressPolicyRef),
    publicRegistryEgressProofRef: optionalString(value.publicRegistryEgressProofRef),
    publicRegistryTokenBrokerRuntimeRef: optionalString(value.publicRegistryTokenBrokerRuntimeRef),
    publicRegistryTokenMaterialRedactionEvidenceRef:
      optionalString(value.publicRegistryTokenMaterialRedactionEvidenceRef),
    governanceDecisionRef: optionalString(value.governanceDecisionRef),
    governanceDecisionEvidenceRef: optionalString(value.governanceDecisionEvidenceRef),
  }
  return Object.values(refs).every((ref): ref is string => Boolean(ref && isSafePublicNpmjsRevocationOperationRefId(ref)))
    ? refs as PublicNpmjsRevocationOperationDecisionRefs
    : null
}

export function isPublicNpmjsReleaseGovernanceDecisionBoundToAction(
  actionEvent: RuntimeEvent,
  refs: PublicNpmjsReleaseGovernanceDecisionRefs,
): boolean {
  const eventRefs = new Set([
    ...actionEvent.objectRefs,
    ...actionEvent.evidenceRefs,
    ...actionEvent.artifactRefs,
  ].map((ref) => ref.id).filter((id) => isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(id)))
  return eventRefs.has(refs.sourcePatchPackId)
    && eventRefs.has(refs.publicNpmjsPublicationEvidenceRef)
}

export function isPublicNpmjsRevocationOperationDecisionBoundToAction(
  actionEvent: RuntimeEvent,
  refs: PublicNpmjsRevocationOperationDecisionRefs,
  operation: RuntimePublicNpmjsRevocationOperation,
): boolean {
  const actionOperation = getPublicNpmjsRevocationOperationFromActionEvent(actionEvent)
  if (actionOperation !== operation) return false
  const eventRefs = new Set([
    ...actionEvent.objectRefs,
    ...actionEvent.evidenceRefs,
    ...actionEvent.artifactRefs,
  ].map((ref) => ref.id).filter((id) => isSafePublicNpmjsRevocationOperationRefId(id)))
  return [
    refs.sourcePatchPackId,
    refs.publicNpmjsReleaseGovernanceRunRef,
    refs.publicNpmjsReleaseGovernanceEvidenceRef,
    refs.publicNpmjsRevocationOperationStrategyRef,
    refs.publicNpmjsRevocationOperationEvidenceRef,
    refs.publicNpmjsOperationRef,
    refs.publicNpmjsPlannedOperationReadbackRef,
  ].every((ref) => eventRefs.has(ref))
}

export function findPublicNpmjsReleaseGovernanceActionRef(event: RuntimeEvent, label: string): string | undefined {
  return event.evidenceRefs.find((ref) => (
    ref.label === label
    && (
      isSafePublicNpmjsReleaseGovernanceActionRef(ref.id)
      || isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(ref.id)
    )
  ))?.id
}

export function findPublicNpmjsRevocationOperationActionRef(event: RuntimeEvent, label: string): string | undefined {
  return event.evidenceRefs.find((ref) => (
    ref.label === label
    && (
      isSafePublicNpmjsRevocationOperationActionRef(ref.id)
      || isSafePublicNpmjsRevocationOperationDecisionInputRefId(ref.id)
    )
  ))?.id
}

export function normalizePublicNpmjsReleaseGovernancePolicySourceRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^runtime-public-npmjs-release-governance-policy-[a-z0-9-]+-sha256:[a-f0-9]{64}$/i.test(trimmed)
    || /^runtime-policy:[a-z0-9_.:-]{1,160}$/i.test(trimmed)
    ? trimmed
    : null
}

export function normalizePublicNpmjsRevocationOperationPolicySourceRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^runtime-public-npmjs-revocation-operation-policy-[a-z0-9-]+-sha256:[a-f0-9]{64}$/i.test(trimmed)
    || /^runtime-policy:[a-z0-9_.:-]{1,160}$/i.test(trimmed)
    ? trimmed
    : null
}

export function runtimeLedgerRef(kind: RuntimeEventRef['kind'], id: string, label: string): RuntimeEventRef {
  return {
    kind,
    id,
    label,
    source: 'runtime-event-ledger',
    quality: 'strong',
  }
}

export function isSafePublicNpmjsReleaseGovernanceActionEventId(value: string): boolean {
  return /^runtime-event:runtime\.capability\.execution:runtime-public-npmjs-release-governance-action-evidence-sha256:[a-f0-9]{64}$/i
    .test(value)
}

export function isSafePublicNpmjsReleaseGovernanceActionRef(value: string): boolean {
  return /^runtime-public-npmjs-release-governance-action-(request|evidence)-sha256:[a-f0-9]{64}$/i.test(value)
}

export function isSafePublicNpmjsReleaseGovernanceDecisionInputRefId(value: string): boolean {
  return isSafeSourcePatchRefId(value)
    || isSafePublicNpmjsRevocationOperationSourcePatchRefId(value)
    || isSafePublicNpmjsReleaseGovernanceActionRef(value)
}

export function isSafePublicNpmjsRevocationOperationActionEventId(value: string): boolean {
  return /^runtime-event:runtime\.capability\.execution:runtime-public-npmjs-revocation-operation-action-evidence-sha256:[a-f0-9]{64}$/i
    .test(value)
}

export function isSafePublicNpmjsRevocationOperationActionRef(value: string): boolean {
  return /^runtime-public-npmjs-revocation-operation-action-(request|evidence)-sha256:[a-f0-9]{64}$/i.test(value)
}

export function isSafePublicNpmjsRevocationOperationRefId(value: string): boolean {
  return isSafePublicNpmjsRevocationOperationSourcePatchRefId(value)
    || isSafePublicNpmjsReleaseGovernanceActionRef(value)
    || isSafePublicNpmjsRevocationOperationActionRef(value)
    || /^runtime-public-npmjs-release-governance-decision(-evidence)?-sha256:[a-f0-9]{64}$/i.test(value)
}

export function isSafePublicNpmjsRevocationOperationDecisionInputRefId(value: string): boolean {
  return isSafePublicNpmjsRevocationOperationRefId(value)
}

export function isSafePublicNpmjsRevocationOperationSourcePatchRefId(value: string): boolean {
  return /^source-patch-pack-fnv1a64:[a-f0-9]{16}$/i.test(value)
    || /^source-patch-npm-family-public-npmjs-(release-governance-run|release-governance-evidence|release-ledger|release-ledger-readback|revocation-operation-strategy|revocation-operation-evidence|deprecate-operation|deprecate-operation-readback|unpublish-operation|unpublish-operation-readback|publication-evidence|backend|backend-proof|upload-readback|package-version-readback|distribution-readback|revocation-readiness)-sha256:[a-f0-9]{64}$/i
      .test(value)
    || /^source-patch-npm-family-public-registry-ops-(runbook-gate|runbook-evidence|final-confirmation|egress-policy|egress-proof|token-broker-runtime)-sha256:[a-f0-9]{64}$/i
      .test(value)
    || /^source-patch-npm-family-public-registry-token-material-redaction-evidence-sha256:[a-f0-9]{64}$/i
      .test(value)
}

export function getRuntimeRecoveryCardActionFromActionEvent(event: RuntimeEvent): RuntimeRecoveryCardRequestAction | null {
  if (!isSafeRuntimeRecoveryCardActionEventId(event.id)) return null
  if (event.attribution.source !== 'synthetic') return null
  if (event.attribution.capabilityKind !== 'runtime.recovery_card_action') return null
  if (event.facts.sourceStatus !== 'recovery_card_action_requested') return null
  if (event.facts.executed === true) return null
  if (!findRuntimeRecoveryCardActionRef(event, 'recovery-card-action-request')) return null
  if (!findRuntimeRecoveryCardActionRef(event, 'recovery-card-action-evidence')) return null
  const action = typeof event.actionIntentRef === 'string'
    ? event.actionIntentRef.replace(/^runtime-recovery-card-action:/, '')
    : ''
  if (!isRuntimeRecoveryCardRequestAction(action)) return null
  const expectedHostToolIntentRef = action === 'request_main_recovery'
    ? 'runtime-capability:source.patch_pack.main_tree_rollback_recovery'
    : 'runtime-capability:source.patch_pack.post_recovery_readback'
  return event.hostToolIntentRef === expectedHostToolIntentRef ? action : null
}

export function normalizeRuntimeRecoveryCardExecutionDecision(
  value: RuntimeRecoveryCardExecutionDecisionInput['decision'],
  nowInput?: RuntimeRecoveryCardExecutionDecisionInput['now'],
): NormalizedRuntimeRecoveryCardExecutionDecision | null {
  if (!value || value.source !== 'main-authored') return null
  const behavior = value.behavior === 'approve' || value.behavior === 'deny' ? value.behavior : null
  if (!behavior) return null
  const policySourceRef = normalizeRecoveryCardExecutionPolicySourceRef(value.policySourceRef)
  if (!policySourceRef) return null
  const createdAt = normalizeTimestamp(value.createdAt ?? nowInput ?? undefined)
  const expiresAt = normalizeTimestamp(value.expiresAt ?? Date.parse(createdAt) + 10 * 60 * 1000)
  return {
    source: 'main-authored',
    behavior,
    policySourceRef,
    createdAt,
    expiresAt,
  }
}

export function normalizeRecoveryCardExecutionPolicySourceRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^runtime-recovery-card-execution-policy-[a-z0-9-]+-sha256:[a-f0-9]{64}$/i.test(trimmed)
    || /^runtime-policy:[a-z0-9_.:-]{1,160}$/i.test(trimmed)
    ? trimmed
    : null
}

export function findRuntimeRecoveryCardActionRef(event: RuntimeEvent, label: string): string | undefined {
  return event.evidenceRefs.find((ref) => ref.label === label && isSafeRecoveryExecutionDecisionRefId(ref.id))?.id
}

export function isSafeSourcePatchRefId(value: string): boolean {
  return /^source-patch-[a-z0-9-]+-sha256:[a-f0-9]{64}$/i.test(value)
    || /^source-patch-pack-fnv1a64:[a-f0-9]{16}$/i.test(value)
}

export function isSafeRecoveryExecutionDecisionRefId(value: string): boolean {
  return isSafeSourcePatchRefId(value)
    || /^runtime-recovery-card-action-(request|evidence)-sha256:[a-f0-9]{64}$/i.test(value)
}

export function isSafeRuntimeRecoveryCardActionEventId(value: string): boolean {
  return /^runtime-event:runtime\.capability\.execution:runtime-recovery-card-action-evidence-sha256:[a-f0-9]{64}$/i.test(value)
}

export function createRuntimeRecoveryCardActionResult(input: {
  status: RuntimeRecoveryCardActionStatus
  reasonCode: RuntimeRecoveryCardActionReasonCode
  action?: RuntimeRecoveryCardRequestAction | null
  eventId?: string | null
  sessionId?: string | null
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimeRecoveryCardActionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_RECOVERY_CARD_ACTION_SCHEMA_VERSION,
    source: 'runtime-recovery-card-action' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    action: input.action ?? undefined,
    eventId: optionalString(input.eventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    actionRequestRef: optionalString(input.actionRequestRef) ?? undefined,
    actionEvidenceRef: optionalString(input.actionEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
  })
}

export function createRuntimeRecoveryCardExecutionDecisionResult(input: {
  status: RuntimeRecoveryCardExecutionDecisionStatus
  reasonCode: RuntimeRecoveryCardExecutionDecisionReasonCode
  action?: RuntimeRecoveryCardRequestAction | null
  behavior?: RuntimeRecoveryCardExecutionDecisionBehavior | null
  actionEventId?: string | null
  sessionId?: string | null
  executionDecisionRef?: string
  executionEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimeRecoveryCardExecutionDecisionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_RECOVERY_CARD_EXECUTION_DECISION_SCHEMA_VERSION,
    source: 'runtime-recovery-card-execution-decision' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    action: input.action ?? undefined,
    behavior: input.behavior ?? undefined,
    actionEventId: optionalString(input.actionEventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    executionDecisionRef: optionalString(input.executionDecisionRef) ?? undefined,
    executionEvidenceRef: optionalString(input.executionEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
  })
}

export function createRuntimePublicNpmjsReleaseGovernanceActionResult(input: {
  status: RuntimePublicNpmjsReleaseGovernanceActionStatus
  reasonCode: RuntimePublicNpmjsReleaseGovernanceActionReasonCode
  eventId?: string | null
  sessionId?: string | null
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimePublicNpmjsReleaseGovernanceActionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_ACTION_SCHEMA_VERSION,
    source: 'runtime-public-npmjs-release-governance-action' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    eventId: optionalString(input.eventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    actionRequestRef: optionalString(input.actionRequestRef) ?? undefined,
    actionEvidenceRef: optionalString(input.actionEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
    releasePublished: false as const,
    npmFamilyUnlocked: false as const,
  })
}

export function createRuntimePublicNpmjsReleaseGovernanceDecisionResult(input: {
  status: RuntimePublicNpmjsReleaseGovernanceDecisionStatus
  reasonCode: RuntimePublicNpmjsReleaseGovernanceDecisionReasonCode
  behavior?: RuntimePublicNpmjsReleaseGovernanceDecisionBehavior | null
  actionEventId?: string | null
  sessionId?: string | null
  governanceDecisionRef?: string
  governanceDecisionEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimePublicNpmjsReleaseGovernanceDecisionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_DECISION_SCHEMA_VERSION,
    source: 'runtime-public-npmjs-release-governance-decision' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    behavior: input.behavior ?? undefined,
    actionEventId: optionalString(input.actionEventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    governanceDecisionRef: optionalString(input.governanceDecisionRef) ?? undefined,
    governanceDecisionEvidenceRef: optionalString(input.governanceDecisionEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
    releasePublished: false as const,
    npmFamilyUnlocked: false as const,
  })
}

export function createRuntimePublicNpmjsRevocationOperationActionResult(input: {
  status: RuntimePublicNpmjsRevocationOperationActionStatus
  reasonCode: RuntimePublicNpmjsRevocationOperationActionReasonCode
  operation?: RuntimePublicNpmjsRevocationOperation | null
  eventId?: string | null
  sessionId?: string | null
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimePublicNpmjsRevocationOperationActionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_ACTION_SCHEMA_VERSION,
    source: 'runtime-public-npmjs-revocation-operation-action' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    operation: input.operation ?? undefined,
    eventId: optionalString(input.eventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    actionRequestRef: optionalString(input.actionRequestRef) ?? undefined,
    actionEvidenceRef: optionalString(input.actionEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
    releasePublished: false as const,
    npmFamilyUnlocked: false as const,
  })
}

export function createRuntimePublicNpmjsRevocationOperationDecisionResult(input: {
  status: RuntimePublicNpmjsRevocationOperationDecisionStatus
  reasonCode: RuntimePublicNpmjsRevocationOperationDecisionReasonCode
  operation?: RuntimePublicNpmjsRevocationOperation | null
  behavior?: RuntimePublicNpmjsRevocationOperationDecisionBehavior | null
  actionEventId?: string | null
  sessionId?: string | null
  operationDecisionRef?: string
  operationEvidenceRef?: string
  toolResultRef?: string
  accepted?: RuntimeEvent[]
  duplicates?: RuntimeEvent[]
  denied?: RuntimeEventWriteDenied[]
}): RuntimePublicNpmjsRevocationOperationDecisionResult {
  return withoutUndefined({
    schemaVersion: RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_DECISION_SCHEMA_VERSION,
    source: 'runtime-public-npmjs-revocation-operation-decision' as const,
    ok: input.status === 'recorded' || input.status === 'duplicate',
    status: input.status,
    reasonCode: input.reasonCode,
    operation: input.operation ?? undefined,
    behavior: input.behavior ?? undefined,
    actionEventId: optionalString(input.actionEventId) ?? undefined,
    sessionId: optionalString(input.sessionId) ?? undefined,
    operationDecisionRef: optionalString(input.operationDecisionRef) ?? undefined,
    operationEvidenceRef: optionalString(input.operationEvidenceRef) ?? undefined,
    toolResultRef: optionalString(input.toolResultRef) ?? undefined,
    accepted: input.accepted ?? [],
    duplicates: input.duplicates ?? [],
    denied: input.denied ?? [],
    executed: false as const,
    mainTreeMutated: false as const,
    releasePublished: false as const,
    npmFamilyUnlocked: false as const,
  })
}

export function toRuntimeLedgerHashRef(prefix: string, value: string): string {
  return `${prefix}-sha256:${createHash('sha256').update(value).digest('hex')}`
}

export function safeRuntimeEventIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '') || 'event'
}

export function optionalViewString(value: unknown): string | undefined {
  return optionalString(value) ?? undefined
}

export function mapDenialRow(row: RuntimeEventDenialRow): RuntimeEventLedgerDenial {
  return {
    id: row.id,
    reason: row.reason,
    createdAt: row.created_at,
    ...(optionalString(row.draft_id) ? { draftId: optionalString(row.draft_id) as string } : {}),
    ...(optionalString(row.session_id) ? { sessionId: optionalString(row.session_id) as string } : {}),
    ...(optionalString(row.ingestion_source) ? { ingestionSource: optionalString(row.ingestion_source) as RuntimeEventDraftIngestionSource } : {}),
    ...(optionalString(row.message_id) ? { messageId: optionalString(row.message_id) as string } : {}),
    ...(optionalString(row.trace_id) ? { traceId: optionalString(row.trace_id) as string } : {}),
    ...(optionalString(row.trace_event_id) ? { traceEventId: optionalString(row.trace_event_id) as string } : {}),
  }
}

export function normalizeRefList(value: unknown): RuntimeEventRefList | null {
  return value === 'object' || value === 'evidence' || value === 'artifact' || value === 'storage'
    ? value
    : null
}

export function mapRuntimeEventRow(
  row: RuntimeEventLedgerRow,
  refsByEvent: Map<string, Record<RuntimeEventRefList, RuntimeEventRef[]>>,
): { event?: RuntimeEvent; skipped?: RuntimeEventLedgerSkippedRow } {
  const attributionParsed = parseJsonObject(row.attribution_json, 'invalid_attribution_json')
  if ('skippedReason' in attributionParsed) {
    return { skipped: createSkippedRow(row, attributionParsed.skippedReason) }
  }
  const factsParsed = parseJsonObject(row.facts_json, 'invalid_facts_json')
  if ('skippedReason' in factsParsed) {
    return { skipped: createSkippedRow(row, factsParsed.skippedReason) }
  }
  const lineageParsed = parseJsonObject(row.lineage_json, 'invalid_lineage_json')
  if ('skippedReason' in lineageParsed) {
    return { skipped: createSkippedRow(row, lineageParsed.skippedReason) }
  }
  const attributionValue = attributionParsed.value
  const facts = factsParsed.value as RuntimeEvent['facts']
  const lineageValue = lineageParsed.value
  if (typeof attributionValue.source !== 'string') {
    return { skipped: createSkippedRow(row, 'missing_attribution_source') }
  }
  if (
    typeof lineageValue.draftId !== 'string'
    || typeof lineageValue.ingestionSource !== 'string'
    || typeof lineageValue.messageId !== 'string'
    || typeof lineageValue.messageRole !== 'string'
    || typeof lineageValue.messageTimestamp !== 'number'
  ) {
    return { skipped: createSkippedRow(row, 'malformed_lineage') }
  }
  const attribution = attributionValue as unknown as RuntimeEvent['attribution']
  const lineage = lineageValue as unknown as RuntimeEvent['lineage']
  const refs = refsByEvent.get(row.id) ?? {
    object: [],
    evidence: [],
    artifact: [],
    storage: [],
  }
  return {
    event: {
      schemaVersion: row.schema_version as RuntimeEvent['schemaVersion'],
      id: row.id,
      draftId: row.draft_id,
      dedupeKey: row.dedupe_key,
      type: row.type,
      timestamp: row.timestamp,
      ingestedAt: row.ingested_at,
      actorRef: row.actor_ref,
      ...(optionalString(row.session_id) ? { sessionId: optionalString(row.session_id) as string } : {}),
      ...(optionalString(row.turn_id) ? { turnId: optionalString(row.turn_id) as string } : {}),
      ...(optionalString(row.scope_id) ? { scopeId: optionalString(row.scope_id) as string } : {}),
      ...(optionalString(row.action_intent_ref) ? { actionIntentRef: optionalString(row.action_intent_ref) as string } : {}),
      ...(optionalString(row.host_tool_intent_ref) ? { hostToolIntentRef: optionalString(row.host_tool_intent_ref) as string } : {}),
      ...(optionalString(row.policy_decision_ref) ? { policyDecisionRef: optionalString(row.policy_decision_ref) as string } : {}),
      ...(optionalString(row.tool_result_ref) ? { toolResultRef: optionalString(row.tool_result_ref) as string } : {}),
      ...(optionalString(row.recovery_policy_ref) ? { recoveryPolicyRef: optionalString(row.recovery_policy_ref) as string } : {}),
      objectRefs: refs.object,
      evidenceRefs: refs.evidence,
      artifactRefs: refs.artifact,
      storageRefs: refs.storage,
      attribution,
      facts,
      lineage: lineage as RuntimeEvent['lineage'],
    },
  }
}

export function createSkippedRow(
  row: RuntimeEventLedgerRow,
  reason: RuntimeEventLedgerSkippedReason,
): RuntimeEventLedgerSkippedRow {
  return {
    id: row.id,
    ...(optionalString(row.draft_id) ? { draftId: optionalString(row.draft_id) as string } : {}),
    reason,
  }
}

export function mergeSkippedRows(
  left: readonly RuntimeEventLedgerSkippedRow[],
  right: readonly RuntimeEventLedgerSkippedRow[],
): RuntimeEventLedgerSkippedRow[] {
  const merged = new Map<string, RuntimeEventLedgerSkippedRow>()
  for (const row of [...left, ...right]) {
    merged.set(`${row.id}:${row.reason}`, row)
  }
  return [...merged.values()]
}

export function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}

// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeEvent,
  RuntimeEventWriteDenied,
} from './events/runtimeEventLedger'
import type { RuntimeRecoveryCardRequestAction } from './recovery/runtimeRecoveryReadback'

export interface RuntimeRecoveryCardActionInput {
  sessionId?: string | null
  eventId?: string | null
  action?: RuntimeRecoveryCardRequestAction | string | null
}

export interface RuntimeRecoveryCardExecutionDecisionInput {
  sessionId?: string | null
  actionEventId?: string | null
  action?: RuntimeRecoveryCardRequestAction | string | null
  decision?: {
    source?: 'main-authored' | string | null
    behavior?: 'approve' | 'deny' | string | null
    policySourceRef?: string | null
    createdAt?: Date | number | string | null
    expiresAt?: Date | number | string | null
  } | null
  now?: Date | number | string | null
}

export interface RuntimePublicNpmjsReleaseGovernanceActionInput {
  sessionId?: string | null
  eventId?: string | null
}

export interface RuntimePublicNpmjsReleaseGovernanceDecisionInput {
  sessionId?: string | null
  actionEventId?: string | null
  governanceRefs?: {
    sourcePatchPackId?: string | null
    publicNpmjsPublicationEvidenceRef?: string | null
    publicNpmjsReleaseLedgerRef?: string | null
    publicNpmjsReleaseLedgerReadbackRef?: string | null
    publicNpmjsReleaseLedgerEvidenceRef?: string | null
    publicNpmjsRevocationOperationStrategyRef?: string | null
    publicNpmjsRevocationOperationEvidenceRef?: string | null
    publicNpmjsDeprecateOperationRef?: string | null
    publicNpmjsUnpublishOperationRef?: string | null
  } | null
  decision?: {
    source?: 'main-authored' | string | null
    behavior?: 'approve' | 'deny' | string | null
    policySourceRef?: string | null
    createdAt?: Date | number | string | null
    expiresAt?: Date | number | string | null
  } | null
  now?: Date | number | string | null
}

export type RuntimePublicNpmjsRevocationOperation = 'deprecate' | 'unpublish'

export interface RuntimePublicNpmjsRevocationOperationActionInput {
  sessionId?: string | null
  eventId?: string | null
  operation?: RuntimePublicNpmjsRevocationOperation | string | null
}

export interface RuntimePublicNpmjsRevocationOperationDecisionInput {
  sessionId?: string | null
  actionEventId?: string | null
  operation?: RuntimePublicNpmjsRevocationOperation | string | null
  operationRefs?: {
    sourcePatchPackId?: string | null
    publicNpmjsReleaseGovernanceRunRef?: string | null
    publicNpmjsReleaseGovernanceEvidenceRef?: string | null
    publicNpmjsReleaseLedgerRef?: string | null
    publicNpmjsReleaseLedgerReadbackRef?: string | null
    publicNpmjsRevocationOperationStrategyRef?: string | null
    publicNpmjsRevocationOperationEvidenceRef?: string | null
    publicNpmjsOperationRef?: string | null
    publicNpmjsPlannedOperationReadbackRef?: string | null
    publicNpmjsPublicationEvidenceRef?: string | null
    publicNpmjsBackendRef?: string | null
    publicNpmjsBackendProofRef?: string | null
    publicNpmjsUploadReadbackRef?: string | null
    publicNpmjsPackageVersionReadbackRef?: string | null
    publicNpmjsDistributionReadbackRef?: string | null
    publicNpmjsRevocationReadinessRef?: string | null
    publicRegistryOpsRunbookGateRef?: string | null
    publicRegistryOpsRunbookEvidenceRef?: string | null
    publicRegistryOpsFinalConfirmationRef?: string | null
    publicRegistryEgressPolicyRef?: string | null
    publicRegistryEgressProofRef?: string | null
    publicRegistryTokenBrokerRuntimeRef?: string | null
    publicRegistryTokenMaterialRedactionEvidenceRef?: string | null
    governanceDecisionRef?: string | null
    governanceDecisionEvidenceRef?: string | null
  } | null
  decision?: {
    source?: 'main-authored' | string | null
    behavior?: 'approve' | 'deny' | string | null
    policySourceRef?: string | null
    createdAt?: Date | number | string | null
    expiresAt?: Date | number | string | null
  } | null
  now?: Date | number | string | null
}

export const RUNTIME_RECOVERY_CARD_ACTION_SCHEMA_VERSION = '2026-06-05.runtime-recovery-card-action.v0' as const

export type RuntimeRecoveryCardActionStatus = 'recorded' | 'duplicate' | 'blocked' | 'unavailable'

export type RuntimeRecoveryCardActionReasonCode =
  | 'recovery_action_recorded'
  | 'recovery_action_duplicate'
  | 'missing_session'
  | 'missing_event'
  | 'unsupported_action'
  | 'event_not_recovery_actionable'
  | 'main_recovery_executor_evidence_required'
  | 'post_recovery_readback_requested'
  | 'runtime_event_write_denied'

export interface RuntimeRecoveryCardActionResult {
  schemaVersion: typeof RUNTIME_RECOVERY_CARD_ACTION_SCHEMA_VERSION
  source: 'runtime-recovery-card-action'
  ok: boolean
  status: RuntimeRecoveryCardActionStatus
  reasonCode: RuntimeRecoveryCardActionReasonCode
  action?: RuntimeRecoveryCardRequestAction
  eventId?: string
  sessionId?: string
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
}

export const RUNTIME_RECOVERY_CARD_EXECUTION_DECISION_SCHEMA_VERSION = '2026-06-05.runtime-recovery-card-execution-decision.v0' as const

export type RuntimeRecoveryCardExecutionDecisionStatus = 'recorded' | 'duplicate' | 'blocked' | 'unavailable'
export type RuntimeRecoveryCardExecutionDecisionBehavior = 'approve' | 'deny'

export type RuntimeRecoveryCardExecutionDecisionReasonCode =
  | 'execution_decision_recorded'
  | 'execution_decision_duplicate'
  | 'missing_session'
  | 'missing_action_event'
  | 'unsupported_action'
  | 'source_action_not_recovery_card_request'
  | 'execution_decision_binding_mismatch'
  | 'main_authored_execution_decision_required'
  | 'execution_decision_expired'
  | 'runtime_event_write_denied'

export interface RuntimeRecoveryCardExecutionDecisionResult {
  schemaVersion: typeof RUNTIME_RECOVERY_CARD_EXECUTION_DECISION_SCHEMA_VERSION
  source: 'runtime-recovery-card-execution-decision'
  ok: boolean
  status: RuntimeRecoveryCardExecutionDecisionStatus
  reasonCode: RuntimeRecoveryCardExecutionDecisionReasonCode
  action?: RuntimeRecoveryCardRequestAction
  behavior?: RuntimeRecoveryCardExecutionDecisionBehavior
  actionEventId?: string
  sessionId?: string
  executionDecisionRef?: string
  executionEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
}

export const RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_ACTION_SCHEMA_VERSION =
  '2026-06-07.runtime-public-npmjs-release-governance-action.v0' as const

export type RuntimePublicNpmjsReleaseGovernanceActionStatus =
  | 'recorded'
  | 'duplicate'
  | 'blocked'
  | 'unavailable'

export type RuntimePublicNpmjsReleaseGovernanceActionReasonCode =
  | 'release_governance_action_recorded'
  | 'release_governance_action_duplicate'
  | 'missing_session'
  | 'missing_event'
  | 'event_not_public_npmjs_publication'
  | 'runtime_event_write_denied'

export interface RuntimePublicNpmjsReleaseGovernanceActionResult {
  schemaVersion: typeof RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_ACTION_SCHEMA_VERSION
  source: 'runtime-public-npmjs-release-governance-action'
  ok: boolean
  status: RuntimePublicNpmjsReleaseGovernanceActionStatus
  reasonCode: RuntimePublicNpmjsReleaseGovernanceActionReasonCode
  eventId?: string
  sessionId?: string
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
  releasePublished: false
  npmFamilyUnlocked: false
}

export const RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_DECISION_SCHEMA_VERSION =
  '2026-06-07.runtime-public-npmjs-release-governance-decision.v0' as const

export type RuntimePublicNpmjsReleaseGovernanceDecisionStatus =
  | 'recorded'
  | 'duplicate'
  | 'blocked'
  | 'unavailable'
export type RuntimePublicNpmjsReleaseGovernanceDecisionBehavior = 'approve' | 'deny'

export type RuntimePublicNpmjsReleaseGovernanceDecisionReasonCode =
  | 'release_governance_decision_recorded'
  | 'release_governance_decision_duplicate'
  | 'missing_session'
  | 'missing_action_event'
  | 'source_action_not_public_npmjs_release_governance_request'
  | 'governance_decision_binding_mismatch'
  | 'main_authored_governance_decision_required'
  | 'governance_decision_expired'
  | 'governance_evidence_refs_required'
  | 'runtime_event_write_denied'

export interface RuntimePublicNpmjsReleaseGovernanceDecisionResult {
  schemaVersion: typeof RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_DECISION_SCHEMA_VERSION
  source: 'runtime-public-npmjs-release-governance-decision'
  ok: boolean
  status: RuntimePublicNpmjsReleaseGovernanceDecisionStatus
  reasonCode: RuntimePublicNpmjsReleaseGovernanceDecisionReasonCode
  behavior?: RuntimePublicNpmjsReleaseGovernanceDecisionBehavior
  actionEventId?: string
  sessionId?: string
  governanceDecisionRef?: string
  governanceDecisionEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
  releasePublished: false
  npmFamilyUnlocked: false
}

export const RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_ACTION_SCHEMA_VERSION =
  '2026-06-07.runtime-public-npmjs-revocation-operation-action.v0' as const

export type RuntimePublicNpmjsRevocationOperationActionStatus =
  | 'recorded'
  | 'duplicate'
  | 'blocked'
  | 'unavailable'

export type RuntimePublicNpmjsRevocationOperationActionReasonCode =
  | 'revocation_operation_action_recorded'
  | 'revocation_operation_action_duplicate'
  | 'missing_session'
  | 'missing_event'
  | 'unsupported_operation'
  | 'event_not_public_npmjs_release_governance'
  | 'runtime_event_write_denied'

export interface RuntimePublicNpmjsRevocationOperationActionResult {
  schemaVersion: typeof RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_ACTION_SCHEMA_VERSION
  source: 'runtime-public-npmjs-revocation-operation-action'
  ok: boolean
  status: RuntimePublicNpmjsRevocationOperationActionStatus
  reasonCode: RuntimePublicNpmjsRevocationOperationActionReasonCode
  operation?: RuntimePublicNpmjsRevocationOperation
  eventId?: string
  sessionId?: string
  actionRequestRef?: string
  actionEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
  releasePublished: false
  npmFamilyUnlocked: false
}

export const RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_DECISION_SCHEMA_VERSION =
  '2026-06-07.runtime-public-npmjs-revocation-operation-decision.v0' as const

export type RuntimePublicNpmjsRevocationOperationDecisionStatus =
  | 'recorded'
  | 'duplicate'
  | 'blocked'
  | 'unavailable'
export type RuntimePublicNpmjsRevocationOperationDecisionBehavior = 'approve' | 'deny'

export type RuntimePublicNpmjsRevocationOperationDecisionReasonCode =
  | 'revocation_operation_decision_recorded'
  | 'revocation_operation_decision_duplicate'
  | 'missing_session'
  | 'missing_action_event'
  | 'unsupported_operation'
  | 'source_action_not_public_npmjs_revocation_operation_request'
  | 'revocation_operation_decision_binding_mismatch'
  | 'main_authored_revocation_operation_decision_required'
  | 'revocation_operation_decision_expired'
  | 'revocation_operation_evidence_refs_required'
  | 'runtime_event_write_denied'

export interface RuntimePublicNpmjsRevocationOperationDecisionResult {
  schemaVersion: typeof RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_DECISION_SCHEMA_VERSION
  source: 'runtime-public-npmjs-revocation-operation-decision'
  ok: boolean
  status: RuntimePublicNpmjsRevocationOperationDecisionStatus
  reasonCode: RuntimePublicNpmjsRevocationOperationDecisionReasonCode
  operation?: RuntimePublicNpmjsRevocationOperation
  behavior?: RuntimePublicNpmjsRevocationOperationDecisionBehavior
  actionEventId?: string
  sessionId?: string
  operationDecisionRef?: string
  operationEvidenceRef?: string
  toolResultRef?: string
  accepted: RuntimeEvent[]
  duplicates: RuntimeEvent[]
  denied: RuntimeEventWriteDenied[]
  executed: false
  mainTreeMutated: false
  releasePublished: false
  npmFamilyUnlocked: false
}

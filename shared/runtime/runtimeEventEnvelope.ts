// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCommandExecutionEventFacts } from '../commands/runtimeCommandExecutionEventFacts'
import type { RuntimeCommandLifecycleFacts } from './runtimeCommandLifecycleFacts'
import type { HbsCommandApprovalEvidence } from '../permissions/commandApprovalEvidence'

export const RUNTIME_EVENT_DRAFT_SCHEMA_VERSION = '2026-06-01.runtime-event-draft.v1' as const

export type RuntimeEventDraftType =
  | 'runtime.capability.execution'
  | 'runtime.command.lifecycle'
  // Legacy ingestion only. New tool facts must use native tool_call/tool_result or runtime events.
  | 'hbs.text_tool.execution'
  | 'browser.workbench.action'
  | 'code.context.build'
  | 'architecture.drift.detect'
  | 'architecture.drift.report'

export type RuntimeEventDraftSource =
  | 'runtime-capability'
  | 'runtime-command'
  // Legacy ingestion only. This is not an active text-tool producer.
  | 'hbs-text-tool'
  | 'browser-workbench'
  | 'code-intelligence'
  | 'product-self-knowledge'
  | 'architecture-drift'
  | 'synthetic'
  | 'unknown'

export type RuntimeEventRefKind =
  | 'actor'
  | 'session'
  | 'turn'
  | 'scope'
  | 'action-intent'
  | 'host-tool-intent'
  | 'policy-decision'
  | 'tool-result'
  | 'recovery-policy'
  | 'capability'
  | 'object'
  | 'evidence'
  | 'artifact'
  | 'storage'

export interface RuntimeEventRef {
  kind: RuntimeEventRefKind
  id: string
  label?: string
  source?: string
  quality?: 'strong' | 'weak' | 'locator' | 'none'
}

export interface RuntimeEventDraftAttribution {
  source: RuntimeEventDraftSource
  capabilityId?: string
  capabilityName?: string
  capabilityKind?: string
  sourceRef?: {
    kind?: string
    id?: string
    name?: string
    source?: string
    scope?: string
  }
}

export interface RuntimeEventDraftFacts {
  status?: string
  sourceStatus?: string
  executed?: boolean
  retryable?: boolean
  userActionRequired?: boolean
  risk?: string
  idempotencyKey?: string
  reasonCode?: string
  confidence?: 'high' | 'medium' | 'low'
  commandExecution?: RuntimeCommandExecutionEventFacts
  commandLifecycle?: RuntimeCommandLifecycleFacts
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
}

export interface RuntimeEventDraft {
  schemaVersion: typeof RUNTIME_EVENT_DRAFT_SCHEMA_VERSION
  id: string
  type: RuntimeEventDraftType
  timestamp: string
  actorRef: string
  sessionId?: string
  turnId?: string
  scopeId?: string
  actionIntentRef?: string
  hostToolIntentRef?: string
  policyDecisionRef?: string
  toolResultRef?: string
  recoveryPolicyRef?: string
  objectRefs: RuntimeEventRef[]
  evidenceRefs: RuntimeEventRef[]
  artifactRefs: RuntimeEventRef[]
  storageRefs: RuntimeEventRef[]
  attribution: RuntimeEventDraftAttribution
  facts: RuntimeEventDraftFacts
}

export function projectRuntimeEventDraft(event: RuntimeEventDraft): RuntimeEventDraft {
  return {
    schemaVersion: event.schemaVersion,
    id: event.id,
    type: event.type,
    timestamp: event.timestamp,
    actorRef: event.actorRef,
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.scopeId ? { scopeId: event.scopeId } : {}),
    ...(event.actionIntentRef ? { actionIntentRef: event.actionIntentRef } : {}),
    ...(event.hostToolIntentRef ? { hostToolIntentRef: event.hostToolIntentRef } : {}),
    ...(event.policyDecisionRef ? { policyDecisionRef: event.policyDecisionRef } : {}),
    ...(event.toolResultRef ? { toolResultRef: event.toolResultRef } : {}),
    ...(event.recoveryPolicyRef ? { recoveryPolicyRef: event.recoveryPolicyRef } : {}),
    objectRefs: event.objectRefs,
    evidenceRefs: event.evidenceRefs,
    artifactRefs: event.artifactRefs,
    storageRefs: event.storageRefs,
    attribution: event.attribution,
    facts: event.facts,
  }
}

export function isRuntimeEventDraft(value: unknown): value is RuntimeEventDraft {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as RuntimeEventDraft).schemaVersion === RUNTIME_EVENT_DRAFT_SCHEMA_VERSION
    && typeof (value as RuntimeEventDraft).id === 'string'
    && typeof (value as RuntimeEventDraft).type === 'string'
}

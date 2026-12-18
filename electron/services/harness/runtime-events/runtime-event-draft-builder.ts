// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
} from '@shared/runtime/runtimeCapabilityExecution'
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraft,
  type RuntimeEventDraftAttribution,
  type RuntimeEventDraftFacts,
  type RuntimeEventDraftType,
  type RuntimeEventRef,
} from '@shared/runtime/runtimeEventEnvelope'
import type {
  RuntimeCapabilityRevisionRefContext,
  RuntimeCapabilityRevisionRefInput,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import {
  normalizeRuntimeCapabilityRevisionRefInput,
  resolveRuntimeCapabilityGuardRevisionContext,
} from '../runtime-control/runtime-capability-harness-adapter'
import {
  classifyRuntimeCapabilityActionKind,
} from '@shared/tools/runtimeCapabilityActionClassifier'
import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'
import type { RuntimeCommandExecutionEventFacts } from '@shared/commands/runtimeCommandExecutionEventFacts'
import type { HbsCommandApprovalEvidence } from '@shared/permissions/commandApprovalEvidence'

export interface CreateRuntimeToolResultEventDraftInput {
  type: RuntimeEventDraftType
  actorRef: string
  toolResult: RuntimeHarnessToolResult
  timestamp?: number | string | Date
  sessionId?: string
  turnId?: string
  scopeId?: string
  actionIntentRef?: string
  policyDecisionRef?: string
  objectRefs?: RuntimeEventRef[]
  evidenceRefs?: RuntimeEventRef[]
  artifactRefs?: RuntimeEventRef[]
  storageRefs?: RuntimeEventRef[]
  attribution?: Partial<RuntimeEventDraftAttribution>
  facts?: Partial<RuntimeEventDraftFacts>
}

export type RuntimeCapabilityEventDraftRequest = RuntimeCapabilityExecutionRequest & {
  recoveryGuard?: {
    actor?: string
    scopeId?: string | null
    turnId?: string | null
  } | null
}

export interface CreateRuntimeCapabilityExecutionEventDraftInput {
  request: RuntimeCapabilityEventDraftRequest
  toolResult: RuntimeHarnessToolResult
  commandExecution?: RuntimeCommandExecutionEventFacts
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
  revisionRef?: RuntimeCapabilityRevisionRefInput
  timestamp?: number | string | Date
}

export function createRuntimeToolResultEventDraft(
  input: CreateRuntimeToolResultEventDraftInput,
): RuntimeEventDraft {
  const recoveryPolicyRef = input.toolResult.recoveryPolicy?.code
    ? `recovery-policy:${input.toolResult.recoveryPolicy.code}`
    : undefined
  const actorRef = normalizeId(input.actorRef) ?? 'runtime-actor:unknown'
  return withoutUndefined({
    schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
    id: `runtime-event:${input.type}:${safeIdPart(input.toolResult.id)}`,
    type: input.type,
    timestamp: toIsoTimestamp(input.timestamp),
    actorRef,
    sessionId: normalizeId(input.sessionId),
    turnId: normalizeId(input.turnId),
    scopeId: normalizeId(input.scopeId),
    actionIntentRef: normalizeId(input.actionIntentRef),
    hostToolIntentRef: normalizeId(input.toolResult.hostToolIntentRef),
    policyDecisionRef: normalizeId(input.policyDecisionRef),
    toolResultRef: normalizeId(input.toolResult.id),
    recoveryPolicyRef,
    objectRefs: normalizeRuntimeEventRefs(input.objectRefs),
    evidenceRefs: normalizeRuntimeEventRefs(input.evidenceRefs),
    artifactRefs: normalizeRuntimeEventRefs(input.artifactRefs),
    storageRefs: normalizeRuntimeEventRefs(input.storageRefs),
    attribution: withoutUndefined({
      source: input.attribution?.source ?? input.toolResult.source,
      capabilityId: input.attribution?.capabilityId,
      capabilityName: input.attribution?.capabilityName,
      capabilityKind: input.attribution?.capabilityKind,
      sourceRef: normalizeAttributionSourceRef(input.attribution?.sourceRef),
    }),
    facts: withoutUndefined({
      status: input.toolResult.status,
      sourceStatus: input.toolResult.sourceStatus,
      executed: input.toolResult.executed,
      retryable: input.toolResult.retryable,
      userActionRequired: input.toolResult.userActionRequired,
      idempotencyKey: input.toolResult.idempotencyKey,
      ...input.facts,
    }),
  })
}

export function createRuntimeCapabilityExecutionEventDraft(
  input: CreateRuntimeCapabilityExecutionEventDraftInput,
): RuntimeEventDraft {
  const request = input.request
  const revisionContext = resolveRuntimeCapabilityGuardRevisionContext(request, { revisionRef: input.revisionRef })
  const actionKind = classifyRuntimeCapabilityActionKind(request.capability)
  const actor = normalizeId(request.recoveryGuard?.actor)
  const scopeId = normalizeId(request.recoveryGuard?.scopeId) ?? normalizeId(request.recoveryGuard?.turnId)

  return createRuntimeToolResultEventDraft({
    type: 'runtime.capability.execution',
    actorRef: actor ? `runtime-actor:${actor}` : 'runtime-actor:unknown',
    sessionId: request.sessionId,
    turnId: normalizeId(request.recoveryGuard?.turnId),
    scopeId,
    actionIntentRef: `synthetic-action-intent:${actionKind}:${safeIdPart(request.capability.name)}`,
    ...(input.approvalEvidence
      ? {
          policyDecisionRef:
            `approval-decision:${input.approvalEvidence.decisionDigest.slice('sha256:'.length)}`,
        }
      : {}),
    toolResult: input.toolResult,
    timestamp: input.timestamp,
    objectRefs: [
      {
        kind: 'capability',
        id: request.capability.id,
        label: request.capability.name,
        source: request.capability.sourceRef.source ?? request.capability.sourceRef.kind,
      },
      ...runtimeRevisionObjectRefs(revisionContext),
    ],
    attribution: {
      source: 'runtime-capability',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      capabilityKind: request.capability.kind,
      sourceRef: request.capability.sourceRef,
    },
    facts: {
      risk: request.capability.risk,
      commandExecution: input.commandExecution,
      approvalEvidence: input.approvalEvidence,
    },
  })
}

function runtimeRevisionObjectRefs(
  input: RuntimeCapabilityRevisionRefContext | RuntimeCapabilityRevisionRefInput,
): RuntimeEventRef[] {
  const context = normalizeRuntimeCapabilityRevisionRefInput(input)
  if (!context.revisionRef) return []
  return [{
    kind: 'object',
    id: context.revisionRef,
    label: context.source,
    source: context.source,
    quality: context.quality,
  }]
}

function normalizeRuntimeEventRefs(input: readonly RuntimeEventRef[] | undefined): RuntimeEventRef[] {
  if (!Array.isArray(input)) return []
  return input
    .map((ref) => ({
      kind: ref.kind,
      id: normalizeId(ref.id) ?? '',
      ...(ref.label ? { label: ref.label } : {}),
      ...(ref.source ? { source: ref.source } : {}),
      ...(ref.quality ? { quality: ref.quality } : {}),
    }))
    .filter((ref) => ref.id.length > 0)
}

function normalizeAttributionSourceRef(
  input: RuntimeEventDraftAttribution['sourceRef'] | undefined,
): RuntimeEventDraftAttribution['sourceRef'] | undefined {
  if (!input) return undefined
  return withoutUndefined({
    kind: normalizeId(input.kind),
    id: normalizeId(input.id),
    name: normalizeId(input.name),
    source: normalizeId(input.source),
    scope: normalizeId(input.scope),
  })
}

function toIsoTimestamp(value?: number | string | Date): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

function normalizeId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function safeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '') || 'event'
}

function withoutUndefined<T extends Record<string, unknown>>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T
}

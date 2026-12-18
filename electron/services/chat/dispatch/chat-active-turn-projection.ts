// SPDX-License-Identifier: MPL-2.0
/** Main-only projection of one admitted assistant turn for durable terminal settlement. */

import { mergeToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import type { ChatMessageToolCall } from '../../ai/types'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import type { ProviderHistorySegment } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimeCapabilityDiagnosticOrderAnchor } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import { normalizeProviderUsageMetadata, type ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import { normalizeProviderActivity, type ProviderActivity } from '@shared/providers/providerActivity'

import { captureSamplingBoundary, restoreSamplingBoundary } from '@shared/chat/samplingAttemptProjection'
import type { SamplingAttemptSignal } from '@shared/chat/workbenchMessageProtocol'

export interface AdmittedChatTurnProjection {
  assistantMessageId?: string
  activatedAt?: number
  streamStartedAt?: number
  providerStreamStarted: boolean
  terminalPersistenceEligible: boolean
  backendType?: string | null
  modelId?: string | null
  modelLabel?: string | null
  providerLabel?: string | null
  attemptBoundary?: { modelTurn: number; attempt: number; snapshot: ReturnType<typeof captureSamplingBoundary<ProviderHistorySegment>> }
  responseText: string
  thinkingText: string
  /** Request accounting belongs to the admitted turn, across all steering segments. */
  providerUsage?: ProviderUsageMetadata
  /** Display and context observations belong to the current segment. */
  metadata?: Record<string, unknown>
  finishReason?: string
  toolCalls: ChatMessageToolCall[]
  segments: ProviderHistorySegment[]
  runtimeCapabilityDiagnosticOrdinal: number
}

export function projectSamplingAttempt(projection: AdmittedChatTurnProjection, signal: SamplingAttemptSignal): void {
  if (signal.type === 'attempt_started') {
    projection.attemptBoundary = { ...signal, snapshot: captureSamplingBoundary(
      projection.responseText, projection.thinkingText, projection.segments, projection.toolCalls,
    ) }
    return
  }
  const boundary = projection.attemptBoundary
  if (!boundary || boundary.modelTurn !== signal.modelTurn || boundary.attempt !== signal.attempt) return
  const restored = restoreSamplingBoundary(boundary.snapshot, projection.segments, projection.toolCalls, signal.modelTurn)
  projection.responseText = restored.content
  projection.thinkingText = restored.thinking ?? ''
  projection.toolCalls = restored.toolCalls
  projection.segments = restored.segments
  projection.attemptBoundary = undefined
}

export function appendAdmittedChatTurnProviderActivity(
  projection: AdmittedChatTurnProjection | undefined,
  activity: ProviderActivity,
): void {
  if (!projection) return
  const existing = Array.isArray(projection.metadata?.providerActivities)
    ? projection.metadata.providerActivities.flatMap((item) => {
        if (item && typeof item === 'object' && (item as { schemaVersion?: unknown }).schemaVersion === 1) {
          return [item as ProviderActivity]
        }
        const normalized = normalizeProviderActivity(item)
        return normalized ? [normalized] : []
      })
    : []
  const activities = new Map(existing.map((item) => [item.id, item]))
  activities.set(activity.id, activity)
  projection.metadata = { ...projection.metadata, providerActivities: [...activities.values()] }
  if (!projection.segments.some((segment) => segment.type === 'provider_activity' && segment.activityId === activity.id)) {
    projection.segments.push({ type: 'provider_activity', activityId: activity.id })
  }
}

/** Main-resolved route identity shared by Renderer events and durable Core metadata. */
export interface AdmittedChatTurnCanonicalRouteIdentity {
  readonly backendType: ExecutionRoute['backendType']
  readonly modelId: string | null
  readonly modelLabel: string | null
  readonly providerLabel: string
}

export function createAdmittedChatTurnProjection(
  assistantMessageId?: string,
): AdmittedChatTurnProjection {
  return {
    ...(assistantMessageId ? { assistantMessageId } : {}),
    providerStreamStarted: false,
    terminalPersistenceEligible: false,
    responseText: '',
    thinkingText: '',
    toolCalls: [],
    segments: [],
    runtimeCapabilityDiagnosticOrdinal: 0,
  }
}

/** Earlier output is now canonical before a supplemental user message. */
export function resetAdmittedChatTurnSegment(projection: AdmittedChatTurnProjection | undefined): void {
  if (!projection) return
  projection.responseText = ''
  projection.thinkingText = ''
  projection.toolCalls = []
  projection.segments = []
  projection.runtimeCapabilityDiagnosticOrdinal = 0
  projection.streamStartedAt = undefined
  projection.finishReason = undefined
  projection.attemptBoundary = undefined
  projection.metadata = undefined
}

export function activateAdmittedChatTurnProjection(
  projection: AdmittedChatTurnProjection | undefined,
): void {
  if (!projection) return
  if (projection.activatedAt === undefined) projection.activatedAt = Date.now()
  if (projection.assistantMessageId) projection.terminalPersistenceEligible = true
}

export function bindAdmittedChatTurnCanonicalRoute(
  projection: AdmittedChatTurnProjection | undefined,
  route: ExecutionRoute,
  resolvedDirectModelId?: string,
  resolvedDirectProviderLabel?: string,
): Readonly<AdmittedChatTurnCanonicalRouteIdentity> {
  const modelId = route.kind === 'direct_model'
    ? resolvedDirectModelId ?? route.modelId
    : route.modelId
  const canonicalRoute = Object.freeze({
    backendType: route.backendType,
    modelId: modelId ?? null,
    modelLabel: modelId ?? null,
    providerLabel: route.kind === 'direct_model'
      ? resolvedDirectProviderLabel?.trim() || route.providerId
      : route.runtimeId,
  })
  if (projection?.assistantMessageId) {
    projection.backendType = canonicalRoute.backendType
    projection.modelId = canonicalRoute.modelId
    projection.modelLabel = canonicalRoute.modelLabel
    projection.providerLabel = canonicalRoute.providerLabel
  }
  return canonicalRoute
}

export function resolveAdmittedChatTurnTimestamp(
  projection: AdmittedChatTurnProjection,
): number {
  return projection.streamStartedAt ?? projection.activatedAt ?? Date.now()
}

export function resolveRuntimeCapabilityDiagnosticAttachmentTarget(
  projection: AdmittedChatTurnProjection | undefined,
  continuationMessageId: string | null | undefined,
): string | undefined {
  const admittedId = projection?.assistantMessageId?.trim()
  if (admittedId) return admittedId
  const continuationId = continuationMessageId?.trim()
  return continuationId || undefined
}

export function claimRuntimeCapabilityDiagnosticOrderAnchor(
  projection: AdmittedChatTurnProjection | undefined,
): RuntimeCapabilityDiagnosticOrderAnchor | undefined {
  if (!projection) return undefined
  const ordinal = projection.runtimeCapabilityDiagnosticOrdinal
  projection.runtimeCapabilityDiagnosticOrdinal += 1
  const lastSegment = projection.segments.at(-1)
  if (lastSegment?.type === 'text') {
    return {
      segmentIndex: projection.segments.length - 1,
      textOffset: lastSegment.content.length,
      ordinal,
    }
  }
  return {
    segmentIndex: projection.segments.length,
    ordinal,
  }
}

export function markAdmittedChatTurnStreamStarted(
  projection: AdmittedChatTurnProjection | undefined,
): void {
  if (!projection) return
  projection.providerStreamStarted = true
  if (projection.streamStartedAt === undefined) {
    projection.streamStartedAt = Date.now()
  }
}

export function appendAdmittedChatTurnText(
  projection: AdmittedChatTurnProjection | undefined,
  responseText: string,
  content: string,
): void {
  if (!projection || !content) return
  projection.responseText = responseText
  const last = projection.segments.at(-1)
  if (last?.type === 'text') {
    last.content += content
    return
  }
  projection.segments.push({ type: 'text', content })
}

export function appendAdmittedChatTurnThinking(
  projection: AdmittedChatTurnProjection | undefined,
  content: string,
): void {
  if (projection && content) projection.thinkingText += content
}

export function appendAdmittedChatTurnToolCall(
  projection: AdmittedChatTurnProjection | undefined,
  toolCall: ChatMessageToolCall,
): void {
  if (
    !projection
    || projection.toolCalls.some((candidate) => (
      candidate.id === toolCall.id
      && sameProviderToolCallReference(
        candidate.providerToolCallRef,
        toolCall.providerToolCallRef,
      )
    ))
  ) return
  projection.toolCalls.push(toolCall)
  projection.segments.push({
    type: 'tool',
    toolCallId: toolCall.id,
    ...(toolCall.providerToolCallRef
      ? { providerToolCallRef: toolCall.providerToolCallRef }
      : {}),
  })
}

export function updateAdmittedChatTurnToolDisplay(
  projection: AdmittedChatTurnProjection | undefined,
  callId: string,
  providerToolCallRef: ProviderToolCallReference | undefined,
  update: (displayJson: string | undefined) => string,
): void {
  const tool = projection?.toolCalls.find(call => call.id === callId && sameProviderToolCallReference(call.providerToolCallRef, providerToolCallRef))
  if (tool && (tool.status === 'pending' || tool.status === 'running')) tool.displayJson = update(tool.displayJson)
}

export function settleAdmittedChatTurnToolCall(
  projection: AdmittedChatTurnProjection | undefined,
  callId: string,
  providerToolCallRef: ProviderToolCallReference | undefined,
  settlement: Pick<ChatMessageToolCall, 'status'>
    & Partial<Pick<ChatMessageToolCall, 'result' | 'displayJson' | 'executionProvenance' | 'providerName'>>,
): void {
  if (!projection) return
  const index = projection.toolCalls.findIndex((toolCall) => (
    toolCall.id === callId
    && sameProviderToolCallReference(toolCall.providerToolCallRef, providerToolCallRef)
  ))
  if (index < 0) return
  projection.toolCalls[index] = {
    ...projection.toolCalls[index],
    ...settlement,
    ...(settlement.displayJson ? { displayJson: mergeToolCallDisplayJson(projection.toolCalls[index]?.displayJson, settlement.displayJson) } : {}),
  }
}

export function mergeAdmittedChatTurnMetadata(
  projection: AdmittedChatTurnProjection | undefined,
  metadata: Record<string, unknown> | undefined,
): void {
  if (!projection || !metadata) return
  const merged = mergeProviderMessageMetadata(readAdmittedChatTurnMetadata(projection), metadata)
  const { providerUsage, ...segmentMetadata } = merged ?? {}
  projection.providerUsage = normalizeProviderUsageMetadata(providerUsage)
  projection.metadata = Object.keys(segmentMetadata).length ? segmentMetadata : undefined
}

export function readAdmittedChatTurnMetadata(
  projection: AdmittedChatTurnProjection | undefined,
): Record<string, unknown> | undefined {
  if (!projection?.providerUsage) return projection?.metadata
  return { ...projection.metadata, providerUsage: projection.providerUsage }
}

export function setAdmittedChatTurnFinishReason(
  projection: AdmittedChatTurnProjection | undefined,
  finishReason: string | undefined,
): void {
  const normalized = finishReason?.trim().slice(0, 128)
  if (!projection || !normalized) return
  projection.finishReason = normalized
}

function sameProviderToolCallReference(
  left: ProviderToolCallReference | undefined,
  right: ProviderToolCallReference | undefined,
): boolean {
  if (!left || !right) return left === right
  return left.schemaVersion === right.schemaVersion
    && left.authority === right.authority
    && left.protocol === right.protocol
    && left.transcriptKey === right.transcriptKey
    && left.turnSequence === right.turnSequence
    && left.toolCallId === right.toolCallId
}

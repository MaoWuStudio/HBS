// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderTurnEventKind,
  ProviderTurnSettlementEvent,
  ProviderTurnSettlementProjection,
  ProviderTurnToolFactAuthority,
} from '@shared/providers/providerTurnSettlementContract'
import {
  PROVIDER_TURN_SETTLEMENT_PROJECTION_SCHEMA_VERSION,
  getProviderTurnToolFactPolicy,
} from './provider-turn-settlement-contract'
import { hashText } from '@shared/prompts/prompt-envelope/hash'
import type { ChatChunk } from './types'

function createEvent(input: {
  kind: ProviderTurnEventKind
  sourceChunkType: ChatChunk['type']
  toolFactAuthority: ProviderTurnToolFactAuthority
  textLength?: number
  contentHash?: string
  providerCallId?: string
  toolName?: string
  runtimeStatus?: string
  finishReason?: ProviderTurnSettlementEvent['finishReason']
  errorCode?: string
  httpStatus?: number
}): ProviderTurnSettlementEvent {
  const policy = getProviderTurnToolFactPolicy(input.toolFactAuthority)
  return {
    kind: input.kind,
    sourceChunkType: input.sourceChunkType,
    toolFactAuthority: input.toolFactAuthority,
    canCreateHbsToolFact: policy.canCreateHbsToolFact,
    ...(typeof input.textLength === 'number' ? { textLength: input.textLength } : {}),
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    ...(input.providerCallId ? { providerCallId: input.providerCallId } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.runtimeStatus ? { runtimeStatus: input.runtimeStatus } : {}),
    ...(input.finishReason ? { finishReason: input.finishReason } : {}),
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(typeof input.httpStatus === 'number' ? { httpStatus: input.httpStatus } : {}),
  }
}

function runtimeCapabilityToolName(chunk: Extract<ChatChunk, { type: 'runtime_capability_execution' }>) {
  return chunk.result.capabilityName || chunk.request.capability.name
}

export function projectProviderTurnSettlementEvent(chunk: ChatChunk): ProviderTurnSettlementEvent {
  switch (chunk.type) {
    case 'text':
      return createEvent({
        kind: 'text',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'none',
        textLength: chunk.content.length,
        contentHash: hashText(chunk.content),
      })
    case 'thinking':
      return createEvent({
        kind: 'reasoning',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'none',
        textLength: chunk.content.length,
        contentHash: hashText(chunk.content),
      })
    case 'attempt_started':
    case 'attempt_reset':
    case 'metadata':
    case 'tool_call_delta':
    case 'tool_progress':
      return createEvent({
        kind: 'diagnostic',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'none',
      })
    case 'provider_activity':
      return createEvent({
        kind: 'provider-native-tool-activity', sourceChunkType: chunk.type,
        toolFactAuthority: 'external-provider-claim', providerCallId: chunk.providerActivity.id,
        toolName: chunk.providerActivity.tool, runtimeStatus: chunk.providerActivity.status,
      })
    case 'tool_call':
      return createEvent({
        kind: 'provider-tool-call',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'external-provider-claim',
        providerCallId: chunk.callId,
        toolName: chunk.toolName,
      })
    case 'tool_result':
      return createEvent({
        kind: 'provider-tool-result',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'external-provider-claim',
        providerCallId: chunk.callId,
      })
    case 'runtime_capability_execution':
      return createEvent({
        kind: 'runtime-capability-execution',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'hbs-typed-runtime',
        toolName: runtimeCapabilityToolName(chunk),
        runtimeStatus: chunk.result.status,
      })
    case 'done':
      return createEvent({
        kind: 'diagnostic',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'none',
        finishReason: chunk.finishReason ?? 'stop',
        ...(chunk.outcome === undefined ? {} : { runtimeStatus: chunk.outcome.status }),
      })
    case 'error':
      return createEvent({
        kind: 'error',
        sourceChunkType: chunk.type,
        toolFactAuthority: 'none',
        finishReason: 'error',
        errorCode: chunk.code,
        httpStatus: chunk.status,
      })
    default: {
      const _exhaustive: never = chunk
      return _exhaustive
    }
  }
}

export function projectProviderTurnSettlementFromChunks(
  chunks: readonly ChatChunk[],
): ProviderTurnSettlementProjection {
  return projectProviderTurnSettlementFromEvents(chunks.map(projectProviderTurnSettlementEvent))
}

export function projectProviderTurnSettlementFromEvents(
  inputEvents: readonly ProviderTurnSettlementEvent[],
): ProviderTurnSettlementProjection {
  const events: ProviderTurnSettlementEvent[] = []
  let boundary = 0
  for (const event of inputEvents) {
    if (event.sourceChunkType === 'attempt_reset') {
      const settled = events.slice(boundary).filter(item => item.kind === 'provider-tool-result'
        || item.kind === 'runtime-capability-execution' || item.kind === 'usage')
      events.splice(boundary, events.length - boundary, ...settled)
    }
    events.push({ ...event })
    if (event.sourceChunkType === 'attempt_started') boundary = events.length
  }
  const hasHbsToolFacts = events.some((event) =>
    getProviderTurnToolFactPolicy(event.toolFactAuthority).canCreateHbsToolFact)
  const hasExternalProviderClaims = events.some((event) => event.toolFactAuthority === 'external-provider-claim')
  const hasError = events.some((event) => event.kind === 'error')
  const providerToolCallIds = new Set(
    events
      .filter((event) => event.kind === 'provider-tool-call' && event.toolFactAuthority === 'external-provider-claim')
      .map((event) => event.providerCallId)
      .filter((value): value is string => Boolean(value)),
  )
  for (const event of events) {
    if (
      event.kind === 'provider-tool-result'
      && event.toolFactAuthority === 'external-provider-claim'
      && event.providerCallId
    ) {
      providerToolCallIds.delete(event.providerCallId)
    }
  }
  const hasDone = events.some((event) => event.sourceChunkType === 'done')
  const requiresToolFollowup = providerToolCallIds.size > 0
  const doneFinishReason = [...events]
    .reverse()
    .find((event) => event.sourceChunkType === 'done' && event.finishReason)
    ?.finishReason
  const terminalCancelled = doneFinishReason === 'cancelled'
  const incomplete = events.some((event) => event.sourceChunkType === 'done' && event.runtimeStatus === 'incomplete')
  const finishReason = hasError
    ? 'error'
    : terminalCancelled
      ? 'cancelled'
      : requiresToolFollowup
        ? 'tool_calls'
        : doneFinishReason ?? (hasDone ? 'stop' : 'unknown')
  const continuationState = hasError
    ? 'failed'
    : incomplete
      ? 'incomplete'
    : terminalCancelled
      ? 'cancelled'
      : requiresToolFollowup
        ? 'requires-tool-followup'
        : finishReason === 'length' || finishReason === 'end_turn_false'
          ? 'requires-provider-followup'
          : hasDone && finishReason === 'stop'
              ? 'complete'
              : 'unknown'

  return {
    schemaVersion: PROVIDER_TURN_SETTLEMENT_PROJECTION_SCHEMA_VERSION,
    source: 'provider-turn-settlement',
    events,
    settlement: {
      finishReason,
      continuationState,
      hasHbsToolFacts,
      hasExternalProviderClaims,
    },
  }
}

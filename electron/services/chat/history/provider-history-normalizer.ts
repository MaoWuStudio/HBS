// SPDX-License-Identifier: MPL-2.0
import {
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from '@shared/providers/providerToolCallReference'
import type { ChatMessage, ChatMessageToolCall } from '../../ai/types'

export type DispatchHistoryToolCall = {
  id?: unknown
  name?: unknown
  arguments?: unknown
  argumentsJson?: unknown
  status?: unknown
  result?: unknown
  executionProvenance?: unknown
  providerName?: unknown
  providerToolCallRef?: unknown
  parentCallId?: unknown
}

export type DispatchHistorySegment = {
  type?: unknown
  content?: unknown
  toolCallId?: unknown
  providerToolCallRef?: unknown
}

export function normalizeProviderHistoryToolCalls(
  role: string,
  toolCalls: DispatchHistoryToolCall[] | undefined,
): ChatMessageToolCall[] | undefined {
  if (role !== 'assistant' || !Array.isArray(toolCalls)) return undefined
  const candidates = toolCalls.map((toolCall) => {
    if (toolCall.parentCallId !== undefined) return null
    const id = typeof toolCall.id === 'string' ? toolCall.id.trim() : ''
    const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : ''
    const status = toolCall.status === 'completed' || toolCall.status === 'failed'
      ? toolCall.status
      : null
    if (!id || !name || !status) return null
    const argumentsValue = toolCall.arguments
    if (!(argumentsValue === null && typeof toolCall.argumentsJson === 'string')
        && !(argumentsValue && typeof argumentsValue === 'object' && !Array.isArray(argumentsValue))) return null
    const executionProvenance = toolCall.executionProvenance === 'provider_observed'
      ? toolCall.executionProvenance
      : undefined
    const providerName = executionProvenance && typeof toolCall.providerName === 'string'
      ? toolCall.providerName.trim().slice(0, 128) || undefined
      : undefined
    const referenceValidation = validateProviderToolCallReference(
      toolCall.providerToolCallRef,
      {
        fieldPresent: Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
        toolCallId: id,
      },
    )
    if (referenceValidation.status === 'invalid') return null
    const providerToolCallRef = referenceValidation.status === 'valid'
      ? referenceValidation.reference
      : undefined
    return {
      id,
      name,
      arguments: argumentsValue as Record<string, unknown> | null,
      ...(typeof toolCall.argumentsJson === 'string' ? { argumentsJson: toolCall.argumentsJson } : {}),
      status: status as ChatMessageToolCall['status'],
      ...(typeof toolCall.result === 'string' ? { result: toolCall.result } : {}),
      ...(executionProvenance ? { executionProvenance } : {}),
      ...(providerName ? { providerName } : {}),
      ...(providerToolCallRef ? { providerToolCallRef } : {}),
    }
  }).filter((toolCall): toolCall is ChatMessageToolCall => Boolean(toolCall))
  const identityCounts = new Map<string, number>()
  for (const toolCall of candidates) {
    const identity = providerToolCallIdentityKey(toolCall.id, toolCall.providerToolCallRef)
    identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1)
  }
  const normalized = candidates.filter((toolCall) => (
    identityCounts.get(providerToolCallIdentityKey(
      toolCall.id,
      toolCall.providerToolCallRef,
    )) === 1
  ))
  return normalized.length > 0 ? normalized : undefined
}

export function normalizeProviderHistorySegments(
  role: string,
  segments: DispatchHistorySegment[] | undefined,
  toolCalls: readonly ChatMessageToolCall[],
): ChatMessage['segments'] {
  if (role !== 'assistant' || !Array.isArray(segments)) {
    return undefined
  }
  const normalized: NonNullable<ChatMessage['segments']> = []
  for (const segment of segments) {
    if (segment.type === 'text' && typeof segment.content === 'string') {
      normalized.push({ type: 'text', content: segment.content })
    } else if (
      segment.type === 'tool'
      && typeof segment.toolCallId === 'string'
    ) {
      const referenceValidation = validateProviderToolCallReference(
        segment.providerToolCallRef,
        {
          fieldPresent: Object.prototype.hasOwnProperty.call(segment, 'providerToolCallRef'),
          toolCallId: segment.toolCallId,
        },
      )
      if (referenceValidation.status === 'invalid') continue
      const providerToolCallRef = referenceValidation.status === 'valid'
        ? referenceValidation.reference
        : undefined
      const candidates = toolCalls.filter((toolCall) => toolCall.id === segment.toolCallId)
      const matchedToolCall = providerToolCallRef
        ? candidates.find((toolCall) => (
            providerToolCallIdentityKey(toolCall.id, toolCall.providerToolCallRef)
              === providerToolCallIdentityKey(segment.toolCallId as string, providerToolCallRef)
          ))
        : candidates.length === 1 ? candidates[0] : undefined
      if (!matchedToolCall) continue
      normalized.push({
        type: 'tool',
        toolCallId: segment.toolCallId,
        ...(matchedToolCall.providerToolCallRef
          ? { providerToolCallRef: matchedToolCall.providerToolCallRef }
          : {}),
      })
    }
  }
  return normalized.some((segment) => segment.type === 'tool') ? normalized : undefined
}

// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import {
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from '@shared/providers/providerToolCallReference'

interface ProviderToolCallIdentityCandidate {
  readonly id: string
  readonly providerToolCallRef?: unknown
}

const PROVIDER_TOOL_CALL_INDEX_THRESHOLD = 32
const providerToolCallIndexes = new WeakMap<
  readonly ChatMessage[],
  ReadonlyMap<string, ChatMessage | null>
>()

function validateProviderToolCallIdentity(
  toolCall: Readonly<ProviderToolCallIdentityCandidate>,
): {
  readonly identity: string
  readonly providerToolCallRef?: NonNullable<ChatMessage['toolCalls']>[number]['providerToolCallRef']
} | null {
  const validation = validateProviderToolCallReference(
    toolCall.providerToolCallRef,
    {
      fieldPresent: Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
      toolCallId: toolCall.id,
    },
  )
  if (validation.status === 'invalid') return null
  const providerToolCallRef = validation.status === 'valid'
    ? validation.reference
    : undefined
  return {
    identity: providerToolCallIdentityKey(toolCall.id, providerToolCallRef),
    ...(providerToolCallRef ? { providerToolCallRef } : {}),
  }
}

export function indexUniqueProviderToolCalls<
  TToolCall extends ProviderToolCallIdentityCandidate,
>(toolCalls: readonly TToolCall[]): Map<string, TToolCall> {
  const byIdentity = new Map<string, TToolCall>()
  const ambiguousIdentities = new Set<string>()
  for (const toolCall of toolCalls) {
    const validated = validateProviderToolCallIdentity(toolCall)
    if (!validated) continue
    const { identity } = validated
    const normalizedToolCall = validated.providerToolCallRef
      ? { ...toolCall, providerToolCallRef: validated.providerToolCallRef }
      : toolCall
    if (byIdentity.has(identity) || ambiguousIdentities.has(identity)) {
      byIdentity.delete(identity)
      ambiguousIdentities.add(identity)
    } else {
      byIdentity.set(identity, normalizedToolCall)
    }
  }
  return byIdentity
}

function buildProviderToolCallMessageIndex(
  messages: readonly ChatMessage[],
): ReadonlyMap<string, ChatMessage | null> {
  const byIdentity = new Map<string, ChatMessage | null>()
  for (const message of messages) {
    for (const toolCall of message.toolCalls ?? []) {
      const validated = validateProviderToolCallIdentity(toolCall)
      if (!validated) continue
      const existing = byIdentity.get(validated.identity)
      if (existing !== undefined || byIdentity.has(validated.identity)) {
        byIdentity.set(validated.identity, null)
      } else {
        byIdentity.set(validated.identity, message)
      }
    }
  }
  return byIdentity
}

function findProviderToolCallMessage(
  messages: readonly ChatMessage[],
  targetIdentity: string,
): ChatMessage | null | undefined {
  if (messages.length >= PROVIDER_TOOL_CALL_INDEX_THRESHOLD) {
    let index = providerToolCallIndexes.get(messages)
    if (!index) {
      index = buildProviderToolCallMessageIndex(messages)
      providerToolCallIndexes.set(messages, index)
    }
    return index.get(targetIdentity)
  }

  let located: ChatMessage | undefined
  for (const message of messages) {
    for (const toolCall of message.toolCalls ?? []) {
      if (validateProviderToolCallIdentity(toolCall)?.identity !== targetIdentity) continue
      if (located) return null
      located = message
    }
  }
  return located
}

export function findUniqueProviderToolCallLocation(
  sessions: readonly {
    sessionId: string
    messages: readonly ChatMessage[]
  }[],
  callId: string,
  providerToolCallRef?: unknown,
  providerToolCallRefPresent = providerToolCallRef !== undefined,
): { sessionId: string; message: ChatMessage } | null {
  const targetValidation = validateProviderToolCallReference(
    providerToolCallRef,
    {
      fieldPresent: providerToolCallRefPresent,
      toolCallId: callId,
    },
  )
  if (targetValidation.status === 'invalid') return null
  const targetIdentity = providerToolCallIdentityKey(
    callId,
    targetValidation.status === 'valid' ? targetValidation.reference : undefined,
  )
  let located: { sessionId: string; message: ChatMessage } | null = null
  for (const session of sessions) {
    const message = findProviderToolCallMessage(session.messages, targetIdentity)
    if (message === null) return null
    if (!message) continue
    if (located) return null
    located = { sessionId: session.sessionId, message }
  }
  return located
}

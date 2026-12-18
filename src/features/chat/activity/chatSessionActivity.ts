// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'

const inFlightAssistantActivityByMessageArray = new WeakMap<ChatMessage[], boolean>()

function isInFlightToolCall(toolCall: ToolCall, messageComplete: boolean) {
  return toolCall.status === 'running' || (!messageComplete && toolCall.status === 'pending')
}

function readStatus(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function hasRunningRuntimeActivity(meta: Record<string, unknown> | undefined) {
  const runtimeActivity = meta?.runtimeActivity
  if (!runtimeActivity || typeof runtimeActivity !== 'object') {
    return false
  }
  return readStatus((runtimeActivity as { status?: unknown }).status) === 'running'
}

export function isAssistantActivityInFlight(message: ChatMessage) {
  if (message.role !== 'assistant') {
    return false
  }
  if (message.isComplete === false) {
    return true
  }
  if (message.toolCalls?.some((toolCall) => isInFlightToolCall(toolCall, message.isComplete === true))) {
    return true
  }
  return message.isComplete !== true && hasRunningRuntimeActivity(message.meta)
}

export function hasInFlightAssistantActivity(messages: ChatMessage[]) {
  const cached = inFlightAssistantActivityByMessageArray.get(messages)
  if (cached !== undefined) {
    return cached
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isAssistantActivityInFlight(messages[index])) {
      inFlightAssistantActivityByMessageArray.set(messages, true)
      return true
    }
  }
  inFlightAssistantActivityByMessageArray.set(messages, false)
  return false
}

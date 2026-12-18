// SPDX-License-Identifier: MPL-2.0
import { createContext } from 'react'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { getCapturedConversationContextFromMessage } from '../context/conversationContext'

export const ChatReferenceWorkspaceContext = createContext<string | undefined>(undefined)

/** Bind relative references to the workspace captured with their user turn. */
export function collectMessageReferenceWorkspaces(messages: readonly ChatMessage[]): Map<string, string | undefined> {
  const result = new Map<string, string | undefined>()
  let workspacePath: string | undefined
  for (const message of messages) {
    const captured = getCapturedConversationContextFromMessage(message)?.workspace?.path
    if (message.role === 'user') workspacePath = captured
    result.set(message.id, captured ?? workspacePath)
  }
  return result
}

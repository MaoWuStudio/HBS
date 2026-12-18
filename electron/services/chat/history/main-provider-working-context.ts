// SPDX-License-Identifier: MPL-2.0
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import type { ChatMessage } from '../../ai/types'
import type { ChatMessage as AccountingChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import {
  loadMainProviderVisibleHistoryFromDatabase,
  loadMainProviderWorkingHistoryFromDatabase,
  type MainProviderHistoryLoadResult,
} from './main-provider-history'
import {
  normalizeProviderHistorySegments,
  normalizeProviderHistoryToolCalls,
} from './provider-history-normalizer'

export type MainProviderPendingCurrentUser = Readonly<{
  messageId: string
  images: readonly RuntimePromptImage[]
}>

export function loadMainProviderDispatchWorkingContext(input: {
  params: DispatchChatParams
  projectionKey?: string
  allowAutomaticReplacement: boolean
  consumePersistedReplacement: boolean
  coreDispatchWindow?: boolean
  pendingCurrentUser?: MainProviderPendingCurrentUser
}): {
  providerHistory: MainProviderHistoryLoadResult
  messages: ChatMessage[]
  accountingMessages: AccountingChatMessage[]
  messageRefs: MainProviderHistoryLoadResult['messageRefs']
  currentUserImages: RuntimePromptImage[]
} {
  const pendingCurrentUserMessageId = input.pendingCurrentUser?.messageId.trim()
  if (input.pendingCurrentUser && !pendingCurrentUserMessageId) {
    throw new Error('Cannot dispatch Provider turn: pending current user has no message identity.')
  }
  const paramsCurrentUserMessageId = !input.params.continuation
    ? input.params.userMessageId?.trim()
    : undefined
  if (
    pendingCurrentUserMessageId
    && paramsCurrentUserMessageId
    && pendingCurrentUserMessageId !== paramsCurrentUserMessageId
  ) {
    throw new Error(
      `Cannot dispatch Provider turn: pending current user "${pendingCurrentUserMessageId}" does not match request user "${paramsCurrentUserMessageId}".`,
    )
  }
  const historyInput = input.pendingCurrentUser && pendingCurrentUserMessageId
    ? {
        ...input.params,
        userMessageId: pendingCurrentUserMessageId,
        pendingCurrentUser: true as const,
      }
    : input.params
  const providerHistory = input.projectionKey
    ? loadMainProviderWorkingHistoryFromDatabase({
        ...historyInput,
        projectionKey: input.projectionKey,
        allowAutomaticReplacement: input.allowAutomaticReplacement,
        consumePersistedReplacement: input.consumePersistedReplacement,
      })
    : input.coreDispatchWindow
      ? loadMainProviderVisibleHistoryFromDatabase(historyInput, true)
      : loadMainProviderVisibleHistoryFromDatabase(historyInput)
  if (
    !input.pendingCurrentUser
    && paramsCurrentUserMessageId
    && providerHistory.currentUserMessageRef?.messageId !== paramsCurrentUserMessageId
  ) {
    throw new Error(
      `Cannot dispatch Provider turn: durable current user message "${paramsCurrentUserMessageId}" was not resolved from Main history.`,
    )
  }
  const messages = providerHistory.history.map((message): ChatMessage => {
    const toolCalls = normalizeProviderHistoryToolCalls(message.role, message.toolCalls)
    const segments = normalizeProviderHistorySegments(message.role, message.segments, toolCalls ?? [])
    return {
      role: message.role as 'user' | 'assistant',
      content: message.content,
      ...(message.role === 'user' && message.images?.length
        ? { images: message.images.map((image) => ({ ...image })) }
        : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(segments ? { segments } : {}),
    }
  })
  const currentUserImages = input.pendingCurrentUser
    ? input.pendingCurrentUser.images.map((image) => ({ ...image }))
    : providerHistory.currentUserImages?.map((image) => ({ ...image })) ?? []
  return {
    providerHistory,
    messages,
    accountingMessages: [...providerHistory.accountingMessages],
    messageRefs: [...providerHistory.messageRefs],
    currentUserImages,
  }
}

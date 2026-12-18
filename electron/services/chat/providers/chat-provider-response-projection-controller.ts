// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'

import {
  createChatResponseProjectionCoalescer,
  emitMessageMetadataChunk,
  type ChatResponseProjectionCoalescer,
} from '../dispatch/chat-dispatch-support'
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import type { RendererChatResponseRouting } from '@shared/chat/chatTurnCommand'
import { createProviderThinkingProjectionDiagnostic } from './chat-provider-thinking-projection-diagnostic'
import { ProviderToolChunkReferenceScope } from './provider-tool-chunk-reference'
import { emitRendererChatResponse } from '../dispatch/renderer-chat-response-ipc'

export function createChatProviderResponseProjectionController(input: Readonly<{
  win: BrowserWindow | null
  sessionId: string
  responseRoutingMeta: RendererChatResponseRouting
  emitResponses: boolean
}>): ChatResponseProjectionCoalescer | undefined {
  if (!input.win || !input.emitResponses) return undefined
  const win = input.win
  return createChatResponseProjectionCoalescer({
    emit: (kind, content) => {
      try {
        emitRendererChatResponse(win, {
          type: 'response',
          content: kind === 'text' ? content : '',
          ...(kind === 'thinking' ? { thinking: content } : {}),
          isComplete: false,
          sessionId: input.sessionId,
          ...input.responseRoutingMeta,
        })
      } catch (error) {
        // A window can disappear while a timer-backed projection batch is pending.
        console.warn('[ChatHandler] Failed to project coalesced provider stream chunk:', error)
      }
    },
  })
}

export function createChatProviderProjectionControllers(input: Readonly<{
  win: BrowserWindow | null
  sessionId: string
  responseRoutingMeta: RendererChatResponseRouting
  emitResponses: boolean
  backendType?: string
  directProvider?: string
  toolReferenceOwner?: 'harness_core'
  onMetadata?: (metadata: ProviderMessageMetadata | undefined) => void
}>) {
  const responseProjectionCoalescer = createChatProviderResponseProjectionController(input)
  const providerToolReferenceScope = new ProviderToolChunkReferenceScope(
    // Core issues references from its pinned model lease. Its first reference
    // pins this dispatch's protocol; the Provider name cannot distinguish an
    // official OpenAI Responses route from a compatible endpoint.
    input.toolReferenceOwner !== 'harness_core' && input.backendType === 'native_agent' && input.directProvider
      ? {
          protocol: input.directProvider === 'anthropic'
            ? 'anthropic-messages'
            : input.directProvider === 'xai'
              ? 'openai-responses'
              : 'openai-compatible',
        }
      : {},
  )
  const providerThinkingProjectionDiagnostic = createProviderThinkingProjectionDiagnostic((meta) => {
    const normalized = emitMessageMetadataChunk(input.win, {
      sessionId: input.sessionId,
      meta,
      responseRoutingMeta: input.responseRoutingMeta,
      emitResponses: input.emitResponses,
    })
    input.onMetadata?.(normalized)
  })
  return {
    responseProjectionCoalescer,
    providerToolReferenceScope,
    providerThinkingProjectionDiagnostic,
  }
}

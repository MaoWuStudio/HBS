// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import { isInlineTraceSystemMessage } from '../activity/chatRenderParts'
import { createConversationExportPlainTextFormatter } from './conversationExport'
type Translator = (key: TranslationKey, params?: TranslationParams) => string

export interface MainSessionTranscriptCoverage {
  sessionId: string
  complete: boolean
  revision?: number
  reason?: 'no_progress' | 'unavailable' | 'session_changed' | 'history_changed'
}

/**
 * 主会话历史 → 一段可读转录，装进一枚引用里。
 *
 * 走的是导出器那份成品：角色标注、工具短行只留标题不留结果、敏感字段与绝对路径已脱敏，
 * 而且它只产文本——图片的字节从来不会进来，附件只剩一个文件名。
 */
export function createMainSessionTranscript(t: Translator) {
  const formatter = createConversationExportPlainTextFormatter({
    t,
    includeToolActivity: true,
    sourceLabel: t('prototype.chat.inheritedMainTranscriptSource'),
  })
  const pages: ReturnType<typeof formatter.formatPage>[] = []
  let firstMessageId: string | undefined
  let lastMessageId: string | undefined

  return {
    addOlderMessages(messages: readonly ChatMessage[]): void {
      const carried = messages.filter((message) => !isInlineTraceSystemMessage(message))
      if (carried.length === 0) return
      firstMessageId = carried[0].id
      lastMessageId ??= carried.at(-1)!.id
      pages.push(formatter.formatPage(carried))
    },
    build(coverage: MainSessionTranscriptCoverage): { quote: ChatUserTurnDraftQuote; messageCount: number } | null {
      if (firstMessageId === undefined || lastMessageId === undefined) return null
      const { content, messageCount } = formatter.build([...pages].reverse())
      return {
        messageCount,
        quote: {
          sourceRole: 'system',
          sourceLabel: t(coverage.complete ? 'prototype.chat.inheritedMainTranscript' : 'prototype.chat.inheritedMainTranscriptPartial', { count: messageCount }),
          scope: 'message',
          text: [
            t('prototype.chat.inheritedMainTranscriptRange', { session: coverage.sessionId, first: firstMessageId, last: lastMessageId, revision: coverage.revision ?? '?' }),
            ...(!coverage.complete ? [t('prototype.chat.inheritedMainTranscriptPartialNotice', { reason: t(coverage.reason === 'session_changed' || coverage.reason === 'history_changed' ? 'prototype.chat.inheritedMainTranscriptChangedReason' : 'prototype.chat.inheritedMainTranscriptUnavailableReason') })] : []),
            content,
          ].join('\n\n'),
        },
      }
    },
  }
}

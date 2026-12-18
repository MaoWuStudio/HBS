// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { readMessageQuotes } from '../message-list/messageQuotePresentation'
import type { ChatComposerDraft } from './useChatHistoryRewindDraft'

export type ChatComposerScope = 'main' | 'side'

/**
 * W18：编辑一条已发消息 = 发送时替换。点编辑时间线不动，只把内容放回输入器；
 * 这里记的是「正在改哪一条」和被挤下来的草稿，发送或取消后草稿原样放回。
 */
export interface ChatMessageEdit {
  readonly messageId: string
  readonly stash: ChatComposerDraft | null
}

/** 输入器挂上来的那一半：消息流只通过它动输入器，不直接碰草稿。 */
export interface ChatMessageEditComposer {
  /** 和输入器的停止钮是同一个动作（队列与 Goal 照停止规则暂停）。 */
  stop(): Promise<void>
  begin(messageId: string, draft: ChatComposerDraft): void
  cancel(): void
  /** 对尚未落库、已乐观入流展示的穿插引导消息，直接取回输入器编辑而不中断当前运行。 */
  editQueued?(item: ChatQueuedMessage): Promise<void>
}

const edits = new Map<string, ChatMessageEdit>()
const composers = new Map<string, ChatMessageEditComposer>()
const listeners = new Set<() => void>()
let version = 0
const keyOf = (scope: ChatComposerScope, sessionId: string) => `${scope}:${sessionId}`
const notify = () => { version += 1; for (const listener of [...listeners]) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function readChatMessageEdit(scope: ChatComposerScope, sessionId: string | null): ChatMessageEdit | null {
  return sessionId ? edits.get(keyOf(scope, sessionId)) ?? null : null
}

export function writeChatMessageEdit(scope: ChatComposerScope, sessionId: string, edit: ChatMessageEdit | null): void {
  const key = keyOf(scope, sessionId)
  if (edit) edits.set(key, edit)
  else if (!edits.delete(key)) return
  notify()
}

export function registerChatMessageEditComposer(scope: ChatComposerScope, sessionId: string, composer: ChatMessageEditComposer): () => void {
  const key = keyOf(scope, sessionId)
  composers.set(key, composer)
  notify()
  return () => { if (composers.get(key) === composer) { composers.delete(key); notify() } }
}

export function chatMessageEditComposer(scope: ChatComposerScope, sessionId: string | null): ChatMessageEditComposer | undefined {
  return sessionId ? composers.get(keyOf(scope, sessionId)) : undefined
}

/** 消息流用：这个会话里正在改哪一条、有没有输入器能接住编辑。 */
export function useChatMessageEditing(scope: ChatComposerScope, sessionId: string | null): { edit: ChatMessageEdit | null; available: boolean } {
  useSyncExternalStore(subscribe, () => version)
  return { edit: readChatMessageEdit(scope, sessionId), available: Boolean(chatMessageEditComposer(scope, sessionId)) }
}

function attachmentSize(content: string | undefined): number {
  return content ? Math.max(0, Math.floor(content.length * 3 / 4) - (content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0)) : 0
}

/** 已发那一份是只读的：放回输入器的是新 id 的副本（正文、引用与批注、附件一起），另可多带一枚改动说明。 */
export function buildMessageEditDraft(message: ChatMessage, extraQuotes: readonly ChatUserTurnDraftQuote[] = []): ChatComposerDraft {
  const now = Date.now()
  return {
    text: message.content ?? '',
    quotes: [...readMessageQuotes(message.meta), ...extraQuotes].map((quote) => ({
      id: crypto.randomUUID(), sourceRole: quote.sourceRole, text: quote.text, isSelection: quote.scope === 'selection', createdAt: now,
      ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}),
      ...(quote.media ? { media: quote.media } : {}),
      ...(quote.sourceLabel ? { sourceLabel: quote.sourceLabel } : {}),
      ...(quote.source ? { source: quote.source } : {}),
      ...(quote.annotation ? { annotation: quote.annotation } : {}),
    })),
    expandedQuotes: {},
    attachments: (message.attachments ?? []).map((attachment) => ({
      id: crypto.randomUUID(), type: attachment.type, name: attachment.name, content: attachment.content,
      mimeType: attachment.mimeType ?? '', size: attachment.storedFile?.byteLength ?? attachmentSize(attachment.content),
      ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
      ...(attachment.source ? { source: attachment.source } : {}),
      ...(attachment.annotationIds ? { annotationIds: [...attachment.annotationIds] } : {}),
      ...(attachment.type === 'image' && attachment.content && attachment.mimeType ? { preview: `data:${attachment.mimeType};base64,${attachment.content}` } : {}),
    })),
  }
}

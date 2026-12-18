// SPDX-License-Identifier: MPL-2.0
import { useEffect } from 'react'
import { insertComposerReference, insertIntoComposer } from './composerInsertion'

/** Legacy UI producers join the same navigation-safe main-composer queue. */
export function ComposerInsertionBridge() {
  useEffect(() => {
    const stopTerminalQuotes = window.workbench?.onTerminalWorkbenchQuote?.(event => {
      const reference = event.reference
      insertComposerReference({ kind: 'quote', quote: {
        sourceRole: 'user', scope: 'selection', sourceLabel: reference.title,
        text: [reference.command ? `$ ${reference.command}` : '', reference.text,
          `${reference.previewOnly ? '输出预览；完整原文' : '输出原文'}：${reference.address}（可用文件读取工具按需读取）`].filter(Boolean).join('\n\n'),
      }, ...(event.toAi ? { defaultText: '请根据这段终端输出，分析结果并给出下一步建议。' } : {}) }, { scope: 'main', sessionId: event.sessionId })
    })
    const insert = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: unknown }>).detail
      if (typeof detail?.text === 'string') insertIntoComposer(detail.text.trimEnd())
    }
    const quote = (event: Event) => {
      const value = (event as CustomEvent<{ quote?: unknown }>).detail?.quote
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const record = value as Record<string, unknown>
      if (typeof record.text !== 'string' || !record.text.trim()) return
      insertComposerReference({ kind: 'quote', quote: {
        text: record.text,
        sourceRole: record.sourceRole === 'user' || record.sourceRole === 'system' ? record.sourceRole : 'assistant',
        scope: record.isSelection ? 'selection' : 'message',
        ...(typeof record.sourceMessageId === 'string' ? { sourceMessageId: record.sourceMessageId } : {}),
        ...(typeof record.sourceLabel === 'string' ? { sourceLabel: record.sourceLabel } : {}),
      } })
    }
    window.addEventListener('hbs:chat-composer-insert', insert)
    window.addEventListener('hbs:chat-composer-quote', quote)
    return () => {
      stopTerminalQuotes?.()
      window.removeEventListener('hbs:chat-composer-insert', insert)
      window.removeEventListener('hbs:chat-composer-quote', quote)
    }
  }, [])
  return null
}

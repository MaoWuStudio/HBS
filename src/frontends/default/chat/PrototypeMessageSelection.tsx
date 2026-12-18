// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useState, type RefObject, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { ChatUserTurnDraftQuote, ChatUserTurnDraftQuoteSourceRole } from '@shared/chat/chatUserTurnDraft'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { ensureSideSessionForCurrentChat } from '@/features/chat/history/sideSessionRouting'
import { startSideSessionInheritance } from '@/features/chat/history/sideSessionInheritance'
import { useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from '../shell/PrototypeUi'
// 浮条本体按需加载：它只在划词后出现，两张模板不该进 Chat 默认闭包。
const PrototypeSelectionBar = lazy(() => import('./PrototypeSelectionBar').then((module) => ({ default: module.PrototypeSelectionBar })))

/** 母版 selPop 的间距：浮条贴在选区上方，上方放不下就翻到下方。 */
const GAP = 8
type Capture = { text: string; messageId?: string; role: ChatUserTurnDraftQuoteSourceRole }

/** 选区落点必须在这一列消息里，且不在可编辑控件里——输入器自己的选区不归这条浮条管。 */
function captureSelection(root: HTMLElement): Capture | null {
  const selection = typeof window === 'undefined' ? null : window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().trim()
  if (!text) return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  if (!start || start.closest('input, textarea, [contenteditable="true"]')) return null
  // 跨消息选中时归属起点那条；回复成员各自挂着自己的 data-message-id，引用才能落回正确的一段。
  const host = start.closest<HTMLElement>('[data-message-id]')
  return { text, ...(host?.dataset.messageId ? { messageId: host.dataset.messageId } : {}), role: host?.closest('[data-hbs-turn]') ? 'user' : 'assistant' }
}

/**
 * 正文选区浮条：母版「主会话选中菜单」的行为层。
 *
 * 取词与定位都读实时选区，动作用的文案则在选中那一刻就抓走——点按钮会让原生选区塌掉。
 */
export function usePrototypeMessageSelection({ anchor, sessionId, visible, readOnly, compact }: { anchor: RefObject<HTMLSpanElement | null>; sessionId: string | null; visible: boolean; readOnly: boolean; compact: boolean }) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const { notify } = usePrototypeUi()
  const [capture, setCapture] = useState<Capture | null>(null)
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)
  // 浮条是懒加载的，第一次划词时它还没挂上；用 state 记它的节点，挂上那一刻再量一次位置。
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const active = visible && !readOnly
  const close = useCallback(() => { setCapture(null); setPlace(null) }, [])
  useEffect(() => { close() }, [close, sessionId, visible])
  useEffect(() => {
    if (!active) return
    const open = () => {
      const root = anchor.current?.parentElement
      const next = root ? captureSelection(root) : null
      setCapture((current) => next && current && current.text === next.text && current.messageId === next.messageId ? current : next)
      if (!next) setPlace(null)
    }
    // 划选途中 selectionchange 一直是非塌缩的，只有重新按下或点空白才塌缩——那时才收。
    const dismiss = () => { const selection = window.getSelection(); if (!selection || selection.isCollapsed) close() }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerup', open)
    document.addEventListener('keyup', open)
    document.addEventListener('selectionchange', dismiss)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerup', open); document.removeEventListener('keyup', open); document.removeEventListener('selectionchange', dismiss); document.removeEventListener('keydown', key) }
  }, [active, anchor, close])
  useLayoutEffect(() => {
    if (!capture) return
    const scroller = anchor.current?.closest<HTMLElement>('[data-hbs-msgscroll]') ?? null
    let frame = 0
    const measure = () => {
      frame = 0
      const node = box, selection = window.getSelection()
      if (!node || !selection || selection.isCollapsed || selection.rangeCount === 0) return
      const rect = selection.getRangeAt(0).getBoundingClientRect()
      const bounds = scroller?.getBoundingClientRect()
      let top = rect.top - GAP - node.offsetHeight
      if (top < (bounds?.top ?? 0) + 8) top = rect.bottom + GAP
      const left = bounds?.left ?? 8
      setPlace({ left: Math.max(left, Math.min(rect.left, Math.max(left, (bounds?.right ?? window.innerWidth) - 8 - node.offsetWidth))), top })
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    measure()
    scroller?.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => { cancelAnimationFrame(frame); scroller?.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule) }
  }, [anchor, box, capture])
  if (!capture || !active) return { toolbar: null }
  const quote: ChatUserTurnDraftQuote = { sourceRole: capture.role, ...(capture.messageId ? { sourceMessageId: capture.messageId } : {}), scope: 'selection', text: capture.text }
  const done = () => { close(); window.getSelection()?.removeAllRanges() }
  // 侧边工作面里的这条流，「添加到对话」指的是它下面那个输入器，不是主会话的。
  const target: ComposerInsertionTarget | undefined = compact && sessionId ? { scope: 'side', sessionId } : undefined
  const addToConversation = () => {
    insertComposerReference({ kind: 'quote', quote }, target)
    done()
  }
  // 侧边会话里的第二个动作：把选区送进主会话的输入器（母版 面板内容 sideCross / 全功能母版 crossToMain）。
  const addToMainConversation = () => {
    insertComposerReference({ kind: 'quote', quote })
    done()
    if (!document.querySelector('[data-hbs-live-main-composer]')) notify(uiText('已添加到主会话 · 选区进入主会话输入器'), 'success')
  }
  const askInSideSession = () => {
    done()
    void ensureSideSessionForCurrentChat().then((side) => {
      useWorkbenchStore.getState().openWorkbenchSurface('session')
      insertComposerReference({ kind: 'quote', quote }, { scope: 'side', sessionId: side.sessionId })
      if (side.created && side.parentSessionId) startSideSessionInheritance({ parentSessionId: side.parentSessionId, sideSessionId: side.sessionId, t })
    }).catch((failure: unknown) => notify(failure instanceof Error ? failure.message : String(failure), 'error'))
  }
  // 按下不让浏览器塌缩选区，松手时浮条还在原地，高亮也还看得见。
  const placement = { selRef: setBox, selLeft: place?.left ?? 0, selTop: place?.top ?? 0, selVis: place ? 'visible' : 'hidden', selDown: (event: SyntheticEvent<HTMLElement>) => event.preventDefault() }
  // 侧边会话不能再开侧边会话，它的两个动作是「添加到对话」（自己的输入器）和「添加到主会话」；
  // 主会话那一列才有「在侧边会话中提问」。两张菜单各是母版里的一段，不共用一个模板去藏按钮。
  return { toolbar: createPortal(<Suspense fallback={null}>{compact
    ? <PrototypeSelectionBar side={{ ...placement, sideAddSelf: addToConversation, sideAddLabel: uiText('添加到对话'), sideCross: addToMainConversation, sideCrossLabel: uiText('添加到主会话') }} />
    : <PrototypeSelectionBar main={{ ...placement, selAddMain: addToConversation, selAddLabel: uiText('添加到对话'), selSideOn: true, selAskSide: askInSideSession, selSideLabel: uiText('在侧边会话中提问') }} />}</Suspense>, document.body) }
}

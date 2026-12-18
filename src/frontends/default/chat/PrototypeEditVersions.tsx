// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { SessionHistoryRewindMarker } from '@shared/chat/chatHistoryRewind'
import { useWorkbenchStore } from '@/store'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { WorkbenchFileActionLayer } from '../workbench/WorkbenchFileActions'
import './PrototypeEditVersions.css'

type VersionState = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; messages: ChatMessage[] }

/**
 * W19 编辑前的版本：只读回看被替换掉的那一轮，不能切换回主对话。居中浮层，宽 min(720px, 92vw)，
 * 最高 80vh，正文在里面滚；默认打开最近被替换的那一版，编号按时间从早到晚。
 * 读取每次都带自己的取消标记，没有「读取中」锁：StrictMode 的双挂载只会让第二次读取接着跑完。
 */
export function PrototypeEditVersions({ sessionId, versions, onClose, renderMessages }: {
  sessionId: string
  /** 早 → 晚 */
  versions: readonly SessionHistoryRewindMarker[]
  onClose: () => void
  renderMessages: (messages: readonly ChatMessage[]) => ReactNode
}) {
  const uiText = usePrototypeText()
  const { tip, notify } = usePrototypeUi()
  const [index, setIndex] = useState(() => Math.max(0, versions.length - 1))
  const [states, setStates] = useState<Record<string, VersionState>>({})
  const [attempt, setAttempt] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const confirmCancel = useRef<HTMLButtonElement>(null)
  const loaded = useRef(new Set<string>())
  // 读取只跟着版本走：界面语言换了不该重读，所以文案从 ref 取
  const text = useRef(uiText)
  text.current = uiText
  useNativeSurfaceOverlay(true)
  const at = Math.min(index, versions.length - 1)
  const version = versions[at]
  const rewindId = version?.rewindId
  const state: VersionState = (rewindId && states[rewindId]) || { status: 'loading' }

  useEffect(() => {
    const previous = document.activeElement
    dialog.current?.focus()
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  }, [])
  // 删掉的是最后一个：浮层关掉，入口随之消失
  useEffect(() => { if (!versions.length) onClose() }, [onClose, versions.length])
  useEffect(() => {
    if (!rewindId || loaded.current.has(rewindId)) return
    let cancelled = false
    setStates((current) => ({ ...current, [rewindId]: { status: 'loading' } }))
    void (async () => {
      try {
        const messages: ChatMessage[] = []
        const seenIds = new Set<string>()
        const seenCursors = new Set<string>()
        let before: string | null = null
        while (!cancelled) {
          const result = await window.workbench.loadSessionHistoryRewindArchivePage({ sessionId, rewindId, beforeMessageId: before })
          if (cancelled) return
          if (!result.ok) throw new Error(result.error.message)
          const chunk = result.value.messagePage.messages
          messages.unshift(...chunk.filter((message) => {
            if (seenIds.has(message.id)) return false
            seenIds.add(message.id)
            return true
          }))
          if (!result.value.messagePage.hasMore) break
          const next = chunk[0]?.id ?? null
          if (!next || seenCursors.has(next)) throw new Error(text.current('这一版的记录没能继续往前翻，请重试。'))
          seenCursors.add(next)
          before = next
        }
        if (cancelled) return
        loaded.current.add(rewindId)
        setStates((current) => ({ ...current, [rewindId]: { status: 'ready', messages } }))
      } catch (failure) {
        if (!cancelled) setStates((current) => ({ ...current, [rewindId]: { status: 'error', error: failure instanceof Error ? failure.message : String(failure) } }))
      }
    })()
    return () => { cancelled = true }
  }, [attempt, rewindId, sessionId])

  const go = useCallback((delta: number) => setIndex((current) => Math.max(0, Math.min(versions.length - 1, Math.min(current, versions.length - 1) + delta))), [versions.length])
  const closeConfirm = () => { setConfirming(false); dialog.current?.focus() }
  const askDelete = () => { setConfirming(true); setTimeout(() => confirmCancel.current?.focus(), 0) }
  const remove = async () => {
    if (!rewindId || deleting) return
    setDeleting(true)
    const result = await useWorkbenchStore.getState().deleteSessionHistoryRewindArchive(sessionId, rewindId)
    setDeleting(false)
    setConfirming(false)
    if (!result.ok) { notify(result.error.message, 'error'); dialog.current?.focus(); return }
    loaded.current.delete(rewindId)
    // 还有别的就停在相邻那一版（数字减一），删的是最后一个由上面的 effect 关掉浮层
    setIndex((current) => Math.max(0, Math.min(current, versions.length - 2)))
    dialog.current?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation()
      if (confirming) closeConfirm(); else onClose()
      return
    }
    if (event.key === 'Tab') {
      const scope = confirming ? event.currentTarget.querySelector<HTMLElement>('[data-screen-label="删除版本确认"]') : dialog.current
      const controls = [...scope?.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"],a[href]') ?? []]
      if (!controls.length) return
      const position = controls.indexOf(document.activeElement as HTMLElement)
      if (event.shiftKey && position <= 0) { event.preventDefault(); controls.at(-1)?.focus() }
      else if (!event.shiftKey && (position < 0 || position === controls.length - 1)) { event.preventDefault(); controls[0]?.focus() }
      return
    }
    if (confirming || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    const target = event.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return
    event.preventDefault()
    go(event.key === 'ArrowLeft' ? -1 : 1)
  }
  const first = state.status === 'ready' ? state.messages.find((message) => message.role === 'user') : undefined
  const sentAt = first ? uiText('{{time}} 发送', { time: new Date(first.timestamp).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }) : ''
  const prevTip = tip(uiText('上一版'), '←'), nextTip = tip(uiText('下一版'), '→'), closeTip = tip(uiText('关闭'), 'Esc')
  if (!version) return null
  return createPortal(<div className="prototype-edit-versions" onKeyDown={onKeyDown}>
    <div aria-hidden="true" className="prototype-edit-versions__scrim" onClick={onClose} />
    <div ref={dialog} data-screen-label="编辑前的版本" role="dialog" aria-modal="true" aria-label={uiText('编辑前的版本')} tabIndex={-1} className="prototype-edit-versions__dialog">
      <div className="prototype-edit-versions__head">
        <div className="prototype-edit-versions__bar">
          <span className="prototype-edit-versions__title">{uiText('编辑前的版本')}</span>
          <span className="prototype-edit-versions__sent">{sentAt}</span>
          {versions.length > 1 && <div role="group" aria-label={uiText('翻看版本')} className="prototype-edit-versions__pager">
            <button type="button" aria-label={uiText('上一版')} aria-disabled={at <= 0} onClick={() => go(-1)} onMouseEnter={prevTip.enter} onMouseLeave={prevTip.leave} className="prototype-edit-versions__icon" data-off={at <= 0}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
            </button>
            <span aria-live="polite" className="prototype-edit-versions__page">{at + 1}/{versions.length}</span>
            <button type="button" aria-label={uiText('下一版')} aria-disabled={at >= versions.length - 1} onClick={() => go(1)} onMouseEnter={nextTip.enter} onMouseLeave={nextTip.leave} className="prototype-edit-versions__icon" data-off={at >= versions.length - 1}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m9 18 6-6-6-6" /></svg>
            </button>
          </div>}
          <button type="button" aria-label={uiText('关闭')} onClick={onClose} onMouseEnter={closeTip.enter} onMouseLeave={closeTip.leave} className="prototype-edit-versions__icon prototype-edit-versions__close">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
          </button>
        </div>
        <span className="prototype-edit-versions__caption">{uiText('这一版已被替换，不会发给模型')}</span>
      </div>
      <div className="prototype-edit-versions__body">
        {state.status === 'loading' && <div role="status" aria-live="polite" className="prototype-edit-versions__loading">
          <div className="prototype-edit-versions__bone prototype-edit-versions__bone--bubble" />
          <div className="prototype-edit-versions__lines"><div className="prototype-edit-versions__bone" style={{ width: '84%' }} /><div className="prototype-edit-versions__bone" style={{ width: '68%' }} /><div className="prototype-edit-versions__bone" style={{ width: '76%' }} /></div>
          <span className="prototype-edit-versions__sweep">{uiText('正在读取…')}</span>
        </div>}
        {state.status === 'error' && <div role="alert" className="prototype-edit-versions__error">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--warning-text)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none' }}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
          <span className="prototype-edit-versions__error-text">{uiText('读取失败：{{reason}}', { reason: state.error })}</span>
          <button type="button" className="prototype-edit-versions__retry" onClick={() => setAttempt((value) => value + 1)}>{uiText('重试')}</button>
        </div>}
        {state.status === 'ready' && <WorkbenchFileActionLayer.Provider value={{ menuZIndex: 136, onOpenFile: onClose }}>
          {renderMessages(state.messages)}
        </WorkbenchFileActionLayer.Provider>}
      </div>
      <div className="prototype-edit-versions__foot">
        <span className="prototype-edit-versions__note">{uiText('删除或保留这一版，都不会改变已经改动过的文件')}</span>
        <button type="button" className="prototype-edit-versions__delete" disabled={deleting} onClick={askDelete}>{uiText('删除这个版本')}</button>
      </div>
    </div>
    {confirming && <>
      <div aria-hidden="true" className="prototype-edit-versions__scrim prototype-edit-versions__scrim--confirm" onClick={closeConfirm} />
      <div data-screen-label="删除版本确认" role="alertdialog" aria-modal="true" aria-label={uiText('删除这个版本？')} className="prototype-edit-versions__confirm">
        <span className="prototype-edit-versions__title">{uiText('删除这个版本？')}</span>
        <span className="prototype-edit-versions__confirm-body">{uiText('删除后无法恢复，其中的附件也会一起删除。已经改动过的文件不受影响。')}</span>
        <div className="prototype-edit-versions__confirm-actions">
          <button ref={confirmCancel} type="button" className="prototype-edit-versions__cancel" onClick={closeConfirm}>{uiText('取消')}</button>
          <button type="button" className="prototype-edit-versions__danger" disabled={deleting} onClick={() => { void remove() }}>{uiText('删除')}</button>
        </div>
      </div>
    </>}
  </div>, document.body)
}

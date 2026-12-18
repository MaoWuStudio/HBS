// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from './environment'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserAnnotationMutation, BrowserAnnotationRecord, BrowserReviewCapture, BrowserReviewMode, BrowserReviewState } from './types'
import type { BrowserWorkbenchState } from './types'
import type { ChatUserTurnDraftAttachment } from './types'
import { attachReference, browserClient } from './bridge'
import { useNativeSurfaceOverlay } from './environment'

type BrowserCard = { kind: 'capture'; id: string } | { kind: 'annotation'; id: string; editing?: boolean } | { kind: 'list' } | { kind: 'inspect'; id: string } | null
export function useWorkbenchBrowserReview(browser: BrowserWorkbenchState | null, visible: boolean, nativeReady: boolean) {
  const uiText = usePrototypeText()
  const [reviews, setReviews] = useState<Record<string, BrowserReviewState>>({})
  const [cards, setCards] = useState<Record<string, BrowserCard>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'context' | number | null>(null)
  const [pendingMode, setPendingMode] = useState<{ tabId: string; mode: BrowserReviewMode } | null>(null)
  const activeTab = useRef(browser?.activeTabId)
  const reviewsRef = useRef(reviews)
  activeTab.current = browser?.activeTabId
  reviewsRef.current = reviews
  const tabId = browser?.activeTabId
  const review = tabId ? reviews[tabId] : undefined
  const card = tabId ? cards[tabId] : null
  const open = Boolean(card && visible && browser?.enabled)
  useNativeSurfaceOverlay(open)
  const setCard = useCallback((next: BrowserCard, ownerId = activeTab.current) => { if (ownerId) setCards((current) => ({ ...current, [ownerId]: next })) }, [])
  const accept = useCallback((next: BrowserReviewState, announceCapture = true) => {
    if (!next.tabId) return
    const previous = reviewsRef.current[next.tabId]
    if (previous && previous.revision > next.revision) return
    if (previous?.mode !== next.mode) setNotice(null)
    const updated = { ...reviewsRef.current, [next.tabId]: next }
    reviewsRef.current = updated
    setReviews(updated)
    if (announceCapture && next.capture && next.capture.id !== previous?.capture?.id) {
      if (next.capture.purpose === 'annotation') setCard({ kind: 'capture', id: next.capture.id }, next.tabId)
      else { void attachReference({ tabId: next.tabId, captureId: next.capture.id }).catch(failure => setError(String(failure))); if (next.capture.kind === 'element') setCard({ kind: 'inspect', id: next.capture.id }, next.tabId); setNotice('context') }
    } else if (next.selectedAnnotationId && next.selectedAnnotationId !== previous?.selectedAnnotationId) setCard({ kind: 'annotation', id: next.selectedAnnotationId }, next.tabId)
  }, [setCard])
  useEffect(() => browserClient.subscribe(event => { if (event.type === 'review') accept(event.value) }), [accept])
  useEffect(() => {
    if (!tabId) return
    let disposed = false
    void browserClient.request('getReview', { tabId }).then((next) => { if (!disposed) accept(next, false) }).catch((failure) => { if (!disposed) setError(String(failure)) })
    return () => { disposed = true }
  }, [accept, tabId, browser?.url, visible])
  const run = async (action: () => Promise<BrowserReviewState>) => {
    const owner = tabId
    setError(null); setNotice(null); setBusy(true)
    try { const next = await action(); accept(next); return next }
    catch (failure) { if (activeTab.current === owner) setError(String(failure)); throw failure }
    finally { setBusy(false) }
  }
  const setMode = (mode: BrowserReviewMode) => {
    if (!tabId || busy || !browser?.enabled) return
    setCard(null)
    setPendingMode({ tabId, mode })
  }
  useEffect(() => {
    if (!pendingMode || pendingMode.tabId !== tabId || pendingMode.mode !== 'browse' && (!browser?.visible || !nativeReady)) return
    // Closing a toolbar popup yields the native surface asynchronously. Start
    // picking only after the Host acknowledges its restored viewport.
    setPendingMode(null); setError(null)
    void browserClient.request('setReviewMode', pendingMode).then(accept).catch((failure) => { if (activeTab.current === pendingMode.tabId) setError(String(failure)) })
  }, [accept, browser?.visible, nativeReady, pendingMode, tabId])
  const capture = (kind: 'selection' | 'viewport') => { if (tabId) void run(() => browserClient.request('captureReview', { tabId, kind })).catch(() => {}) }
  const mutate = async (mutation: BrowserAnnotationMutation, ownerTabId = tabId) => {
    if (!ownerTabId) return
    const next = await run(() => browserClient.request('mutateAnnotation', { tabId: ownerTabId, mutation }))
    const selected = next.selectedAnnotationId && next.annotations.some((item) => item.id === next.selectedAnnotationId) ? next.selectedAnnotationId : null
    setCard(selected ? { kind: 'annotation', id: selected } : null, ownerTabId)
  }
  const sendAnnotations = async (annotations: readonly BrowserAnnotationRecord[]) => {
    setBusy(true); setError(null)
    try {
      if (!tabId) throw new Error(uiText("当前浏览器标签页不可用。"))
      const latest = await browserClient.request('getReview', { tabId })
      accept(latest, false)
      const selected = annotations.map((annotation) => {
        const current = latest.annotations.find((entry) => entry.id === annotation.id)
        if (!current) throw new Error(uiText("页面或批注已发生变化，请重新选择要发送的批注。"))
        return current
      })
      await attachReference({ tabId, annotationIds: selected.map(annotation => annotation.id) })
      setCard(null); setNotice(annotations.length)
    } catch (failure) { setError(String(failure)) } finally { setBusy(false) }
  }
  return { reviews, cards, review, card, open, busy, error: error || review?.error, notice: notice === null ? null : notice === 'context' ? uiText('已加入会话上下文') : uiText('已加入 {{count}} 条批注到会话草稿', { count: notice }), setError, setCard, setMode, capture, mutate, sendAnnotations, unresolved: review?.annotations.filter((annotation) => !annotation.resolved) ?? [] }
}

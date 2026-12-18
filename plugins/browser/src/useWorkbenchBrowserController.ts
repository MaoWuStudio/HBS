// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HbsBrowserSearchEngine } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserWorkbenchBounds, BrowserWorkbenchState } from './types'
import { useBrowserEnvironment } from './environment'
import { useNativeSurfaceVisible } from './environment'
import { browserClient } from './bridge'
import {
  getBrowserWorkbenchState, normalizeBrowserWorkbenchInput, onBrowserWorkbenchStateChanged,
  openBrowserWorkbench, searchBrowserWorkbench, setBrowserWorkbenchBounds,
} from './browserApi'

function buildClientSearchUrl(query: string, engine?: HbsBrowserSearchEngine, language?: string): string {
  const effective: HbsBrowserSearchEngine = engine ?? (language?.toLowerCase().startsWith('zh') ? 'bing' : 'google')
  if (effective === 'baidu') return `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`
  if (effective === 'bing') return `https://www.bing.com/search?q=${encodeURIComponent(query)}`
  if (effective === 'google') return `https://www.google.com/search?q=${encodeURIComponent(query)}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(query)}`
}

/** Renderer presentation and native viewport lifecycle; navigation stays with the Host. */
export function useWorkbenchBrowserController({ visible, layoutKey, searchEngine }: { visible: boolean; layoutKey: string; searchEngine?: HbsBrowserSearchEngine }) {
  const nativeVisible = useNativeSurfaceVisible()
  const viewport = useRef<HTMLDivElement>(null)
  const syncBounds = useRef<(() => void) | null>(null)
  const addressInput = useRef<HTMLInputElement>(null)
  const { sessionId, workspaceId, pageTarget, language } = useBrowserEnvironment()
  const [browser, setBrowser] = useState<BrowserWorkbenchState | null>(null)
  const browserRef = useRef<BrowserWorkbenchState | null>(null)
  const addressDrafts = useRef(new Map<string, string>())
  const scope = `${sessionId ?? ''}:${workspaceId ?? ''}:`
  const activeScope = useRef(scope)
  activeScope.current = scope
  const acceptedScope = useRef<string | null>(null)
  const draftKey = useCallback((id?: string | null) => scope + (id ?? '__empty__'), [scope])
  const [address, setAddress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [nativeReady, setNativeReady] = useState(false)
  const disabled = browser?.enabled === false
  const displayable = visible && nativeVisible && !disabled && pageTarget?.engine !== 'headless' && pageTarget?.engine !== 'companion'
  const shownRef = useRef(displayable)
  shownRef.current = displayable

  const bounds = useCallback((): BrowserWorkbenchBounds | null => {
    if (!shownRef.current || !viewport.current) return null
    const rect = viewport.current.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
  }, [])
  const acceptState = useCallback((next: BrowserWorkbenchState) => {
    if (activeScope.current !== scope) return
    const previous = acceptedScope.current === scope ? browserRef.current : null
    acceptedScope.current = scope
    if (previous && next.revision < previous.revision) return
    if (pageTarget?.engine === 'embedded') {
      const tab = next.tabs.find(tab => tab.id === pageTarget.tabId)
      next = { ...next, activeTabId: tab?.id ?? null, active: Boolean(tab?.url), visible: next.visible && next.activeTabId === pageTarget.tabId,
        url: tab?.url ?? null, title: tab?.title ?? null, loading: tab?.loading ?? false, canGoBack: tab?.canGoBack ?? false, canGoForward: tab?.canGoForward ?? false, lastError: tab ? tab.lastError : '原页面已关闭', zoomFactor: tab?.zoomFactor ?? 1 }
    } else if (pageTarget?.engine === 'headless') {
      const session = next.controlSessions?.find(session => session.sessionId === pageTarget.sessionId && session.connectionId === pageTarget.connectionId)
      const tab = session?.tabs.find(tab => tab.id === pageTarget.tabId)
      next = { ...next, activeTabId: null, active: Boolean(tab), visible: false, url: tab?.url ?? null, title: tab?.title ?? null, loading: false, canGoBack: false, canGoForward: false, lastError: null, zoomFactor: 1 }
    } else if (pageTarget?.engine === 'companion') {
      const profile = next.companion?.profiles.find(item => item.profileId === pageTarget.profileId)
      const tab = profile?.tabs.find(item => item.target.tabId === pageTarget.tabId)
      next = { ...next, activeTabId: null, active: Boolean(tab), visible: false, url: tab?.url ?? null, title: tab?.title ?? null, loading: false, canGoBack: false, canGoForward: false, lastError: tab ? null : '原页面已关闭或已撤销授权', zoomFactor: 1 }
    }
    if (previous && next.revision === previous.revision && next.visible === previous.visible && next.activeTabId === previous.activeTabId) return
    browserRef.current = next
    setBrowser(next)
    const changedTab = next.activeTabId !== previous?.activeTabId
    if (changedTab) setError(null)
    const draft = addressDrafts.current.get(draftKey(next.activeTabId))
    if (changedTab || draft === undefined) setAddress(draft ?? next.url ?? '')
    for (const id of addressDrafts.current.keys()) if (id.startsWith(scope) && id !== draftKey(null) && !next.tabs.some(tab => draftKey(tab.id) === id)) addressDrafts.current.delete(id)
  }, [pageTarget, scope, draftKey])
  const run = useCallback(async (action: () => Promise<BrowserWorkbenchState>) => {
    const ownerTabId = browserRef.current?.activeTabId
    setError(null)
    try { acceptState(await action()) }
    catch (failure) { if (browserRef.current?.activeTabId === ownerTabId) setError(failure instanceof Error ? failure.message : String(failure)) }
  }, [acceptState])

  useEffect(() => {
    let disposed = false
    void getBrowserWorkbenchState().then((next) => { if (!disposed) acceptState(next) }).catch((failure) => {
      if (!disposed) setError(String(failure))
    })
    const unsubscribe = onBrowserWorkbenchStateChanged(acceptState)
    return () => { disposed = true; unsubscribe() }
  }, [acceptState])
  useEffect(() => {
    shownRef.current = displayable
    return () => { shownRef.current = false }
  }, [displayable])
  useEffect(() => {
    setNativeReady(false)
    if (!displayable) return
    let disposed = false
    let observedDock: Element | null = null
    let lastBoundsKey: string | undefined
    const sync = () => {
      // The fixed-width viewport moves during dock animation. Its first resize
      // also discovers the dock when lazy content moves out of hidden parking.
      const dock = viewport.current?.closest('.hbs-workbench-dock-motion') ?? null
      if (dock !== observedDock) {
        if (observedDock) observer.unobserve(observedDock)
        if (dock) observer.observe(dock)
        observedDock = dock
      }
      const nextBounds = bounds()
      const targetId = pageTarget?.engine === 'embedded' ? pageTarget.tabId : ''
      const nextBoundsKey = `${targetId}:${nextBounds ? `${nextBounds.x},${nextBounds.y},${nextBounds.width},${nextBounds.height}` : 'null'}`
      if (nextBoundsKey === lastBoundsKey) return
      lastBoundsKey = nextBoundsKey
      const update = pageTarget?.engine === 'embedded' ? setBrowserWorkbenchBounds(nextBounds, pageTarget.tabId) : setBrowserWorkbenchBounds(nextBounds)
      void update.then(next => { if (!disposed && next) { acceptState(next); setNativeReady(next.visible) } }).catch((failure) => { if (!disposed) setError(String(failure)) })
    }
    const observer = new ResizeObserver(sync)
    syncBounds.current = sync
    if (viewport.current) observer.observe(viewport.current)
    sync()
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      disposed = true
      syncBounds.current = null
      observer.disconnect()
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
      // Closing/updating the package may already have revoked this document.
      // Host retirement releases its viewport even when this cleanup is rejected.
      void setBrowserWorkbenchBounds(null).catch(() => {})
    }
  }, [acceptState, bounds, displayable, browser?.active, pageTarget])
  useEffect(() => {
    if (displayable) syncBounds.current?.()
  }, [bounds, browser?.active, displayable, layoutKey])
  useEffect(() => {
    if (displayable && browser?.activeTabId !== undefined && !browser?.url) addressInput.current?.focus()
  }, [browser?.activeTabId, browser?.url, displayable])

  const updateAddress = (value: string) => {
    setAddress(value)
    addressDrafts.current.set(draftKey(browserRef.current?.activeTabId), value)
    setError(null)
  }
  const navigateHeadless = async (type: 'navigate' | 'back' | 'forward' | 'reload', url?: string) => {
    if (pageTarget?.engine !== 'headless') return
    const state = browserRef.current?.controlSessions?.find(session => session.sessionId === pageTarget.sessionId && session.connectionId === pageTarget.connectionId)
    const page = state?.tabs.find(tab => tab.id === pageTarget.tabId)
    if (!page || state?.control?.phase !== 'human') { setError('接管页面后可操作导航'); return }
    try {
      await browserClient.request('sendPageInput', { target: pageTarget, documentRevision: page.documentRevision ?? 0, input: type === 'navigate' ? { type, url: url! } : { type } })
      addressDrafts.current.delete(draftKey(null))
      setError(null)
    } catch (failure) { setError(String(failure)) }
  }
  const submit = (forceSearch = false) => {
    const query = address.trim()
    if (!query) return
    const url = forceSearch ? null : normalizeBrowserWorkbenchInput(query)
    if (!forceSearch && !url && /^[a-z][a-z\d+.-]*:/iu.test(query)) {
      setError('请输入有效网址，或通过「打开本地文件」选择文件。')
      return
    }
    const tabId = browserRef.current?.activeTabId ?? undefined
    if (pageTarget?.engine === 'headless') { void navigateHeadless('navigate', url ?? buildClientSearchUrl(query, searchEngine, language)); return }
    addressDrafts.current.delete(draftKey(tabId))
    void run(() => url
      ? openBrowserWorkbench({ url, sessionId, workspaceId, tabId, bounds: bounds() })
      : searchBrowserWorkbench({ query, sessionId, workspaceId, tabId, bounds: bounds() }))
  }

  return { browser, viewport, addressInput, address, updateAddress, error, setError, disabled, displayable, nativeReady: displayable && nativeReady, sessionId, workspaceId, bounds, run, acceptState, submit, navigateHeadless }
}

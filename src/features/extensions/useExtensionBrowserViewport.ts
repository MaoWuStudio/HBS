// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ExtensionAppDocument } from '@shared/extensions/extensionContracts'
import { useNativeSurfaceOverlay, useNativeSurfaceVisible } from '@/features/workbench/nativeSurfaceVisibility'

/** Only the shell translates an isolated app's local rectangle to native window coordinates. */
function clippedBounds(frame: HTMLIFrameElement | null, value: unknown, visible: boolean) {
  if (!visible || !frame || !value || typeof value !== 'object' || !frame.clientWidth || !frame.clientHeight) return null
  const bounds = value as Record<string, unknown>
  if (!['x', 'y', 'width', 'height'].every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key]))) return null
  const rect = frame.getBoundingClientRect(), sx = rect.width / frame.clientWidth, sy = rect.height / frame.clientHeight
  const left = Math.max(0, Number(bounds.x)), top = Math.max(0, Number(bounds.y))
  const right = Math.min(frame.clientWidth, Number(bounds.x) + Number(bounds.width)), bottom = Math.min(frame.clientHeight, Number(bounds.y) + Number(bounds.height))
  const x = Math.max(0, rect.left + left * sx), y = Math.max(0, rect.top + top * sy)
  const width = Math.min(window.innerWidth, rect.left + right * sx) - x, height = Math.min(window.innerHeight, rect.top + bottom * sy) - y
  return width > 0 && height > 0 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null
}

export function useExtensionBrowserViewport(document: ExtensionAppDocument, frame: RefObject<HTMLIFrameElement | null>) {
  const [overlay, setOverlay] = useState(false)
  useNativeSurfaceOverlay(overlay && Boolean(document.capabilities?.browserV1))
  const localBounds = useRef<unknown>(null), pageBounds = useRef<unknown>(null)
  const selectedTab = useRef<unknown>(undefined)
  const panelBounds = useRef<unknown>(null), panelPageBounds = useRef<unknown>(null), panelId = useRef<string | undefined>(undefined)
  const visible = useNativeSurfaceVisible(document.capabilities?.browserV1 ? frame : undefined, () => {
    // The isolated app may include toolbars and empty space around its native page.
    // Keep the last page rectangle while the plugin hides its presentation.
    const areas = [pageBounds.current, panelPageBounds.current].map(value => clippedBounds(frame.current, value, true)).filter(value => value !== null)
    return areas.length ? { left: Math.min(...areas.map(area => area.x)), top: Math.min(...areas.map(area => area.y)), right: Math.max(...areas.map(area => area.x + area.width)), bottom: Math.max(...areas.map(area => area.y + area.height)) } : undefined
  }), liveVisible = useRef(visible)
  liveVisible.current = visible
  const invalidate = useRef<() => void>(() => {})
  const sent = useRef({ page: '', panel: '' })
  const syncState = useRef({
    pagePending: false,
    panelPending: false,
    verifyPageAfterPending: false,
    verifyPanelAfterPending: false,
  })
  const focusFrameOnHideRef = useRef(false)
  const restoreFocusOnShowRef = useRef(false)
  const setOverlayState = (next: boolean, options?: { focusFrame?: boolean; restoreFocus?: boolean }) => {
    if (next) {
      focusFrameOnHideRef.current = Boolean(options?.focusFrame)
      restoreFocusOnShowRef.current = false
      if (options?.focusFrame && !liveVisible.current) {
        frame.current?.focus()
      }
    } else {
      focusFrameOnHideRef.current = false
      if (options?.restoreFocus) restoreFocusOnShowRef.current = true
    }
    setOverlay(next)
  }
  useEffect(() => { invalidate.current() }, [visible])
  const translateRequest = (request: unknown) => {
    if (request && typeof request === 'object' && 'method' in request && request.method === 'extensions' && 'input' in request && request.input && typeof request.input === 'object' && 'action' in request.input && request.input.action === 'side-panel-bounds' && 'bounds' in request.input && 'id' in request.input && typeof request.input.id === 'string') {
      panelId.current = request.input.id; panelBounds.current = request.input.bounds
      if (clippedBounds(frame.current, panelBounds.current, true)) panelPageBounds.current = panelBounds.current
      const bounds = clippedBounds(frame.current, panelBounds.current, liveVisible.current)
      sent.current.panel = JSON.stringify([panelId.current, bounds])
      if (syncState.current.panelPending) syncState.current.verifyPanelAfterPending = true
      invalidate.current()
      return { ...request, input: { ...request.input, bounds } }
    }
    if (request && typeof request === 'object' && 'method' in request && request.method === 'extensions' && 'input' in request && request.input && typeof request.input === 'object' && 'action' in request.input && request.input.action === 'activate' && 'anchor' in request.input) {
      return { ...request, input: { ...request.input, anchor: clippedBounds(frame.current, request.input.anchor, true) } }
    }
    if (!request || typeof request !== 'object' || !('input' in request) || !request.input || typeof request.input !== 'object' || !('bounds' in request.input)) return request
    localBounds.current = request.input.bounds
    selectedTab.current = 'tabId' in request.input ? request.input.tabId : undefined
    if (clippedBounds(frame.current, request.input.bounds, true)) pageBounds.current = request.input.bounds
    const bounds = clippedBounds(frame.current, request.input.bounds, liveVisible.current)
    sent.current.page = JSON.stringify([selectedTab.current, bounds])
    if (syncState.current.pagePending) syncState.current.verifyPageAfterPending = true
    invalidate.current()
    return { ...request, input: { ...request.input, bounds } }
  }
  const translateResponse = (value: unknown): unknown => {
    if (value && typeof value === 'object' && 'sidePanel' in value && !value.sidePanel) panelPageBounds.current = null
    if (value && typeof value === 'object' && 'sidePanelFrame' in value) return { ...value, sidePanelFrame: translateResponse(value.sidePanelFrame) }
    if (!frame.current || !value || typeof value !== 'object' || !('presentation' in value) || !value.presentation || typeof value.presentation !== 'object') return value
    const placement = value.presentation as Record<string, unknown>
    if (!['x', 'y', 'width', 'height'].every(key => typeof placement[key] === 'number' && Number.isFinite(placement[key]))) return value
    const rect = frame.current.getBoundingClientRect(), sx = rect.width / frame.current.clientWidth, sy = rect.height / frame.current.clientHeight
    if (!(sx > 0 && sy > 0)) return value
    return { ...value, presentation: { x: (Number(placement.x) - rect.left) / sx, y: (Number(placement.y) - rect.top) / sy, width: Number(placement.width) / sx, height: Number(placement.height) / sy } }
  }
  useEffect(() => {
    if (!document.capabilities?.browserV1 || !window.workbench?.extensionsWorkbenchRequest) return
    let active = true, raf = 0
    let observedAncestors: Element[] = []
    let observedBoxes: Element[] = []
    let lastPageKey = ''
    let lastSideKey = ''
    const activeTransitions = new Set<EventTarget>()
    const hasViewportTarget = () => Boolean(
      localBounds.current
      || panelBounds.current
      || panelId.current
      || restoreFocusOnShowRef.current
      || focusFrameOnHideRef.current
      || syncState.current.pagePending
      || syncState.current.panelPending
      || sent.current.page === ''
      || sent.current.page !== JSON.stringify([selectedTab.current, null]),
    )
    const schedule = () => { if (active && !raf) raf = requestAnimationFrame(sync) }
    const scheduleIfActive = () => { if (hasViewportTarget()) schedule() }
    const observer = new ResizeObserver(scheduleIfActive)
    const position = new MutationObserver(scheduleIfActive)
    const refreshObservers = () => {
      const nextAncestors: Element[] = []
      for (let node = frame.current?.parentElement ?? null; node; node = node.parentElement) {
        nextAncestors.push(node)
      }
      const ancestorsChanged = nextAncestors.length !== observedAncestors.length
        || nextAncestors.some((node, index) => node !== observedAncestors[index])
      if (ancestorsChanged) {
        position.disconnect()
        // Floating moves, zoom overlays, and reparenting between parking/dock/expanded
        // change ancestor coordinates without resizing the iframe itself.
        for (const node of nextAncestors) {
          position.observe(node, { attributes: true, attributeFilter: ['style', 'class', 'data-closed', 'data-zoom'] })
        }
        observedAncestors = nextAncestors
      }
      const nextBoxes: Element[] = []
      if (frame.current) {
        nextBoxes.push(frame.current)
        for (const selector of ['.hbs-workbench-dock-motion', '.hbs-zoom-motion', '.hbs-shell-workspace']) {
          const match = frame.current.closest(selector)
          if (match && !nextBoxes.includes(match)) nextBoxes.push(match)
        }
      }
      const boxesChanged = nextBoxes.length !== observedBoxes.length
        || nextBoxes.some((node, index) => node !== observedBoxes[index])
      if (boxesChanged) {
        for (const node of observedBoxes) {
          if (!nextBoxes.includes(node)) observer.unobserve(node)
        }
        for (const node of nextBoxes) {
          if (!observedBoxes.includes(node)) observer.observe(node)
        }
        observedBoxes = nextBoxes
      }
      return ancestorsChanged
    }
    const isRelevantTransitionTarget = (target: EventTarget | null): target is Element => {
      if (!(target instanceof Element) || !frame.current) return false
      if (target === frame.current || target.contains(frame.current)) return true
      const workspace = frame.current.closest('.hbs-shell-workspace')
      return Boolean(workspace && workspace.contains(target))
    }
    const onTransitionStart = (event: Event) => {
      if (!hasViewportTarget() || !isRelevantTransitionTarget(event.target)) return
      activeTransitions.add(event.target)
      schedule()
    }
    const onTransitionFinish = (event: Event) => {
      if (event.target) activeTransitions.delete(event.target)
      if (hasViewportTarget() && isRelevantTransitionTarget(event.target)) schedule()
    }
    const sync = () => {
      raf = 0
      if (!active) return
      if (!hasViewportTarget()) {
        activeTransitions.clear()
        return
      }
      for (const target of activeTransitions) {
        if (!(target instanceof Element) || !target.isConnected) {
          activeTransitions.delete(target)
        } else if (typeof target.getAnimations === 'function' && !target.getAnimations().some(animation => animation.playState === 'running')) {
          activeTransitions.delete(target)
        }
      }
      const reparented = refreshObservers()
      const bounds = clippedBounds(frame.current, localBounds.current, liveVisible.current), key = JSON.stringify([selectedTab.current, bounds])
      const pageMoved = lastPageKey !== '' && lastPageKey !== key
      lastPageKey = key
      const shouldRestoreFocus = bounds !== null && restoreFocusOnShowRef.current
      if (!syncState.current.pagePending && (sent.current.page !== key || shouldRestoreFocus)) {
        const shouldFocusFrame = bounds === null && focusFrameOnHideRef.current
        if (bounds === null) focusFrameOnHideRef.current = false
        if (shouldRestoreFocus) restoreFocusOnShowRef.current = false
        sent.current.page = key
        syncState.current.pagePending = true
        void window.workbench.extensionsWorkbenchRequest({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url,
          capability: 'browserV1', request: { method: 'setBounds', input: { bounds, ...(typeof selectedTab.current === 'string' ? { tabId: selectedTab.current } : {}), ...(shouldRestoreFocus ? { focus: true } : {}) } } })
          .then(() => {
            if (active && shouldFocusFrame) {
              frame.current?.focus()
            }
          })
          .catch(() => undefined)
          .finally(() => {
            syncState.current.pagePending = false
            if (syncState.current.verifyPageAfterPending) {
              syncState.current.verifyPageAfterPending = false
              sent.current.page = ''
            }
            scheduleIfActive()
          })
      }
      const sideBounds = clippedBounds(frame.current, panelBounds.current, liveVisible.current), sideKey = JSON.stringify([panelId.current, sideBounds])
      const sideMoved = lastSideKey !== '' && lastSideKey !== sideKey
      lastSideKey = sideKey
      if (panelId.current && !syncState.current.panelPending && sideKey !== sent.current.panel) {
        sent.current.panel = sideKey
        syncState.current.panelPending = true
        void window.workbench.extensionsWorkbenchRequest({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url,
          capability: 'browserV1', request: { method: 'extensions', input: { action: 'side-panel-bounds', id: panelId.current, bounds: sideBounds } } })
          .catch(() => undefined)
          .finally(() => {
            syncState.current.panelPending = false
            if (syncState.current.verifyPanelAfterPending) {
              syncState.current.verifyPanelAfterPending = false
              sent.current.panel = ''
            }
            scheduleIfActive()
          })
      }
      // Continue tracking on rAF while layout transitions or reparented containers settle.
      if (hasViewportTarget() && (reparented || pageMoved || sideMoved || activeTransitions.size > 0)) {
        schedule()
      }
    }
    invalidate.current = schedule
    refreshObservers()
    window.addEventListener('resize', scheduleIfActive)
    window.addEventListener('scroll', scheduleIfActive, true)
    window.addEventListener('focus', scheduleIfActive)
    window.addEventListener('transitionrun', onTransitionStart, true)
    window.addEventListener('transitionstart', onTransitionStart, true)
    window.addEventListener('transitionend', onTransitionFinish, true)
    window.addEventListener('transitioncancel', onTransitionFinish, true)
    globalThis.document?.addEventListener('visibilitychange', scheduleIfActive)
    schedule()
    return () => {
      active = false; cancelAnimationFrame(raf); observer.disconnect(); position.disconnect()
      activeTransitions.clear()
      focusFrameOnHideRef.current = false
      restoreFocusOnShowRef.current = false
      syncState.current.pagePending = false
      syncState.current.panelPending = false
      syncState.current.verifyPageAfterPending = false
      syncState.current.verifyPanelAfterPending = false
      invalidate.current = () => {}
      window.removeEventListener('resize', scheduleIfActive)
      window.removeEventListener('scroll', scheduleIfActive, true)
      window.removeEventListener('focus', scheduleIfActive)
      window.removeEventListener('transitionrun', onTransitionStart, true)
      window.removeEventListener('transitionstart', onTransitionStart, true)
      window.removeEventListener('transitionend', onTransitionFinish, true)
      window.removeEventListener('transitioncancel', onTransitionFinish, true)
      globalThis.document?.removeEventListener('visibilitychange', scheduleIfActive)
      sent.current = { page: '', panel: '' }
      if (panelId.current) void window.workbench.extensionsWorkbenchRequest({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url, capability: 'browserV1', request: { method: 'extensions', input: { action: 'side-panel-bounds', id: panelId.current, bounds: null } } }).catch(() => undefined)
      localBounds.current = null; pageBounds.current = null; panelBounds.current = null; panelPageBounds.current = null; panelId.current = undefined
    }
  }, [document.url])
  useEffect(() => { setOverlay(false) }, [document.url])
  return { translateRequest, translateResponse, visible, setOverlay: setOverlayState }
}

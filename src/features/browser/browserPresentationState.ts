// SPDX-License-Identifier: MPL-2.0
import { useWorkbenchStore } from '@/store'
import type { BrowserPageTarget, BrowserPresentationReceipt } from '@shared/browser/browserPresentation'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import { browserPageSurface, browserSurfaceTarget, isBrowserPageSurface } from './browserPageSurface'
import { browserPageViews, readBrowserPageState, isBrowserSessionInTree } from './browserPageState'
import { prepareBrowserContinuation } from './browserTaskContinuation'
import {
  closeStudioSurface,
  getActiveStudioSurface,
  getStudioProjectState,
  openStudioSurface,
  resolveForegroundStudioSessionId,
  syncStudioDynamicSurfaces,
} from '@/features/extensions/studioProjectSessionState'

function foregroundPresentationTarget(storeState = useWorkbenchStore.getState()) {
  const studio = getStudioProjectState()
  if (studio.activeProject && studio.foregroundRouteActive) {
    const collectionId = studio.activeProject.collectionId
    return {
      kind: 'studio' as const,
      collectionId,
      sessionId: resolveForegroundStudioSessionId(storeState.sessions, studio),
      dockOpen: studio.dockOpen,
      activeSurface: getActiveStudioSurface(collectionId, studio),
    }
  }
  const panel = storeState.workbenchPanel
  return {
    kind: 'main' as const,
    collectionId: null,
    sessionId: storeState.currentSessionId,
    dockOpen: panel.open,
    activeSurface: panel.placement === 'expanded' ? panel.expandedSurface : panel.activeSurface,
  }
}

const preferences = new Map<string, { suppressed: boolean; following?: string }>()
interface PendingPresentation { phase: 'opening' | 'waiting' | 'settling' }
const presenting = new Map<string, PendingPresentation>()
let programmatic = 0
let viewRevision = 0
function changeView(action: () => void) { programmatic += 1; try { action() } finally { programmatic -= 1 } }
function preference(sessionId: string) {
  let value = preferences.get(sessionId)
  if (!value) { value = { suppressed: false }; preferences.set(sessionId, value) }
  return value
}
export function observeBrowserViewChoices(initial = useWorkbenchStore.getState()) {
  const observe = (next: ReturnType<typeof useWorkbenchStore.getState>, previous: ReturnType<typeof useWorkbenchStore.getState>) => {
    if (programmatic) return
    if (next.currentSessionId !== previous.currentSessionId || next.workbenchPanel.open !== previous.workbenchPanel.open || next.workbenchPanel.activeSurface !== previous.workbenchPanel.activeSurface || next.workbenchPanel.placement !== previous.workbenchPanel.placement || next.workbenchPanel.expandedSurface !== previous.workbenchPanel.expandedSurface) {
      viewRevision += 1
      if (previous.currentSessionId) preference(previous.currentSessionId).following = undefined
      if (next.currentSessionId === previous.currentSessionId && next.currentSessionId) {
        const panel = next.workbenchPanel
        const surface = panel.placement === 'expanded' ? panel.expandedSurface : panel.activeSurface
        const previousPanel = previous.workbenchPanel
        const previousSurface = previousPanel.placement === 'expanded' ? previousPanel.expandedSurface : previousPanel.activeSurface
        const browserView = panel.open && surface && (isBrowserPageSurface(surface) || surface === 'browser')
        const previousBrowserView = previousPanel.open && previousSurface && (isBrowserPageSurface(previousSurface) || previousSurface === 'browser')
        // Reopening a browser view restores presentation. A manual page switch
        // still takes precedence over model follow/reveal until explicit viewing.
        if (browserView && !previousBrowserView) preference(next.currentSessionId).suppressed = false
        else if (!browserView || surface !== previousSurface) preference(next.currentSessionId).suppressed = true
      }
      const browser = readBrowserPageState()
      if (browser) synchronizePresentations(browser)
    }
  }
  observe(useWorkbenchStore.getState(), initial)
  return useWorkbenchStore.subscribe(observe)
}
export async function showBrowserPage(target: BrowserPageTarget, options: { follow?: boolean; model?: boolean; studioCollectionId?: string } = {}): Promise<BrowserPresentationReceipt['reason']> {
  const page = browserPageViews(readBrowserPageState()).find(value => value.surface === browserPageSurface(target))
  if (!page) return 'target_unavailable'
  const before = useWorkbenchStore.getState(), revision = viewRevision
  const owner = foregroundPresentationTarget(before)
  const effectiveSessionId = owner.sessionId
  if (options.model && effectiveSessionId && preference(effectiveSessionId).suppressed) return 'deferred_by_user'
  if (target.engine === 'embedded') await window.workbench.browserWorkbenchSelectTab({ tabId: target.tabId })
  const afterOwner = foregroundPresentationTarget(useWorkbenchStore.getState())
  if (options.model && afterOwner.sessionId !== effectiveSessionId) return 'deferred_background_session'
  if (options.model && revision !== viewRevision) return 'deferred_by_user'
  const targetStudioId = options.studioCollectionId ?? (afterOwner.kind === 'studio' ? afterOwner.collectionId : undefined)
  if (targetStudioId) {
    changeView(() => openStudioSurface(targetStudioId, page.surface))
  } else {
    changeView(() => before.openWorkbenchSurface(page.surface, before.workbenchPanel.placement === 'expanded' ? { placement: 'expanded' } : undefined))
  }
  if (effectiveSessionId) {
    const choice = preference(effectiveSessionId)
    choice.suppressed = false
    choice.following = options.follow ? page.control?.owner.sessionId ?? page.sessionId ?? undefined : undefined
  }
  return 'displayed'
}
export function isFollowingBrowser(sessionId: string | null): boolean {
  const root = foregroundPresentationTarget().sessionId
  return Boolean(root && sessionId && preference(root).following === sessionId)
}
export async function controlBrowserPageFromUi(target: BrowserPageTarget, action: 'pause' | 'takeover' | 'resume' | 'finish') {
  const page = browserPageViews(readBrowserPageState()).find(page => page.surface === browserPageSurface(target))
  const continuation = action === 'resume' ? await prepareBrowserContinuation(page?.control?.owner, target) : null
  const resumed = await window.workbench.browserWorkbenchControlPage({ target, action })
  if (continuation) await continuation(resumed)
}

/** Resource discovery registers pages without changing a user's current view. */
export function synchronizeBrowserPages(browser: BrowserWorkbenchState) {
  const pages = browserPageViews(browser), available = new Set(pages.map(page => page.surface))
  changeView(() => useWorkbenchStore.setState(state => {
    const panel = state.workbenchPanel
    const kept = panel.tabs.filter(surface => !isBrowserPageSurface(surface) || available.has(surface))
    const tabs = [...kept, ...pages.filter(page => page.available && !kept.includes(page.surface) && (
      page.target.engine === 'companion'
        ? Boolean(page.control && page.control.phase !== 'ended' && (page.control.owner.rootSessionId === state.currentSessionId || isBrowserSessionInTree(page.sessionId, state.currentSessionId)))
        : (page.sessionId === null || page.control?.owner.rootSessionId === state.currentSessionId || isBrowserSessionInTree(page.sessionId, state.currentSessionId))
    )).map(page => page.surface)]
    if (browser.controlSessions?.some(session => isBrowserSessionInTree(session.sessionId, state.currentSessionId) && !session.capabilities?.stablePages) && !tabs.includes('browser')) tabs.push('browser')
    let active = panel.activeSurface, expanded = panel.expandedSurface
    const selected = browser.activeTabId ? browserPageSurface({ engine: 'embedded', tabId: browser.activeTabId }) : null
    // A user-created legacy Browser entry is replaced by its concrete selected page.
    if (selected && tabs.includes('browser')) {
      tabs.splice(tabs.indexOf('browser'), 1)
      if (active === 'browser') active = selected
      if (expanded === 'browser') expanded = selected
    }
    if (active && !tabs.includes(active)) active = tabs[0] ?? null
    if (!active && !panel.open) active = tabs[0] ?? null
    if (expanded && !tabs.includes(expanded)) expanded = active
    if (tabs.length === panel.tabs.length && tabs.every((value, index) => value === panel.tabs[index]) && active === panel.activeSurface && expanded === panel.expandedSurface) return state
    return { workbenchPanel: { ...panel, tabs, activeSurface: active, expandedSurface: expanded, ...(panel.placement === 'expanded' && !expanded ? { placement: 'docked' as const } : {}) } }
  }))
  const studio = getStudioProjectState()
  if (studio.activeProject && studio.foregroundRouteActive) {
    const studioSessionId = resolveForegroundStudioSessionId(useWorkbenchStore.getState().sessions, studio)
    syncStudioDynamicSurfaces(studio.activeProject.collectionId, { studioSessionId, browserState: browser })
  }
  const current = useWorkbenchStore.getState()
  const owner = foregroundPresentationTarget(current)
  const choice = owner.sessionId ? preference(owner.sessionId) : null
  if (choice?.following && owner.dockOpen) {
    const target = pages.filter(page => page.control?.owner.sessionId === choice.following && page.control?.phase === 'running').at(-1)
    if (target && owner.activeSurface !== target.surface) void showBrowserPage(target.target, { model: true, follow: true }).catch(error => current.addToast({ type: 'error', message: String(error) }))
  }
  synchronizePresentations(browser)
}

function settlePresentation(id: string, reason: BrowserPresentationReceipt['reason']) {
  const pending = presenting.get(id)
  if (!pending || pending.phase === 'settling') return
  pending.phase = 'settling'
  void window.workbench.browserWorkbenchPresentationResult({ requestId: id, reason }).catch(error => {
    if (presenting.get(id) === pending) {
      pending.phase = 'waiting'
      const request = readBrowserPageState()?.presentations?.find(request => request.id === id)
      const deferred = request && presentationDeferral(request.sessionId)
      if (reason === 'displayed' && deferred) settlePresentation(id, deferred)
    }
    useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) })
  })
}

function presentationDeferral(sessionId: string) {
  const owner = foregroundPresentationTarget()
  return sessionId !== owner.sessionId ? 'deferred_background_session'
    : preference(sessionId).suppressed ? 'deferred_by_user' : undefined
}

/** Reconcile user choices immediately, without waiting for another native viewport event. */
function synchronizePresentations(browser: BrowserWorkbenchState) {
  const current = useWorkbenchStore.getState()
  const owner = foregroundPresentationTarget(current)
  for (const id of presenting.keys()) if (!browser.presentations?.some(request => request.id === id)) presenting.delete(id)
  for (const request of browser.presentations ?? []) {
    const pending = presenting.get(request.id)
    if (pending?.phase === 'settling') continue
    const deferred = presentationDeferral(request.sessionId)
    if (deferred) {
      if (!pending) presenting.set(request.id, { phase: 'waiting' })
      settlePresentation(request.id, deferred)
      continue
    }
    const targetSurface = browserPageSurface(request.target)
    const viewed = owner.dockOpen && owner.activeSurface === targetSurface
    if (pending) {
      if (pending.phase === 'waiting' && request.target.engine === 'embedded' && viewed && browser.visible && browser.activeTabId === request.target.tabId) {
        settlePresentation(request.id, 'displayed')
      }
      continue
    }
    const opening: PendingPresentation = { phase: 'opening' }
    presenting.set(request.id, opening)
    void (async () => {
      const reason = await showBrowserPage(request.target, { model: true, follow: request.follow })
      if (presenting.get(request.id) !== opening || opening.phase !== 'opening') return
      opening.phase = 'waiting'
      if (reason !== 'displayed') settlePresentation(request.id, reason)
      else {
        const latest = readBrowserPageState()
        if (latest) synchronizePresentations(latest)
      }
      // The visible native viewport or the headless frame consumer acknowledges actual display.
    })().catch(error => {
      if (presenting.get(request.id) !== opening || opening.phase !== 'opening') return
      current.addToast({ type: 'error', message: String(error) })
      settlePresentation(request.id, 'target_unavailable')
    })
  }
}

export async function closeBrowserPage(surface: string, options?: { studioCollectionId?: string }) {
  const target = browserSurfaceTarget(surface)
  if (!target) return
  const state = useWorkbenchStore.getState(), page = browserPageViews(readBrowserPageState()).find(page => page.surface === surface)
  const owner = foregroundPresentationTarget(state)
  if (owner.sessionId) { const choice = preference(owner.sessionId); choice.suppressed = true; choice.following = undefined }
  if (page?.available) {
    if (target.engine === 'embedded') await window.workbench.browserWorkbenchClose({ tabId: target.tabId })
    else if (target.engine === 'companion') {
      if (page.managed) await window.workbench.browserWorkbenchControlPage({ target, action: 'close' })
      else if (page.control && page.control.phase !== 'ended') await window.workbench.browserWorkbenchControlPage({ target, action: 'finish' })
    } else await window.workbench.browserWorkbenchControlPage({ target, action: 'close' })
  }
  if (isBrowserPageSurface(surface)) {
    const targetStudioId = options?.studioCollectionId ?? (owner.kind === 'studio' ? owner.collectionId : undefined)
    if (targetStudioId) changeView(() => closeStudioSurface(targetStudioId, surface))
    else changeView(() => state.closeWorkbenchSurface(surface))
  }
}

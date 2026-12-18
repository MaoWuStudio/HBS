// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import type { BrowserPageTarget, BrowserControlState } from '@shared/browser/browserPresentation'
import { browserPageSurface } from './browserPageSurface'
import { getBrowserWorkbenchState, onBrowserWorkbenchStateChanged } from './browserWorkbenchBridge'
import { useWorkbenchStore } from '@/store'
import { getSessionParentSessionId } from '@/features/sessions/sessionVisibility'

let state: BrowserWorkbenchState | null = null
const listeners = new Set<() => void>()
let release: (() => void) | undefined
let generation = 0
export function acceptBrowserPageState(next: BrowserWorkbenchState) {
  if (state && next.revision < state.revision) return
  state = next
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!release) {
    const current = ++generation
    release = onBrowserWorkbenchStateChanged(acceptBrowserPageState)
    void getBrowserWorkbenchState().then(next => { if (current === generation) acceptBrowserPageState(next) }).catch(error => console.error('[Browser pages]', error))
  }
  return () => { listeners.delete(listener); if (!listeners.size) { release?.(); release = undefined; state = null; generation += 1 } }
}
const idleSubscribe = () => () => {}
const emptySnapshot = () => null
export function useBrowserPageState(enabled = true) { return useSyncExternalStore(enabled ? subscribe : idleSubscribe, enabled ? readBrowserPageState : emptySnapshot) }
export function readBrowserPageState() { return state }

export function isBrowserSessionInTree(sessionId: string | null, rootId: string | null): boolean {
  const state = useWorkbenchStore.getState(), visited = new Set<string>()
  let current = sessionId
  while (current && !visited.has(current)) {
    if (current === rootId) return true
    visited.add(current)
    const session = state.sessions.find(entry => entry.id === current)
    current = session ? getSessionParentSessionId(session) : null
  }
  return false
}

export interface BrowserPageView {
  target: BrowserPageTarget
  surface: ReturnType<typeof browserPageSurface>
  title: string
  url: string | null
  sessionId: string | null
  workspaceId?: string | null
  faviconUrl?: string
  control?: BrowserControlState
  available: boolean
  privatePage?: boolean
  action?: string
  companionBrowser?: 'chrome' | 'edge'
  companionProfileName?: string
  managed?: boolean
}
export function browserPageViews(value: BrowserWorkbenchState | null): BrowserPageView[] {
  if (!value?.enabled) return []
  return [
    ...value.tabs.map(tab => {
      const target = { engine: 'embedded' as const, tabId: tab.id }
      return { target, surface: browserPageSurface(target), title: tab.title || tab.url || '', url: tab.url, sessionId: tab.sessionId, workspaceId: tab.workspaceId, faviconUrl: tab.faviconUrl, control: tab.control, available: true, privatePage: tab.privatePage, action: tab.automation?.action }
    }),
    ...(value.controlSessions ?? []).flatMap(session => session.connectionId && session.capabilities?.stablePages ? session.tabs.map(tab => {
      const target = { engine: 'headless' as const, sessionId: session.sessionId, connectionId: session.connectionId!, tabId: tab.id }
      return { target, surface: browserPageSurface(target), title: tab.title || tab.url, url: tab.url, sessionId: session.sessionId, faviconUrl: tab.faviconUrl, control: (session.controlledTabId ? session.controlledTabId === tab.id : tab.active) ? session.control : undefined, available: session.connected, privatePage: tab.privatePage, action: session.activity.action }
    }) : []),
    ...(value.companion?.profiles ?? []).flatMap(profile => profile.tabs.map(tab => ({
      target: tab.target,
      surface: browserPageSurface(tab.target),
      title: tab.title || tab.url || '',
      url: tab.url,
      sessionId: tab.control?.owner.sessionId ?? null,
      faviconUrl: tab.faviconUrl,
      control: tab.control,
      available: true,
      companionBrowser: tab.browser,
      companionProfileName: tab.profileName,
      managed: tab.managed,
    }))),
  ]
}

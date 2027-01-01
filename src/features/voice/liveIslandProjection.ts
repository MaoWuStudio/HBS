// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { LiveIslandSnapshot, LiveIslandWatch } from '@shared/live/liveIslandState'
import type { LiveVoiceRuntimeSnapshot } from './liveVoiceController'

let hostVisible = false
let delayCall: string | undefined
let startingSession: string | undefined
let callDelay: LiveIslandSnapshot['delayHint']
let inPageWatch: LiveIslandWatch | null = null
let desktopLabel = ''
let desktopSession: string | null = null
let unsubscribeIsland: (() => void) | undefined
const hostListeners = new Set<() => void>()
function subscribeHost(listener: () => void) {
  hostListeners.add(listener)
  if (hostListeners.size === 1 && typeof window !== 'undefined') {
    let disposed = false
    let received = false
    const update = (state: LiveIslandSnapshot) => {
      if (disposed) return
      received = true
      const watch = state.hostVisible ? null : state.watch
      const delay = !state.hostVisible && state.call ? state.delayHint : undefined
      const owner = delay ? state.call?.callId : undefined
      const starting = state.delayHint === 'local-starting' && state.call?.status === 'connecting'
        ? state.call.owner.sessionId : undefined
      const desktop = state.desktopControl
      const label = state.phase === 'paused' ? '已暂停'
        : state.phase === 'compacting' ? '正在压缩上下文'
        : state.phase !== 'working' || desktop?.waitingForInput ? ''
        : desktop?.scrolling ? desktop.activeStepTitle || '正在滚动' : desktop?.waitingForScene ? '等待画面' : ''
      const session = state.phase === 'compacting' ? state.call?.owner.sessionId ?? null : desktop?.rootSessionId ?? null
      if (hostVisible === state.hostVisible && inPageWatch?.watchId === watch?.watchId
        && desktopLabel === label && desktopSession === session && callDelay === delay && delayCall === owner
        && startingSession === starting) return
      callDelay = delay
      delayCall = owner
      startingSession = starting
      desktopLabel = label
      desktopSession = session
      hostVisible = state.hostVisible === true
      inPageWatch = watch
      for (const notify of hostListeners) notify()
    }
    const off = window.workbench?.onLiveIslandStateChanged?.(update)
    void window.workbench?.getLiveIslandState?.().then(state => { if (!received) update(state) }).catch(() => {})
    unsubscribeIsland = () => {
      disposed = true; off?.(); hostVisible = false; inPageWatch = null; desktopLabel = ''; desktopSession = null
      delayCall = undefined
      callDelay = undefined
      startingSession = undefined
    }
  }
  return () => {
    hostListeners.delete(listener)
    if (!hostListeners.size) unsubscribeIsland?.()
  }
}

export function hasHostLiveDynamicIsland() { return hostVisible }

export function useHostLiveDynamicIsland() {
  return useSyncExternalStore(subscribeHost, hasHostLiveDynamicIsland, () => false)
}

export function useLiveCallDelay({ callId, status, sessionId }: LiveVoiceRuntimeSnapshot) {
  return useSyncExternalStore(subscribeHost, () => {
    // During startup the renderer has the bound session, but no call ID until the handshake resolves.
    if (status === 'connecting' && !callId && startingSession === (sessionId ?? '')) return 'local-starting' as const
    return callId === delayCall && callDelay !== 'local-starting' ? callDelay : undefined
  }, () => undefined)
}

export function useInPageLiveWatch() {
  return useSyncExternalStore(subscribeHost, () => inPageWatch, () => null)
}

export function useLiveDesktopLabel(sessionId: string | null) {
  return useSyncExternalStore(subscribeHost, () => sessionId && sessionId === desktopSession ? desktopLabel : '', () => '')
}

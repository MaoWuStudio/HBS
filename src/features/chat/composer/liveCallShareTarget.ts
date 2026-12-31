// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { LiveVideoSource } from '@shared/contracts/voiceRouting'

export type LiveShareScopePreference = 'screen' | 'window'
export interface LiveShareTargetPreference {
  readonly scope: LiveShareScopePreference
  readonly screenId?: string
  readonly screenName?: string
  readonly windowId?: string
  readonly windowName?: string
}

const SHARE_TARGET_PREFERENCE = 'hbs.voice.liveShareTarget.v1'
const DEFAULT_SHARE_TARGET: LiveShareTargetPreference = Object.freeze({ scope: 'screen' })
let cachedShareTargetRaw: string | null | undefined
let cachedShareTarget: LiveShareTargetPreference = DEFAULT_SHARE_TARGET
const shareTargetListeners = new Set<() => void>()

function parseShareTargetPreference(raw: string | null): LiveShareTargetPreference {
  if (!raw) return DEFAULT_SHARE_TARGET
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_SHARE_TARGET
    const record = parsed as Record<string, unknown>
    const scope: LiveShareScopePreference = record.scope === 'window' ? 'window' : 'screen'
    const screenId = typeof record.screenId === 'string' && record.screenId ? record.screenId : undefined
    const screenName = typeof record.screenName === 'string' && record.screenName ? record.screenName : undefined
    const windowId = typeof record.windowId === 'string' && record.windowId ? record.windowId : undefined
    const windowName = typeof record.windowName === 'string' && record.windowName ? record.windowName : undefined
    return Object.freeze({
      scope,
      ...(screenId ? { screenId } : {}),
      ...(screenName ? { screenName } : {}),
      ...(windowId ? { windowId } : {}),
      ...(windowName ? { windowName } : {}),
    })
  } catch {
    return DEFAULT_SHARE_TARGET
  }
}

export function readLiveShareTargetPreference(): LiveShareTargetPreference {
  try {
    const raw = window.localStorage.getItem(SHARE_TARGET_PREFERENCE)
    if (raw === cachedShareTargetRaw) return cachedShareTarget
    cachedShareTargetRaw = raw
    cachedShareTarget = parseShareTargetPreference(raw)
    return cachedShareTarget
  } catch {
    return cachedShareTarget
  }
}

export function setLiveShareTargetPreference(patch: Partial<LiveShareTargetPreference>): void {
  const current = readLiveShareTargetPreference()
  const next: LiveShareTargetPreference = Object.freeze({
    scope: patch.scope ?? current.scope,
    ...(patch.screenId !== undefined ? (patch.screenId ? { screenId: patch.screenId } : {}) : current.screenId ? { screenId: current.screenId } : {}),
    ...(patch.screenName !== undefined ? (patch.screenName ? { screenName: patch.screenName } : {}) : current.screenName ? { screenName: current.screenName } : {}),
    ...(patch.windowId !== undefined ? (patch.windowId ? { windowId: patch.windowId } : {}) : current.windowId ? { windowId: current.windowId } : {}),
    ...(patch.windowName !== undefined ? (patch.windowName ? { windowName: patch.windowName } : {}) : current.windowName ? { windowName: current.windowName } : {}),
  })
  if (
    next.scope === current.scope
    && next.screenId === current.screenId
    && next.screenName === current.screenName
    && next.windowId === current.windowId
    && next.windowName === current.windowName
  ) {
    return
  }
  const serialized = JSON.stringify(next)
  cachedShareTarget = next
  try {
    window.localStorage.setItem(SHARE_TARGET_PREFERENCE, serialized)
    cachedShareTargetRaw = serialized
  } catch {
    cachedShareTargetRaw = undefined
  }
  for (const listener of [...shareTargetListeners]) listener()
}

function subscribeShareTargetPreference(notify: () => void): () => void {
  shareTargetListeners.add(notify)
  function onStorage(event: StorageEvent) {
    if (event.key !== SHARE_TARGET_PREFERENCE && event.key !== null) return
    cachedShareTargetRaw = undefined
    notify()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener('storage', onStorage)
    shareTargetListeners.delete(notify)
  }
}

export function useLiveShareTargetPreference() {
  const target = useSyncExternalStore(
    subscribeShareTargetPreference,
    readLiveShareTargetPreference,
    () => DEFAULT_SHARE_TARGET,
  )
  return {
    target,
    setScope: (scope: LiveShareScopePreference) => setLiveShareTargetPreference({ scope }),
    selectSource: (source: LiveVideoSource) => {
      if (source.kind === 'window') {
        setLiveShareTargetPreference({ scope: 'window', windowId: source.id, windowName: source.name })
      } else if (source.kind === 'screen') {
        setLiveShareTargetPreference({ scope: 'screen', screenId: source.id, screenName: source.name })
      }
    },
  }
}

export function resolveRememberedLiveVideoSource(
  pref: LiveShareTargetPreference,
  sources: readonly LiveVideoSource[],
): LiveVideoSource | undefined {
  const screens = sources.filter(item => item.kind === 'screen')
  const windows = sources.filter(item => item.kind === 'window')
  if (pref.scope === 'window') {
    return (pref.windowId ? windows.find(item => item.id === pref.windowId) : undefined)
      ?? (pref.windowName ? windows.find(item => item.name === pref.windowName) : undefined)
      ?? windows[0]
      ?? screens.find(item => item.primary)
      ?? screens[0]
  }
  return (pref.screenId ? screens.find(item => item.id === pref.screenId) : undefined)
    ?? screens.find(item => item.primary)
    ?? screens[0]
    ?? windows[0]
}

let cachedPreviewFetcher: unknown
let cachedPreviewSources: LiveVideoSource[] = []
let inFlightPreviewSources: Promise<LiveVideoSource[]> | undefined

export function readCachedLiveVideoPreviewSources(): readonly LiveVideoSource[] {
  const fetcher = typeof window !== 'undefined' ? window.workbench?.liveVideoSources : undefined
  if (typeof fetcher !== 'function' || cachedPreviewFetcher !== fetcher) return []
  return cachedPreviewSources
}

export function getInFlightLiveVideoPreviewSources(): Promise<LiveVideoSource[]> | undefined {
  const fetcher = typeof window !== 'undefined' ? window.workbench?.liveVideoSources : undefined
  if (typeof fetcher !== 'function' || cachedPreviewFetcher !== fetcher) return undefined
  return inFlightPreviewSources
}

export function fetchLiveVideoPreviewSources(): Promise<LiveVideoSource[]> {
  const fetcher = typeof window !== 'undefined' ? window.workbench?.liveVideoSources : undefined
  if (typeof fetcher !== 'function') return Promise.resolve([])
  if (cachedPreviewFetcher !== fetcher) {
    cachedPreviewFetcher = fetcher
    cachedPreviewSources = []
    inFlightPreviewSources = undefined
  }
  if (inFlightPreviewSources) return inFlightPreviewSources
  const request = fetcher({ preview: true })
    .then(list => {
      const next = Array.isArray(list) ? list.filter(item => item.kind === 'screen' || item.kind === 'window') : []
      if (cachedPreviewFetcher === fetcher) cachedPreviewSources = next
      return next
    })
    .catch(() => (cachedPreviewFetcher === fetcher ? cachedPreviewSources : []))
    .finally(() => {
      if (inFlightPreviewSources === request) inFlightPreviewSources = undefined
    })
  inFlightPreviewSources = request
  return request
}

export function resetLiveCallShareTargetForTests(): void {
  cachedShareTargetRaw = undefined
  cachedShareTarget = DEFAULT_SHARE_TARGET
  cachedPreviewFetcher = undefined
  cachedPreviewSources = []
  inFlightPreviewSources = undefined
  try { window.localStorage.removeItem(SHARE_TARGET_PREFERENCE) } catch { /* ignore */ }
}

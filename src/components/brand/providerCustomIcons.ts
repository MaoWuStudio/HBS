// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { isProviderIconDataUrl } from '@shared/contracts/providerConfig'

interface CustomIconSnapshot {
  readonly byId: Readonly<Record<string, string>>
  readonly byDisplayName: Readonly<Record<string, string>>
}

const EMPTY_SNAPSHOT: CustomIconSnapshot = Object.freeze({
  byId: Object.freeze({}),
  byDisplayName: Object.freeze({}),
})

let rawProviders: Record<string, { customIcon?: string; displayName?: string }> = {}
let snapshot: CustomIconSnapshot = EMPTY_SNAPSHOT
const listeners = new Set<() => void>()

function rebuildSnapshot(nextRaw: Record<string, { customIcon?: string; displayName?: string }>) {
  const byId: Record<string, string> = {}
  const nameCounts = new Map<string, number>()
  const nameIcons = new Map<string, string>()

  for (const [id, entry] of Object.entries(nextRaw)) {
    const key = id.trim().toLowerCase()
    if (!key || !isProviderIconDataUrl(entry.customIcon)) continue
    byId[key] = entry.customIcon
    const label = entry.displayName?.trim().toLowerCase()
    if (label) {
      nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1)
      nameIcons.set(label, entry.customIcon)
    }
  }

  const byDisplayName: Record<string, string> = {}
  for (const [label, count] of nameCounts) {
    if (count === 1) {
      byDisplayName[label] = nameIcons.get(label)!
    }
  }

  const prevJson = JSON.stringify(snapshot)
  const nextSnapshot: CustomIconSnapshot = Object.freeze({
    byId: Object.freeze(byId),
    byDisplayName: Object.freeze(byDisplayName),
  })
  rawProviders = nextRaw
  if (JSON.stringify(nextSnapshot) === prevJson) return
  snapshot = nextSnapshot
  for (const listener of listeners) listener()
}

export function syncProviderCustomIcons(
  providers: Readonly<Record<string, { customIcon?: unknown; displayName?: unknown }>> | null | undefined,
): void {
  if (!providers || typeof providers !== 'object') return
  const next: Record<string, { customIcon?: string; displayName?: string }> = {}
  for (const [id, config] of Object.entries(providers)) {
    if (!config || typeof config !== 'object') continue
    const customIcon = isProviderIconDataUrl(config.customIcon) ? config.customIcon : undefined
    const displayName = typeof config.displayName === 'string' ? config.displayName : undefined
    if (customIcon) next[id] = { customIcon, ...(displayName ? { displayName } : {}) }
  }
  rebuildSnapshot(next)
}

export function setProviderCustomIcon(
  id: string,
  config: { customIcon?: unknown; displayName?: unknown } | null | undefined,
): void {
  const trimmed = id.trim()
  if (!trimmed) return
  const next = { ...rawProviders }
  if (config && typeof config === 'object' && isProviderIconDataUrl(config.customIcon)) {
    next[trimmed] = {
      customIcon: config.customIcon,
      ...(typeof config.displayName === 'string' ? { displayName: config.displayName } : {}),
    }
  } else {
    delete next[trimmed]
  }
  rebuildSnapshot(next)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): CustomIconSnapshot {
  return snapshot
}

export function resolveStoredProviderCustomIcon(
  provider?: string,
  current: CustomIconSnapshot = snapshot,
): string | undefined {
  const normalized = provider?.trim().toLowerCase()
  if (!normalized) return undefined
  if (current.byId[normalized]) return current.byId[normalized]
  const firstToken = normalized.split(/\s+/u)[0]
  if (firstToken && current.byId[firstToken]) return current.byId[firstToken]
  return current.byDisplayName[normalized]
}

export function useProviderCustomIcon(provider?: string): string | undefined {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return resolveStoredProviderCustomIcon(provider, current)
}

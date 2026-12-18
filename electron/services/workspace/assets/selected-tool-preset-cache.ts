// SPDX-License-Identifier: MPL-2.0
import type { AssetStoreScope } from '@shared/assets/assetContracts'
import type { AssetScanEntry } from './asset-scanner'

export type PresetVersion = { version: string; entry: AssetScanEntry }
type PresetIndex = { versions: ReadonlyMap<string, PresetVersion>; sessions: Set<string> }
const presetRoots = new Map<string, PresetIndex>()
const sessionPresetRoots = new Map<string, Map<AssetStoreScope, string>>()

export function releaseSelectedToolPresetVersions(sessionId?: string, scope?: AssetStoreScope): void {
  if (sessionId === undefined) { sessionPresetRoots.clear(); presetRoots.clear(); return }
  const roots = sessionPresetRoots.get(sessionId)
  if (!roots) return
  for (const [kind, key] of roots) {
    if (scope !== undefined && kind !== scope) continue
    const index = presetRoots.get(key)
    index?.sessions.delete(sessionId)
    if (!index?.sessions.size) presetRoots.delete(key)
    roots.delete(kind)
  }
  if (!roots.size) sessionPresetRoots.delete(sessionId)
}

export function bindPresetVersions(sessionId: string, scope: AssetStoreScope, key: string): PresetIndex {
  if (sessionPresetRoots.get(sessionId)?.get(scope) !== key) releaseSelectedToolPresetVersions(sessionId, scope)
  const roots = sessionPresetRoots.get(sessionId) ?? new Map<AssetStoreScope, string>()
  roots.set(scope, key)
  sessionPresetRoots.set(sessionId, roots)
  const index = presetRoots.get(key) ?? { versions: new Map<string, PresetVersion>(), sessions: new Set<string>() }
  index.sessions.add(sessionId)
  presetRoots.set(key, index)
  return index
}

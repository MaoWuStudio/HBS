// SPDX-License-Identifier: MPL-2.0

import type { IpcRenderer, WebUtils } from 'electron'
import { CoalescedInvokeCache } from './preload-invoke-cache'

export const IPC_CACHE_TTL_MS = {
  agentProfiles: 2_000,
  assetInventory: 10_000,
  mcpRuntimeList: 750,
  runtimeCapabilityCatalog: 10_000,
  runtimeCheckpointLedger: 1_000,
  runtimeContextLedger: 1_500,
  runtimeCommandTasks: 1_000,
  runtimeTaskNotifications: 1_000,
  runtimeTodos: 750,
  runtimeQualityGate: 750,
  runtimeEventLedger: 1_000,
  runtimeGovernancePanel: 1_000,
} as const

export interface PreloadBridgeContext {
  readonly ipcRenderer: IpcRenderer
  readonly webUtils: WebUtils
  readonly cachedInvoke: <T>(channel: string, ttlMs: number, ...args: unknown[]) => Promise<T>
  readonly clearCachedInvokes: (channel: string) => void
}

function normalizeIpcCacheValue(value: unknown): unknown {
  if (value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(normalizeIpcCacheValue)
  if (value && typeof value === 'object') {
    const normalized: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      normalized[key] = normalizeIpcCacheValue((value as Record<string, unknown>)[key])
    }
    return normalized
  }
  if (typeof value === 'bigint') return value.toString()
  return value
}

function createCachedInvokeKey(channel: string, args: unknown[]) {
  return `${channel}:${JSON.stringify(args.map(normalizeIpcCacheValue))}`
}

export function createPreloadIpcCache(ipcRenderer: IpcRenderer) {
  const cachedInvokes = new CoalescedInvokeCache({ maxSettledEntries: 128 })

  function clearCachedInvokes(channel: string) {
    cachedInvokes.clearMatchingPrefix(`${channel}:`)
  }

  function cachedInvoke<T>(channel: string, ttlMs: number, ...args: unknown[]): Promise<T> {
    const key = createCachedInvokeKey(channel, args)
    return cachedInvokes.invoke(
      key,
      ttlMs,
      () => ipcRenderer.invoke(channel, ...args) as Promise<T>,
    )
  }

  return { cachedInvoke, clearCachedInvokes }
}

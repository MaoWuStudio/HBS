// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

let scopeId: string | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export function setConfigurationScope(id: string | null) {
  if (scopeId === id) return
  scopeId = id
  for (const listener of listeners) listener()
}
/** Settings and Agent share a configuration scope without moving the conversation workspace. */
export function useConfigurationScope() {
  return [useSyncExternalStore(subscribe, () => scopeId, () => null), setConfigurationScope] as const
}

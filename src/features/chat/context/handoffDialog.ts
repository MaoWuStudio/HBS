// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

let current: string | null = null
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function openHandoffDialog(sessionId: string) {
  if (!sessionId || current) return
  current = sessionId
  for (const listener of listeners) listener()
}

export function useHandoffTarget() {
  const sessionId = useSyncExternalStore(subscribe, () => current)
  return {
    sessionId,
    close() {
      if (current !== sessionId) return
      current = null
      for (const listener of listeners) listener()
    },
  }
}

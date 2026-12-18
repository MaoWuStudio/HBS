// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useMemo, useRef, useSyncExternalStore, type SetStateAction } from 'react'

export const SectionDraftContext = createContext<Map<string, unknown> | null>(null)

type DraftPage = 'agent' | 'settings'
const byBridge = new WeakMap<object, Record<DraftPage, Map<string, unknown>>>()

/** Keep unsaved fields across route unmounts without retaining a previous document's bridge. */
export function usePageDrafts(page: DraftPage) {
  const bridge = typeof window === 'undefined' ? undefined : window.workbench
  return useMemo(() => {
    if (!bridge) return new Map<string, unknown>()
    let pages = byBridge.get(bridge)
    if (!pages) {
      pages = { agent: new Map(), settings: new Map() }
      byBridge.set(bridge, pages)
    }
    return pages[page]
  }, [bridge, page])
}

function useSlot<T>(key: string, initial: T | (() => T)) {
  const page = useContext(SectionDraftContext)
  const initializer = useRef(initial)
  initializer.current = initial
  return useMemo(() => {
    type Slot = { current: T; subscribe: (listener: () => void) => () => void; notify: () => void }
    const existing = page?.get(key) as Slot | undefined
    if (existing) return existing
    const listeners = new Set<() => void>()
    const value = initializer.current
    const slot: Slot = {
      current: typeof value === 'function' ? (value as () => T)() : value,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      notify() { for (const listener of listeners) listener() },
    }
    page?.set(key, slot)
    return slot
  }, [key, page])
}

/** Only mounted editors subscribe to their own fields. */
export function useSectionDraftRef<T>(key: string, initial: T | (() => T)): { current: T } {
  return useSlot(key, initial)
}

export function useSectionDraft<T>(key: string, initial: T | (() => T)) {
  const slot = useSlot(key, initial)
  const value = useSyncExternalStore(slot.subscribe, () => slot.current)
  const setValue = useCallback((next: SetStateAction<T>) => {
    const updated = typeof next === 'function' ? (next as (previous: T) => T)(slot.current) : next
    if (Object.is(slot.current, updated)) return
    slot.current = updated
    slot.notify()
  }, [slot])
  return [value, setValue] as const
}

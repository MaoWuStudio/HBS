// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'

export type NewTabWorkbenchSurface = `new-tab:${string}`
export const DEFAULT_NEW_TAB_SURFACE: NewTabWorkbenchSurface = 'new-tab:default'

export function isNewTabWorkbenchSurface(surface: string | null | undefined): surface is NewTabWorkbenchSurface {
  return surface?.startsWith('new-tab:') === true
}

export function createNewTabWorkbenchSurface(): NewTabWorkbenchSurface {
  return `new-tab:${crypto.randomUUID()}`
}

const nonBlankNewTabs = new Set<string>()
const focusCounters = new Map<string, number>()
const focusListeners = new Map<string, Set<() => void>>()

export function setNewTabHasInput(surface: NewTabWorkbenchSurface, hasInput: boolean): void {
  if (hasInput) nonBlankNewTabs.add(surface)
  else nonBlankNewTabs.delete(surface)
}

export function clearNewTabSurfaceState(surface: string): void {
  nonBlankNewTabs.delete(surface)
  focusCounters.delete(surface)
  focusListeners.delete(surface)
}

export function isNewTabBlank(surface: string | null | undefined): surface is NewTabWorkbenchSurface {
  return isNewTabWorkbenchSurface(surface) && !nonBlankNewTabs.has(surface)
}

export function requestNewTabInputFocus(surface: NewTabWorkbenchSurface): void {
  focusCounters.set(surface, (focusCounters.get(surface) ?? 0) + 1)
  const listeners = focusListeners.get(surface)
  if (listeners) {
    for (const listener of listeners) listener()
  }
}

export function useNewTabFocusSignal(surface: NewTabWorkbenchSurface): number {
  const [signal, setSignal] = useState(() => focusCounters.get(surface) ?? 0)
  useEffect(() => {
    const sync = () => setSignal(focusCounters.get(surface) ?? 0)
    let set = focusListeners.get(surface)
    if (!set) {
      set = new Set()
      focusListeners.set(surface, set)
    }
    set.add(sync)
    sync()
    return () => {
      set?.delete(sync)
      if (set && set.size === 0) focusListeners.delete(surface)
    }
  }, [surface])
  return signal
}

export const NEW_TAB_SHORTCUTS_STORAGE_KEY = 'hongbaoshu.workbench.newTabShortcuts.v1'
export const MAX_NEW_TAB_SHORTCUTS = 4
export const DEFAULT_NEW_TAB_SHORTCUT_IDS = ['terminal', 'diff', 'files', 'session'] as const

const shortcutListeners = new Set<() => void>()

export function readNewTabShortcutIds(): string[] {
  if (typeof window === 'undefined') return [...DEFAULT_NEW_TAB_SHORTCUT_IDS]
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(NEW_TAB_SHORTCUTS_STORAGE_KEY) ?? 'null')
    if (!Array.isArray(raw)) return [...DEFAULT_NEW_TAB_SHORTCUT_IDS]
    const valid = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    const unique = [...new Set(valid)].slice(0, MAX_NEW_TAB_SHORTCUTS)
    return unique.length > 0 ? unique : [...DEFAULT_NEW_TAB_SHORTCUT_IDS]
  } catch {
    return [...DEFAULT_NEW_TAB_SHORTCUT_IDS]
  }
}

export function writeNewTabShortcutIds(ids: readonly string[]): void {
  if (typeof window === 'undefined') return
  const unique = [...new Set(ids.filter((id) => id.trim().length > 0))].slice(0, MAX_NEW_TAB_SHORTCUTS)
  try {
    window.localStorage.setItem(NEW_TAB_SHORTCUTS_STORAGE_KEY, JSON.stringify(unique))
  } catch {
    // Ignore storage quota errors cleanly
  }
  for (const listener of shortcutListeners) listener()
}

export function resetNewTabShortcutIds(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(NEW_TAB_SHORTCUTS_STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
  for (const listener of shortcutListeners) listener()
}

export function useNewTabShortcutIds(): [readonly string[], (ids: readonly string[]) => void, () => void] {
  const [ids, setIds] = useState<readonly string[]>(readNewTabShortcutIds)
  useEffect(() => {
    const onChange = () => setIds(readNewTabShortcutIds())
    shortcutListeners.add(onChange)
    return () => { shortcutListeners.delete(onChange) }
  }, [])
  return [ids, writeNewTabShortcutIds, resetNewTabShortcutIds]
}

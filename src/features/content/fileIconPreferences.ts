// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { DEFAULT_FILE_ICON_MODE } from '@shared/settings/appearancePreferences'

const STORAGE_KEY = 'hbs-file-icon-mode'
const CHANGE_EVENT = 'hbs:file-icon-mode'
export type FileIconMode = 'color' | 'mono'
export function readFileIconMode(strict = false): FileIconMode {
  const fallback = DEFAULT_FILE_ICON_MODE
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    if (strict && value !== null && value !== 'color' && value !== 'mono') throw new Error('settings_preference_value_unsupported')
    return value === 'mono' ? 'mono' : fallback
  } catch (error) { if (strict) throw error; return fallback }
}
function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => { if (!event.key || event.key === STORAGE_KEY) listener() }
  window.addEventListener('storage', onStorage); window.addEventListener(CHANGE_EVENT, listener)
  return () => { window.removeEventListener('storage', onStorage); window.removeEventListener(CHANGE_EVENT, listener) }
}
export function useFileIconMode() { return useSyncExternalStore(subscribe, readFileIconMode, () => DEFAULT_FILE_ICON_MODE) }
export function updateFileIconMode(mode: FileIconMode) {
  window.localStorage.setItem(STORAGE_KEY, mode)
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

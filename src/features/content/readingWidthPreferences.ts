// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { READING_WIDTH_PREFERENCE } from '@shared/settings/appearancePreferences'

const STORAGE_KEY = 'hbs-reading-width'
const CHANGE_EVENT = 'hbs:reading-width'

export function readReadingWidth(strict = false) {
  const definition = READING_WIDTH_PREFERENCE
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY), value = Number(raw)
    if (strict && raw !== null && (!Number.isFinite(value) || value < definition.min || value > definition.max)) throw new Error('settings_preference_value_unsupported')
    return Number.isFinite(value) && value >= definition.min && value <= definition.max ? value : definition.default
  } catch (error) { if (strict) throw error; return definition.default }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => { if (event.key === STORAGE_KEY || event.key === null) listener() }
  window.addEventListener('storage', storage)
  window.addEventListener(CHANGE_EVENT, listener)
  return () => { window.removeEventListener('storage', storage); window.removeEventListener(CHANGE_EVENT, listener) }
}
export function useReadingWidth() {
  return useSyncExternalStore(subscribe, readReadingWidth, () => READING_WIDTH_PREFERENCE.default)
}
export function updateReadingWidth(value: number) {
  window.localStorage.setItem(STORAGE_KEY, String(value))
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

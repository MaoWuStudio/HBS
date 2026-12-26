// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { DEFAULT_CHAT_NAVIGATION } from '@shared/settings/appearancePreferences'
import { translateActiveUiText } from '@/i18n/I18nProvider'

export type ChatNavigationRailStyle = 'capsules' | 'fisheye'

export interface ChatNavigationRailPreferences {
  show: 'auto' | 'always' | 'off'
  side: 'left' | 'right'
  style: ChatNavigationRailStyle
}
const STORAGE_KEY = 'hbs-navigation-rail.v1'
const CHANGE_EVENT = 'hbs:navigation-rail-preferences'
const DEFAULTS: ChatNavigationRailPreferences = DEFAULT_CHAT_NAVIGATION
let lastRaw: string | null | undefined
let snapshot = DEFAULTS
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function readChatNavigationRailPreferences(strict = false, field?: keyof ChatNavigationRailPreferences): ChatNavigationRailPreferences {
  let raw: string | null = null
  try { raw = window.localStorage.getItem(STORAGE_KEY) } catch (error) { if (strict) throw error; return DEFAULTS }
  if (!strict && raw === lastRaw) return snapshot
  let value: unknown
  try { value = JSON.parse(raw ?? '{}') } catch (error) { if (strict) throw error; value = null }
  if (strict && (!record(value) || value.chat !== undefined && !record(value.chat))) throw new Error(translateActiveUiText('导航条配置无法读取，原配置已保留。'))
  const chat = record(value) && record(value.chat) ? value.chat : {}
  if (strict && ((field === undefined || field === 'show') && chat.show !== undefined && !['auto', 'always', 'off'].includes(String(chat.show))
      || (field === undefined || field === 'side') && chat.side !== undefined && !['left', 'right'].includes(String(chat.side))
      || (field === undefined || field === 'style') && chat.style !== undefined && !['capsules', 'fisheye'].includes(String(chat.style)))) throw new Error('settings_preference_value_unsupported')
  lastRaw = raw
  snapshot = {
    show: chat.show === 'always' || chat.show === 'off' ? chat.show : DEFAULTS.show,
    side: chat.side === 'right' ? 'right' : DEFAULTS.side,
    style: chat.style === 'fisheye' ? 'fisheye' : DEFAULTS.style,
  }
  return snapshot
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === STORAGE_KEY || event.key === null) onChange() }
  window.addEventListener('storage', onStorage)
  window.addEventListener(CHANGE_EVENT, onChange)
  return () => { window.removeEventListener('storage', onStorage); window.removeEventListener(CHANGE_EVENT, onChange) }
}

export function useChatNavigationRailPreferences() {
  return useSyncExternalStore(subscribe, readChatNavigationRailPreferences, () => DEFAULTS)
}

export function updateChatNavigationRailPreferences(patch: Partial<ChatNavigationRailPreferences>) {
  let raw: string | null = null
  let storageReadable = true
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    storageReadable = false
  }
  let value: unknown = {}
  if (storageReadable && raw !== null) {
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Error(translateActiveUiText('导航条配置无法读取，原配置已保留。'))
    }
  }
  if (!record(value) || (value.chat !== undefined && !record(value.chat))) {
    throw new Error(translateActiveUiText('导航条配置无法读取，原配置已保留。'))
  }
  const chat = record(value.chat) ? value.chat : {}
  const nextChat = { ...chat, ...patch }
  const nextSerialized = JSON.stringify({ ...value, chat: nextChat })
  try {
    window.localStorage.setItem(STORAGE_KEY, nextSerialized)
    lastRaw = nextSerialized
  } catch {
    // Keep the updated snapshot in memory for the current session even if storage is unavailable/full.
    lastRaw = undefined
  }
  snapshot = {
    show: nextChat.show === 'always' || nextChat.show === 'off' ? nextChat.show : DEFAULTS.show,
    side: nextChat.side === 'right' ? 'right' : DEFAULTS.side,
    style: nextChat.style === 'fisheye' ? 'fisheye' : DEFAULTS.style,
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

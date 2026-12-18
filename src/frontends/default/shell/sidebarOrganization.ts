// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

export interface SidebarOrganization {
  version: 1
  view: 'projects' | 'combined'
  sort: 'recent' | 'manual'
  sections: Array<{ id: string; name: string }>
  /** Presentation only. Never changes a session's execution workspace or collection binding. */
  placements: Record<string, string>
  order: Record<string, string[]>
  collapsed: string[]
  /** Hides only the navigation entry; registered directories and conversations stay intact. */
  hiddenProjects?: string[]
}

const STORAGE_KEY = 'hbs-sidebar-organization'
const CHANGE_EVENT = 'hbs-sidebar-organization-changed'
const EMPTY: SidebarOrganization = { version: 1, view: 'projects', sort: 'recent', sections: [], placements: {}, order: {}, collapsed: [] }
let cachedRaw: string | null | undefined
let cachedState = EMPTY
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function parse(raw: string | null): SidebarOrganization {
  if (raw === null) return EMPTY
  const value: unknown = JSON.parse(raw)
  if (!record(value) || value.version !== 1 || !['projects', 'combined'].includes(String(value.view))
    || !['recent', 'manual'].includes(String(value.sort)) || !Array.isArray(value.sections)
    || !value.sections.every(section => record(section) && typeof section.id === 'string' && typeof section.name === 'string')
    || !record(value.placements) || !Object.values(value.placements).every(item => typeof item === 'string')
    || !record(value.order) || !Object.values(value.order).every(strings) || !strings(value.collapsed)
    || value.hiddenProjects !== undefined && !strings(value.hiddenProjects)) {
    throw new Error('无法读取侧栏布局，原有设置已保留。')
  }
  const ids = value.sections.map(section => section.id as string)
  if (ids.some(id => !id.startsWith('section:')) || new Set(ids).size !== ids.length) throw new Error('无法读取侧栏布局，原有设置已保留。')
  return value as unknown as SidebarOrganization
}

function snapshot(): SidebarOrganization {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw !== cachedRaw) { const next = parse(raw); cachedRaw = raw; cachedState = next }
    return cachedState
  } catch { return EMPTY }
}

function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => { if (event.key === STORAGE_KEY || event.key === null) listener() }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener('storage', storage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener('storage', storage) }
}

export function useSidebarOrganization() { return useSyncExternalStore(subscribe, snapshot, () => EMPTY) }

/** Read again at commit time. Unrecognized data is never overwritten, and failed writes never claim success. */
export function updateSidebarOrganization(update: (current: SidebarOrganization) => SidebarOrganization) {
  const current = parse(window.localStorage.getItem(STORAGE_KEY))
  const next = update(current)
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function placeSidebarItem(current: SidebarOrganization, key: string, destination: string, visibleOrder: string[], beside?: string, after = false): SidebarOrganization {
  const order = visibleOrder.filter(id => id !== key)
  const index = beside ? order.indexOf(beside) : -1
  order.splice(index < 0 ? order.length : index + Number(after), 0, key)
  return {
    ...current,
    // Pinning remembers the previous location for unpinning.
    placements: destination === 'pinned' ? current.placements : { ...current.placements, [key]: destination },
    order: { ...current.order, [destination]: order },
    sort: beside ? 'manual' : current.sort,
    collapsed: current.collapsed.filter(id => id !== destination),
  }
}

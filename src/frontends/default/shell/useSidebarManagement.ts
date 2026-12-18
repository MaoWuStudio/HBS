// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef } from 'react'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { resolveSidebarAssistantScope } from '@/features/extensions/extensionAssistantChatRoute'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useWorkbenchStore } from '@/store'
import { getSessionParentSessionId } from '@/features/sessions/sessionVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { usePrototypeUi } from './PrototypeUi'
import { useWorkspaceCollections } from './WorkspaceCollections'
import { buildSidebarModel, type SidebarItem } from './sidebarModel'
import { placeSidebarItem, updateSidebarOrganization, useSidebarOrganization } from './sidebarOrganization'

export interface SidebarDestination { container: string; beside?: string; after?: boolean }
const REVEAL_EVENT = 'hbs-sidebar-reveal'
const EMPTY_SIDEBAR_MODEL: ReturnType<typeof buildSidebarModel> = { sections: [], projects: [] }
const EMPTY_SIDEBAR_SESSIONS: ReturnType<typeof useWorkbenchStore.getState>['sessions'] = []

export function useSidebarReveal(onReveal: (key: string) => void, onAnnouncement: (message: string) => void) {
  useEffect(() => {
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<{ key: string; message: string }>).detail
      onReveal(detail.key); onAnnouncement(detail.message)
    }
    window.addEventListener(REVEAL_EVENT, reveal)
    return () => window.removeEventListener(REVEAL_EVENT, reveal)
  }, [onReveal, onAnnouncement])
}

/** Shared by row menus and dragging, including branch-family order and focus recovery. */
export function useSidebarManagement(pathname: string, entries: readonly SessionInfo[] | undefined, archived: boolean) {
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  // Built-in pages share the same conversation list, including while it is hidden.
  const assistantPath = pathname.startsWith('/apps/') ? pathname : '/'
  const assistantScope = useMemo(
    () => resolveSidebarAssistantScope(assistantPath, extensions, safeMode),
    [extensions, assistantPath, safeMode],
  )
  const sessions = entries ?? EMPTY_SIDEBAR_SESSIONS
  const collections = useWorkspaceCollections(), preferences = useSidebarOrganization()
  const text = usePrototypeText(), ui = usePrototypeUi(), pending = useRef(false)
  const model = useMemo(
    () => entries ? buildSidebarModel(entries, collections.entries, preferences, archived, assistantScope) : EMPTY_SIDEBAR_MODEL,
    [entries, collections.entries, preferences, archived, assistantScope],
  )
  const itemsIn = (container: string): SidebarItem[] => model.sections.find(section => section.id === container)?.items
    ?? model.projects.find(project => project.key === container)?.rows.map(row => ({ kind: 'session', key: `session:${row.session.id}`, row })) ?? []
  const locate = (key: string) => {
    for (const section of model.sections) {
      if (section.items.some(item => item.key === key)) return section.id
      for (const item of section.items) if (item.kind === 'project' && item.rows.some(row => `session:${row.session.id}` === key)) return item.key
    }
    return 'recent'
  }
  const reveal = (key: string, destination?: string, destinationName = '') => {
    const name = sessions.find(session => `session:${session.id}` === key)?.title ?? collections.entries.find(project => `project:${project.id}` === key)?.name ?? ''
    const label = model.projects.find(project => project.key === destination)?.name ?? model.sections.find(section => section.id === destination)?.name ?? destinationName
    window.dispatchEvent(new CustomEvent(REVEAL_EVENT, { detail: { key, message: destination ? text('已移动「{{name}}」到「{{destination}}」', { name, destination: ['pinned', 'projects', 'recent'].includes(destination) ? text(label) : label }) : '' } }))
  }
  const run = async (operation: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    try { await operation() } catch (error) { ui.notify(error instanceof Error ? error.message : String(error), 'error') }
    finally { pending.current = false }
  }
  const move = (key: string, destination: SidebarDestination) => run(async () => {
    const session = sessions.find(item => `session:${item.id}` === key), project = collections.entries.find(item => `project:${item.id}` === key)
    if (!session && !project) return
    if (project && (destination.container.startsWith('project:') || destination.container === 'recent')) return
    const pin = destination.container === 'pinned'
    if (session && !archived && Boolean(session.pinned) !== pin) await useWorkbenchStore.getState().setSessionPinned(session.id, pin)
    if (project && !archived && project.pinned !== pin) await collections.togglePin(project.id)
    const peers = itemsIn(destination.container), start = peers.findIndex(item => item.key === key), family: string[] = []
    if (start >= 0 && peers[start].kind === 'session' && !peers[start].row.isBranch) {
      for (let index = start + 1; index < peers.length; index++) {
        const item = peers[index]
        if (item.kind !== 'session' || !item.row.isBranch) break
        family.push(item.key)
      }
    }
    if (destination.beside && family.includes(destination.beside)) return
    let beside = destination.beside
    const anchor = peers.findIndex(item => item.key === beside)
    if (destination.after && anchor >= 0 && peers[anchor].kind === 'session' && !peers[anchor].row.isBranch) {
      for (let index = anchor + 1; index < peers.length; index++) {
        const item = peers[index]
        if (item.kind !== 'session' || !item.row.isBranch) break
        beside = item.key
      }
    }
    let destinationName = ''
    updateSidebarOrganization(current => {
      destinationName = current.sections.find(section => section.id === destination.container)?.name ?? ''
      const next = placeSidebarItem({ ...current, view: destination.container.startsWith('project:') ? 'projects' : current.view }, key, destination.container, peers.map(item => item.key).filter(id => !family.includes(id)), beside, destination.after)
      const order = [...next.order[destination.container]], index = order.indexOf(key)
      order.splice(index + 1, 0, ...family)
      return { ...next, ...(project && next.hiddenProjects?.includes(project.id) ? { hiddenProjects: next.hiddenProjects.filter(id => id !== project.id) } : {}), order: { ...next.order, [destination.container]: order } }
    })
    reveal(key, destination.container, destinationName)
  })
  const togglePin = (key: string) => {
    const session = sessions.find(item => `session:${item.id}` === key), project = collections.entries.find(item => `project:${item.id}` === key)
    if (archived) return run(async () => {
      if (session) await useWorkbenchStore.getState().setSessionPinned(session.id, !session.pinned)
      else if (project) await collections.togglePin(project.id)
      reveal(key)
    })
    if (!(session?.pinned ?? project?.pinned)) return move(key, { container: 'pinned' })
    return run(async () => {
      if (session) await useWorkbenchStore.getState().setSessionPinned(session.id, false)
      else if (project) await collections.togglePin(project.id)
      reveal(key)
    })
  }
  const step = async (key: string, direction: -1 | 1) => {
    const container = locate(key), all = itemsIn(container), moving = all.find(item => item.key === key)
    const items = moving?.kind === 'session' && moving.row.isBranch
      ? all.filter(item => item.kind === 'session' && item.row.isBranch && getSessionParentSessionId(item.row.session) === getSessionParentSessionId(moving.row.session))
      : all.filter(item => item.kind === 'project' || !item.row.isBranch)
    const next = items[items.findIndex(item => item.key === key) + direction]
    if (next) await move(key, { container, beside: next.key, after: direction > 0 })
  }
  return { model, move, togglePin, step, locate, itemsIn }
}

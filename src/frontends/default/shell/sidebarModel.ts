// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { Workspace } from '@/store'
import { isSessionArchived } from '@/features/sessions/sessionArchive'
import { isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { getSessionParentSessionId, getSessionWorkspacePath, isUserFacingSession, normalizeWorkspacePath } from '@/features/sessions/sessionVisibility'
import { orderSessionBranchRows, type SessionBranchRow } from '@/features/sessions/orderSessionBranches'
import type { ResolvedWorkspaceCollection } from './WorkspaceCollections'
import {
  getSessionExtensionAssistantApp,
  matchesExtensionAssistantApp,
} from '@shared/extensions/extensionAssistantApp'
import type { SidebarAssistantScope } from '@/features/extensions/extensionAssistantChatRoute'
import { BUILTIN_CHAT_WORKSPACE_SLOT_ID, workspaceHasSlot } from '@shared/workspace/workspaceCollections'
import type { SidebarOrganization } from './sidebarOrganization'

export interface SidebarProject {
  kind: 'project'
  key: string
  id: string
  name: string
  workspace: Workspace | null
  collectionId?: string
  pinned: boolean
  rows: SessionBranchRow[]
}
export type SidebarItem = SidebarProject | { kind: 'session'; key: string; row: SessionBranchRow }
export interface SidebarSection { id: string; name: string; custom?: boolean; items: SidebarItem[] }

export function buildSidebarModel(
  sessions: readonly SessionInfo[],
  entries: readonly ResolvedWorkspaceCollection[],
  preferences: SidebarOrganization,
  archived: boolean,
  scope?: SidebarAssistantScope,
) {
  const activeAssistant = scope?.activeAssistant ?? null
  const isolatedAssistants = scope?.isolatedAssistants ?? []
  const targetWorkspaceSlotId = activeAssistant
    ? (activeAssistant.workspaceSlotId ?? null)
    : BUILTIN_CHAT_WORKSPACE_SLOT_ID
  const showProjectsSection = targetWorkspaceSlotId !== null
  const projects: SidebarProject[] = entries.map(entry => ({ kind: 'project', key: `project:${entry.id}`, id: entry.id, name: entry.name, workspace: entry.roots[0] ?? null, collectionId: entry.explicit ? entry.id : undefined, pinned: Boolean(entry.pinned), rows: [] }))
  const byProject = new Map(projects.map(project => [project.key, project]))
  const byPath = new Map<string, string>()
  for (const entry of entries) for (const root of entry.roots) {
    const path = normalizeWorkspacePath(root.path)
    if (!byPath.has(path)) byPath.set(path, `project:${entry.id}`)
  }
  const sections: SidebarSection[] = [
    ...(!archived ? [{ id: 'pinned', name: '置顶', items: [] }] : []),
    ...(showProjectsSection ? [{ id: 'projects', name: '工作区', items: [] }] : []),
    { id: 'recent', name: archived ? '已归档' : '最近', items: [] },
  ]
  const bySection = new Map(sections.map(section => [section.id, section]))
  const showProject = (project: SidebarProject) => preferences.view === 'projects' || !archived && project.pinned
  const buckets = new Map<string, SessionInfo[]>()
  const visible = sessions.filter(session => {
    if (
      !isUserFacingSession(session)
      || isUnfinalizedProvisionalDraftSession(session)
      || isSessionArchived(session) !== archived
    ) {
      return false
    }
    const sessionAssistant = getSessionExtensionAssistantApp(session)
    if (activeAssistant) {
      return matchesExtensionAssistantApp(sessionAssistant, activeAssistant)
    }
    if (isolatedAssistants.length > 0 && sessionAssistant) {
      return !isolatedAssistants.some((target) => matchesExtensionAssistantApp(sessionAssistant, target))
    }
    return true
  })
  const bySession = new Map(visible.map(session => [session.id, session]))
  const base = new Map(visible.map(session => [session.id, showProjectsSection && (session.workspaceCollectionId && byProject.has(`project:${session.workspaceCollectionId}`)
    ? `project:${session.workspaceCollectionId}` : byPath.get(normalizeWorkspacePath(getSessionWorkspacePath(session)))) || 'recent']))
  const chatVisibleProjects = new Set(
    targetWorkspaceSlotId
      ? entries
          .filter((entry) => workspaceHasSlot(entry, targetWorkspaceSlotId))
          .map((entry) => `project:${entry.id}`)
      : [],
  )
  const destinations = new Map<string, string>()
  // Unclassified branches travel with their parent. Explicit pin/classification wins,
  // except sessions owned by workspaces not mounted in `builtin.chat` stay quarantined in their project bucket.
  // Walk iteratively so imported cycles and long branch chains remain reachable.
  const destinationFor = (source: SessionInfo): string => {
    let session = source, destination = base.get(source.id)!
    const path: string[] = []
    const visited = new Set<string>()
    while (!visited.has(session.id)) {
      visited.add(session.id); path.push(session.id)
      const baseKey = base.get(session.id)!
      destination = destinations.get(session.id) ?? baseKey
      if (destinations.has(session.id)) break
      if (baseKey.startsWith('project:') && !chatVisibleProjects.has(baseKey)) {
        destination = baseKey
        break
      }
      if (!archived && session.pinned) { destination = 'pinned'; break }
      const assigned = preferences.placements[`session:${session.id}`]
      if (assigned && (byProject.has(assigned) || bySection.has(assigned))) { destination = assigned; break }
      const parent = bySession.get(getSessionParentSessionId(session) ?? '')
      if (!parent || base.get(parent.id) !== base.get(session.id)) break
      session = parent
    }
    for (const id of path) destinations.set(id, destination)
    return destination
  }
  for (const session of visible) {
    let destination = destinationFor(session)
    const project = byProject.get(destination)
    if (project && chatVisibleProjects.has(project.key) && !showProject(project)) destination = 'recent'
    const bucket = buckets.get(destination) ?? []
    bucket.push(session); buckets.set(destination, bucket)
  }
  for (const [destination, bucket] of buckets) {
    const manual = preferences.sort === 'manual' || destination === 'pinned'
      ? preferences.order[destination]?.map(key => key.replace(/^session:/, '')) : undefined
    const rows = orderSessionBranchRows(bucket, manual)
    const project = byProject.get(destination)
    if (project) project.rows = rows
    else bySection.get(destination)?.items.push(...rows.map(row => ({ kind: 'session' as const, key: `session:${row.session.id}`, row })))
  }
  for (const project of projects) {
    if (!chatVisibleProjects.has(project.key)) continue
    if (archived && !project.rows.length) continue
    const assigned = preferences.placements[project.key]
    if (!showProject(project)) continue
    const destination = !archived && project.pinned ? 'pinned' : assigned && bySection.has(assigned) && assigned !== 'recent' ? assigned : 'projects'
    bySection.get(destination)?.items.push(project)
  }
  for (const section of sections) {
    // Keep branch families intact while allowing projects and root conversations to mix.
    const families: SidebarItem[][] = []
    for (const item of section.items) {
      if (item.kind === 'session' && item.row.isBranch && families.length) families.at(-1)!.push(item)
      else families.push([item])
    }
    const ranks = new Map((preferences.order[section.id] ?? []).map((key, index) => [key, index]))
    if (preferences.sort === 'manual' || section.id === 'pinned' || section.id === 'projects') families.sort((a, b) => (ranks.get(a[0].key) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(b[0].key) ?? Number.MAX_SAFE_INTEGER))
    section.items = families.flat()
  }
  return { sections, projects }
}

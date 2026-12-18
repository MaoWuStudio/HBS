// SPDX-License-Identifier: MPL-2.0
import { useMemo, useSyncExternalStore } from 'react'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import type { TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type {
  ExtensionWorkbenchSurface,
  ExtensionWorkbenchViewState,
  WorkbenchSurface,
} from '@/app/workbenchStoreTypes'
import { buildDraftSessionOrchestratorMetadata } from '@/features/chat/models/useOrchestratorState'
import { deriveChatSessionTaskDescription } from '@/features/chat/history/chatSessionLifecycle'
import { browserPageViews, isBrowserSessionInTree } from '@/features/browser/browserPageState'
import { browserPageSurface, isBrowserPageSurface } from '@/features/browser/browserPageSurface'
import { isTerminalSessionSurface, terminalSessionSurface } from '@/features/terminal/terminalSessionSurface'
import { createNewTabWorkbenchSurface } from '@/features/workbench/newTabSurface'
import {
  getSessionWorkspacePath,
  isUserFacingSession,
  normalizeWorkspacePath,
} from '@/features/sessions/sessionVisibility'
import { resolveSelectedModelOption, useWorkbenchStore, type Workspace } from '@/store'

export interface ActiveStudioProjectRef {
  readonly extensionId: string
  readonly slotId: string
  readonly collectionId: string
}

export interface StudioProjectCollectionLike {
  readonly id: string
  readonly name: string
  readonly explicit?: boolean
  readonly roots: readonly Workspace[]
}

export interface StudioRequestedFile {
  readonly path: string
  readonly workspacePath?: string
  readonly token: number
}

export interface StudioProjectStateSnapshot {
  readonly activeProject: ActiveStudioProjectRef | null
  readonly foregroundRouteActive: boolean
  readonly dockOpen: boolean
  readonly dockMaximized: boolean
  readonly dockWidth: number
  readonly tabsByProject: Readonly<Record<string, readonly WorkbenchSurface[]>>
  readonly activeSurfaceByProject: Readonly<Record<string, WorkbenchSurface | null>>
  readonly extensionViewsByProject: Readonly<Record<string, Readonly<Record<string, ExtensionWorkbenchViewState>>>>
  readonly requestedFileByProject: Readonly<Record<string, StudioRequestedFile>>
  readonly selectedSessionByProject: Readonly<Record<string, string | null>>
  readonly ledgerSessionIdByProject: Readonly<Record<string, string | null>>
  readonly draftModeByProject: Readonly<Record<string, boolean>>
  readonly selectedFileRootByProject: Readonly<Record<string, string>>
}

const DOCK_WIDTH_STORAGE_KEY = 'hbs.studio.dockWidth.v1'
export const DEFAULT_STUDIO_DOCK_WIDTH = 440
export const MIN_STUDIO_DOCK_WIDTH = 300
let requestedFileSeq = 0

function readPersistedDockWidth(): number {
  if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_STUDIO_DOCK_WIDTH
  try {
    const raw = window.localStorage.getItem(DOCK_WIDTH_STORAGE_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= MIN_STUDIO_DOCK_WIDTH && parsed <= 1600) {
      return Math.round(parsed)
    }
  } catch {
    // Ignore storage read failures.
  }
  return DEFAULT_STUDIO_DOCK_WIDTH
}

function writePersistedDockWidth(width: number): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(DOCK_WIDTH_STORAGE_KEY, String(Math.round(width)))
  } catch {
    // Ignore storage quota failures.
  }
}

function initialSnapshot(): StudioProjectStateSnapshot {
  return {
    activeProject: null,
    foregroundRouteActive: false,
    dockOpen: true,
    dockMaximized: false,
    dockWidth: readPersistedDockWidth(),
    tabsByProject: {},
    activeSurfaceByProject: {},
    extensionViewsByProject: {},
    requestedFileByProject: {},
    selectedSessionByProject: {},
    ledgerSessionIdByProject: {},
    draftModeByProject: {},
    selectedFileRootByProject: {},
  }
}

let stateSnapshot: StudioProjectStateSnapshot = initialSnapshot()
const listeners = new Set<() => void>()

function updateState(updater: (current: StudioProjectStateSnapshot) => StudioProjectStateSnapshot): void {
  const next = updater(stateSnapshot)
  if (next === stateSnapshot) return
  stateSnapshot = next
  for (const listener of listeners) listener()
}

export function subscribeStudioProjectState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getStudioProjectState(): StudioProjectStateSnapshot {
  return stateSnapshot
}

export function useStudioProjectState(): StudioProjectStateSnapshot {
  return useSyncExternalStore(subscribeStudioProjectState, getStudioProjectState, getStudioProjectState)
}

export function getStudioProjectTabs(
  collectionId: string,
  snapshot: StudioProjectStateSnapshot = stateSnapshot,
): readonly WorkbenchSurface[] {
  if (Object.hasOwn(snapshot.tabsByProject, collectionId)) {
    return snapshot.tabsByProject[collectionId] ?? []
  }
  return ['session']
}

export function getActiveStudioSurface(
  collectionId: string,
  snapshot: StudioProjectStateSnapshot = stateSnapshot,
): WorkbenchSurface | null {
  const tabs = getStudioProjectTabs(collectionId, snapshot)
  const stored = snapshot.activeSurfaceByProject[collectionId]
  if (stored && tabs.includes(stored)) return stored
  return tabs[0] ?? null
}

export function setStudioForegroundRouteActive(active: boolean): void {
  updateState((current) => (current.foregroundRouteActive === active ? current : { ...current, foregroundRouteActive: active }))
}

export function enterStudioProject(input: ActiveStudioProjectRef): void {
  updateState((current) => {
    const sameProject = current.activeProject?.extensionId === input.extensionId
      && current.activeProject?.slotId === input.slotId
      && current.activeProject?.collectionId === input.collectionId
    const hasExistingTabs = Object.hasOwn(current.tabsByProject, input.collectionId)
    const existingTabs: readonly WorkbenchSurface[] = hasExistingTabs
      ? (current.tabsByProject[input.collectionId] ?? [])
      : ['session']
    const seededTabs: readonly WorkbenchSurface[] = existingTabs.length > 0 ? existingTabs : ['session']
    const existingActive = current.activeSurfaceByProject[input.collectionId]
    const nextActive = existingActive && seededTabs.includes(existingActive) ? existingActive : seededTabs[0] ?? 'session'
    return {
      ...current,
      activeProject: { ...input },
      dockOpen: true,
      dockMaximized: sameProject ? current.dockMaximized : false,
      tabsByProject: {
        ...current.tabsByProject,
        [input.collectionId]: seededTabs,
      },
      activeSurfaceByProject: {
        ...current.activeSurfaceByProject,
        [input.collectionId]: nextActive,
      },
    }
  })
}

export function closeStudioProject(): void {
  updateState((current) => {
    if (!current.activeProject && !current.dockMaximized) return current
    return {
      ...current,
      activeProject: null,
      dockMaximized: false,
    }
  })
}

export function setStudioDockOpen(open: boolean): void {
  updateState((current) => {
    const activeId = current.activeProject?.collectionId
    if (!open) {
      if (!current.dockOpen && !current.dockMaximized) return current
      return {
        ...current,
        dockOpen: false,
        dockMaximized: false,
      }
    }
    if (!activeId) {
      return current.dockOpen ? current : { ...current, dockOpen: true }
    }
    const existingTabs = getStudioProjectTabs(activeId, current)
    if (existingTabs.length === 0) {
      const freshTab = createNewTabWorkbenchSurface()
      return {
        ...current,
        dockOpen: true,
        tabsByProject: {
          ...current.tabsByProject,
          [activeId]: [freshTab],
        },
        activeSurfaceByProject: {
          ...current.activeSurfaceByProject,
          [activeId]: freshTab,
        },
      }
    }
    const activeSurface = getActiveStudioSurface(activeId, current)
    if (current.dockOpen && current.activeSurfaceByProject[activeId] === activeSurface) return current
    return {
      ...current,
      dockOpen: true,
      activeSurfaceByProject: {
        ...current.activeSurfaceByProject,
        [activeId]: activeSurface,
      },
    }
  })
}

export function toggleStudioDock(): boolean {
  const nextOpen = !stateSnapshot.dockOpen
  setStudioDockOpen(nextOpen)
  return nextOpen
}

export function setStudioDockMaximized(maximized: boolean): void {
  updateState((current) => {
    if (current.dockMaximized === maximized && (!maximized || current.dockOpen)) return current
    return {
      ...current,
      dockMaximized: maximized,
      ...(maximized ? { dockOpen: true } : {}),
    }
  })
}

export function setStudioDockWidth(width: number, persist = true): void {
  const clamped = Math.max(MIN_STUDIO_DOCK_WIDTH, Math.round(width))
  if (persist) writePersistedDockWidth(clamped)
  updateState((current) => (current.dockWidth === clamped ? current : { ...current, dockWidth: clamped }))
}

export function openStudioSurface(
  collectionId: string,
  surface: WorkbenchSurface,
  options?: {
    replaceSurface?: WorkbenchSurface
    maximize?: boolean
    path?: string
    workspacePath?: string
    ledgerSessionId?: string | null
    primarySessionId?: string | null
    project?: StudioProjectCollectionLike | null
    extensionView?: ExtensionWorkbenchViewState
  },
): void {
  updateState((current) => {
    const existing = [...getStudioProjectTabs(collectionId, current)]
    if (surface === 'ledger') {
      const store = useWorkbenchStore.getState()
      let resolvedPrimaryId: string | null = null
      if (!current.draftModeByProject[collectionId]) {
        if (options?.primarySessionId !== undefined) {
          resolvedPrimaryId = options.primarySessionId
        } else {
          const selectedId = current.selectedSessionByProject[collectionId] ?? null
          if (options?.project) {
            resolvedPrimaryId = findPreferredProjectSession(store.sessions, options.project, [selectedId])?.id ?? null
          } else {
            const selectedValid = selectedId
              && store.sessions.some((entry) => entry.id === selectedId && !entry.archivedAt && isUserFacingSession(entry))
              ? selectedId
              : null
            if (selectedValid) {
              resolvedPrimaryId = selectedValid
            } else {
              const matchedByCollection = store.sessions.find(
                (entry) => !entry.archivedAt
                  && isUserFacingSession(entry)
                  && (entry.workspaceCollectionId === collectionId
                    || entry.metadata?.preferredWorkspaceCollectionId === collectionId),
              )
              resolvedPrimaryId = matchedByCollection?.id ?? null
            }
          }
        }
      }
      store.openLedgerDialog({
        scope: 'studio',
        collectionId,
        sessionId: options?.ledgerSessionId ?? resolvedPrimaryId,
        primarySessionId: resolvedPrimaryId,
        sideSessionId: null,
        primaryKindLabel: '项目会话',
      })
      if (options?.replaceSurface && existing.includes(options.replaceSurface) && existing.length > 1) {
        const nextTabs = existing.filter((item) => item !== options.replaceSurface)
        const nextActive = current.activeSurfaceByProject[collectionId] === options.replaceSurface
          ? nextTabs[0] ?? 'session'
          : (current.activeSurfaceByProject[collectionId] ?? 'session')
        return {
          ...current,
          tabsByProject: { ...current.tabsByProject, [collectionId]: nextTabs },
          activeSurfaceByProject: { ...current.activeSurfaceByProject, [collectionId]: nextActive },
        }
      }
      return current
    }
    let nextTabs: WorkbenchSurface[]
    if (options?.replaceSurface && options.replaceSurface !== surface) {
      const replaceIndex = existing.indexOf(options.replaceSurface)
      if (replaceIndex >= 0) {
        const deduped = existing.filter((item, idx) => idx === replaceIndex || item !== surface)
        const updatedIndex = deduped.indexOf(options.replaceSurface)
        if (updatedIndex >= 0) deduped[updatedIndex] = surface
        else deduped.push(surface)
        nextTabs = deduped
      } else {
        nextTabs = existing.includes(surface) ? existing : [...existing, surface]
      }
    } else {
      nextTabs = existing.includes(surface) ? existing : [...existing, surface]
    }

    const nextExtensionViews = options?.extensionView
      ? {
          ...current.extensionViewsByProject,
          [collectionId]: {
            ...(current.extensionViewsByProject[collectionId] ?? {}),
            [surface]: options.extensionView,
          },
        }
      : current.extensionViewsByProject

    const nextFileRoots = options?.workspacePath
      ? {
          ...current.selectedFileRootByProject,
          [collectionId]: options.workspacePath,
        }
      : current.selectedFileRootByProject

    const nextRequestedFiles = options?.path
      ? {
          ...current.requestedFileByProject,
          [collectionId]: {
            path: options.path,
            ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
            token: ++requestedFileSeq,
          },
        }
      : current.requestedFileByProject

    return {
      ...current,
      dockOpen: true,
      ...(options?.maximize !== undefined ? { dockMaximized: options.maximize } : {}),
      tabsByProject: {
        ...current.tabsByProject,
        [collectionId]: nextTabs,
      },
      activeSurfaceByProject: {
        ...current.activeSurfaceByProject,
        [collectionId]: surface,
      },
      extensionViewsByProject: nextExtensionViews,
      selectedFileRootByProject: nextFileRoots,
      requestedFileByProject: nextRequestedFiles,
    }
  })
}

export function setStudioLedgerSession(collectionId: string, sessionId: string | null): void {
  updateState((current) => {
    if ((current.ledgerSessionIdByProject[collectionId] ?? null) === sessionId) return current
    return {
      ...current,
      ledgerSessionIdByProject: {
        ...current.ledgerSessionIdByProject,
        [collectionId]: sessionId,
      },
    }
  })
}

export function openStudioExtensionSurface(
  collectionId: string,
  extensionView: Omit<ExtensionWorkbenchViewState, 'instanceId'> & { instanceId?: string },
  options?: { replaceSurface?: WorkbenchSurface; maximize?: boolean },
): ExtensionWorkbenchSurface {
  const instanceId = extensionView.instanceId ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `ext-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const surface: ExtensionWorkbenchSurface = `extension:${instanceId}`
  openStudioSurface(collectionId, surface, {
    ...options,
    extensionView: { ...extensionView, instanceId },
  })
  return surface
}

export function closeStudioSurface(collectionId: string, surface: WorkbenchSurface): void {
  updateState((current) => {
    const existing = getStudioProjectTabs(collectionId, current)
    const index = existing.indexOf(surface)
    if (index < 0) {
      if (existing.length === 0) {
        return { ...current, dockOpen: false, dockMaximized: false }
      }
      return current
    }
    const nextTabs = existing.filter((item) => item !== surface)
    const wasActive = current.activeSurfaceByProject[collectionId] === surface
    let nextActive = current.activeSurfaceByProject[collectionId] ?? null
    if (nextTabs.length === 0) {
      nextActive = null
    } else if (wasActive || !nextActive || !nextTabs.includes(nextActive)) {
      nextActive = nextTabs[Math.min(index, nextTabs.length - 1)] ?? nextTabs[0] ?? null
    }

    let nextExtensionViews = current.extensionViewsByProject
    if (current.extensionViewsByProject[collectionId]?.[surface]) {
      const projectViews = { ...current.extensionViewsByProject[collectionId] }
      delete projectViews[surface]
      nextExtensionViews = { ...current.extensionViewsByProject, [collectionId]: projectViews }
    }

    const collapseDock = nextTabs.length === 0
    return {
      ...current,
      ...(collapseDock ? { dockOpen: false, dockMaximized: false } : {}),
      tabsByProject: {
        ...current.tabsByProject,
        [collectionId]: nextTabs,
      },
      activeSurfaceByProject: {
        ...current.activeSurfaceByProject,
        [collectionId]: nextActive,
      },
      extensionViewsByProject: nextExtensionViews,
    }
  })
}

/**
 * Reconciles project-scoped dynamic browser & terminal tabs without touching global Chat's workbenchPanel.
 * Removes closed terminal/browser surfaces and attaches AI-controlled browser pages belonging to this project's session.
 */
export function syncStudioDynamicSurfaces(
  collectionId: string,
  input: {
    studioSessionId: string | null
    browserState?: BrowserWorkbenchState | null
    terminalState?: TerminalWorkbenchState | null
  },
): void {
  updateState((current) => {
    if (!Object.hasOwn(current.tabsByProject, collectionId)) return current
    const existing = current.tabsByProject[collectionId] ?? []
    let nextTabs = [...existing]
    let nextActive = current.activeSurfaceByProject[collectionId] ?? null

    if (input.browserState) {
      const pages = browserPageViews(input.browserState)
      const available = new Set(pages.map((page) => page.surface))
      nextTabs = nextTabs.filter((surface) => !isBrowserPageSurface(surface) || available.has(surface))
      if (input.studioSessionId) {
        for (const page of pages) {
          if (
            page.available
            && !nextTabs.includes(page.surface)
            && (page.target.engine !== 'companion' || Boolean(page.control && page.control.phase !== 'ended'))
            && (
              page.control?.owner.rootSessionId === input.studioSessionId
              || isBrowserSessionInTree(page.sessionId, input.studioSessionId)
            )
          ) {
            nextTabs.push(page.surface)
          }
        }
        if (
          input.browserState.controlSessions?.some(
            (session) => isBrowserSessionInTree(session.sessionId, input.studioSessionId) && !session.capabilities?.stablePages,
          )
          && !nextTabs.includes('browser')
        ) {
          nextTabs.push('browser')
        }
      }
      const selected = input.browserState.activeTabId
        ? browserPageSurface({ engine: 'embedded', tabId: input.browserState.activeTabId })
        : null
      if (selected && nextTabs.includes('browser') && nextTabs.includes(selected)) {
        nextTabs = nextTabs.filter((surface) => surface !== 'browser')
        if (nextActive === 'browser') nextActive = selected
      }
    }

    if (input.terminalState && input.terminalState.enabled) {
      const availableTerminals = new Set(input.terminalState.sessions.map((item) => terminalSessionSurface(item.id)))
      nextTabs = nextTabs.filter((surface) => !isTerminalSessionSurface(surface) || availableTerminals.has(surface))
    }

    if (nextActive && !nextTabs.includes(nextActive)) {
      nextActive = nextTabs[0] ?? null
    }

    const unchanged = nextTabs.length === existing.length
      && nextTabs.every((item, idx) => item === existing[idx])
      && nextActive === (current.activeSurfaceByProject[collectionId] ?? null)
    if (unchanged) return current

    const collapseDock = nextTabs.length === 0 && existing.length > 0
    return {
      ...current,
      ...(collapseDock ? { dockOpen: false, dockMaximized: false } : {}),
      tabsByProject: {
        ...current.tabsByProject,
        [collectionId]: nextTabs,
      },
      activeSurfaceByProject: {
        ...current.activeSurfaceByProject,
        [collectionId]: nextActive,
      },
    }
  })
}

export function selectStudioProjectSession(collectionId: string, sessionId: string | null): void {
  updateState((current) => ({
    ...current,
    selectedSessionByProject: {
      ...current.selectedSessionByProject,
      [collectionId]: sessionId,
    },
    draftModeByProject: {
      ...current.draftModeByProject,
      [collectionId]: sessionId === null,
    },
  }))
}

export function beginStudioProjectDraft(collectionId: string): void {
  selectStudioProjectSession(collectionId, null)
}

export function selectStudioProjectFileRoot(collectionId: string, workspacePath: string): void {
  updateState((current) => {
    if (current.selectedFileRootByProject[collectionId] === workspacePath) return current
    return {
      ...current,
      selectedFileRootByProject: {
        ...current.selectedFileRootByProject,
        [collectionId]: workspacePath,
      },
    }
  })
}

/** Strict ownership check for project-bound sessions (supports single-folder & multi-folder collections). */
export function isStrictProjectSession(
  session: SessionInfo,
  project: StudioProjectCollectionLike | null | undefined,
): boolean {
  if (!project || !isUserFacingSession(session)) return false
  const sessionCollectionId = typeof session.workspaceCollectionId === 'string' && session.workspaceCollectionId.trim()
    ? session.workspaceCollectionId.trim()
    : typeof session.metadata?.preferredWorkspaceCollectionId === 'string' && session.metadata.preferredWorkspaceCollectionId.trim()
      ? session.metadata.preferredWorkspaceCollectionId.trim()
      : null

  if (sessionCollectionId) {
    return project.explicit === true && sessionCollectionId === project.id
  }

  const rootPathSet = new Set(
    project.roots
      .map((root) => normalizeWorkspacePath(root.path))
      .filter(Boolean),
  )
  if (rootPathSet.size === 0) return false
  const sessionPath = normalizeWorkspacePath(getSessionWorkspacePath(session))
  return Boolean(sessionPath && rootPathSet.has(sessionPath))
}

export function findPreferredProjectSession(
  sessions: readonly SessionInfo[],
  project: StudioProjectCollectionLike | null | undefined,
  preferredIds: readonly (string | null | undefined)[] = [],
): SessionInfo | null {
  if (!project) return null
  const activeProjectSessions = sessions.filter(
    (session) => !session.archivedAt && isStrictProjectSession(session, project),
  )
  if (!activeProjectSessions.length) return null
  for (const preferredId of preferredIds) {
    if (!preferredId) continue
    const match = activeProjectSessions.find((session) => session.id === preferredId)
    if (match) return match
  }
  const sorted = [...activeProjectSessions].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    if (pinDiff !== 0) return pinDiff
    return (b.lastMessageAt ?? b.updatedAt ?? 0) - (a.lastMessageAt ?? a.updatedAt ?? 0)
  })
  return sorted[0] ?? null
}

export function resolveActiveStudioSessionId(
  sessions: readonly SessionInfo[],
  project: StudioProjectCollectionLike | null | undefined,
  snapshot: StudioProjectStateSnapshot = stateSnapshot,
): string | null {
  if (!project) return null
  if (snapshot.draftModeByProject[project.id]) return null
  const selectedId = snapshot.selectedSessionByProject[project.id]
  const preferred = findPreferredProjectSession(sessions, project, [selectedId])
  return preferred?.id ?? null
}

export function useActiveStudioSessionId(project: StudioProjectCollectionLike | null | undefined, snapshot: StudioProjectStateSnapshot) {
  const select = useMemo(() => {
    let lastRows: readonly SessionInfo[] | undefined
    let selected: string | null = null
    return (state: { sessions: readonly SessionInfo[] }) => {
      if (!project) return null
      if (lastRows !== state.sessions) {
        selected = resolveActiveStudioSessionId(state.sessions, project, snapshot)
        lastRows = state.sessions
      }
      return selected
    }
  }, [project, snapshot])
  return useWorkbenchStore(select)
}

/** Resolves the active session id of the foreground Studio project directly from store state (non-React safe). */
export function resolveForegroundStudioSessionId(
  sessions: readonly SessionInfo[],
  snapshot: StudioProjectStateSnapshot = stateSnapshot,
): string | null {
  const active = snapshot.activeProject
  if (!active || !snapshot.foregroundRouteActive) return null
  if (snapshot.draftModeByProject[active.collectionId]) return null
  const selectedId = snapshot.selectedSessionByProject[active.collectionId]
  if (selectedId && sessions.some((session) => session.id === selectedId && !session.archivedAt)) {
    return selectedId
  }
  const byCollection = sessions.find(
    (session) => !session.archivedAt
      && isUserFacingSession(session)
      && (session.workspaceCollectionId === active.collectionId
        || session.metadata?.preferredWorkspaceCollectionId === active.collectionId),
  )
  return byCollection?.id ?? null
}

/**
 * Lazy-creates a dedicated session strictly bound to this project without
 * mutating global main-chat `currentSessionId`, `currentWorkspace`, or `preferredWorkspaceCollectionId`.
 */
export async function createStudioProjectSession(
  project: StudioProjectCollectionLike,
  content?: string,
  fallbackTitle = '新对话',
): Promise<string> {
  const primaryRoot = project.roots[0]
  if (!primaryRoot?.path) {
    throw new Error('当前项目尚未配置本地目录，请在「工作区设置」中添加至少一个文件夹。')
  }
  const state = useWorkbenchStore.getState()
  const model = resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType)
  const trimmed = content?.trim() ?? ''
  const title = trimmed
    ? `${trimmed.slice(0, 40)}${trimmed.length > 40 ? '…' : ''}`
    : fallbackTitle
  const collectionId = project.explicit ? project.id : null
  const active = getStudioProjectState().activeProject
  const draft = {
    title,
    status: 'active' as const,
    backendType: state.selectedBackendType,
    model: model?.modelId,
    workspacePath: primaryRoot.path,
    ...(collectionId ? { workspaceCollectionId: collectionId } : {}),
    ...(trimmed ? { taskDescription: deriveChatSessionTaskDescription(trimmed) } : {}),
    metadata: {
      preferredModelId: model?.id ?? state.selectedModel,
      preferredWorkspaceId: primaryRoot.id,
      preferredWorkspacePath: primaryRoot.path,
      preferredProjectPath: primaryRoot.path,
      preferredWorkspaceCollectionId: collectionId,
      ...(active?.collectionId === project.id && { workspaceSlot: { extensionId: active.extensionId, slotId: active.slotId } }),
      ...buildDraftSessionOrchestratorMetadata(),
    },
  }
  const created = trimmed
    ? await state.addSession(draft)
    : await state.addSession(draft, { provisional: true })
  selectStudioProjectSession(project.id, created.session.id)
  return created.session.id
}

export function resetStudioProjectStateForTests(): void {
  stateSnapshot = initialSnapshot()
  stateSnapshot = {
    ...stateSnapshot,
    dockWidth: DEFAULT_STUDIO_DOCK_WIDTH,
  }
  for (const listener of listeners) listener()
}

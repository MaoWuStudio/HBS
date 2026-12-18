// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ExtensionAppDocument, InstalledExtension } from '@shared/extensions/extensionContracts'
import { BUILTIN_CHAT_WORKSPACE_SLOT_ID } from '@shared/workspace/workspaceCollections'
import { buildSidebarModel } from '@/frontends/default/shell/sidebarModel'
import type { ResolvedWorkspaceCollection } from '@/frontends/default/shell/WorkspaceCollections'
import { useWorkbenchStore, type Workspace } from '@/store'
import {
  buildWorkspaceSlotsSnapshot,
  performWorkspaceSlotsRequest,
  type WorkspaceSlotsHostBridge,
} from './extensionWorkspaceSlotsBridge'
import {
  beginStudioProjectDraft,
  closeStudioProject,
  closeStudioSurface,
  createStudioProjectSession,
  DEFAULT_STUDIO_DOCK_WIDTH,
  enterStudioProject,
  findPreferredProjectSession,
  getActiveStudioSurface,
  getStudioProjectState,
  getStudioProjectTabs,
  isStrictProjectSession,
  MIN_STUDIO_DOCK_WIDTH,
  openStudioSurface,
  resetStudioProjectStateForTests,
  resolveActiveStudioSessionId,
  selectStudioProjectFileRoot,
  selectStudioProjectSession,
  setStudioDockMaximized,
  setStudioDockOpen,
  setStudioDockWidth,
  toggleStudioDock,
} from './studioProjectSessionState'

function makeSession(overrides: Partial<SessionInfo> & { id: string; title: string }): SessionInfo {
  return {
    status: 'active',
    createdAt: 1_000,
    updatedAt: 2_000,
    lastMessageAt: 2_000,
    messageCount: 1,
    ...overrides,
  }
}

function makeCollection(
  overrides: Partial<ResolvedWorkspaceCollection> & { id: string; name: string; roots: Workspace[] },
): ResolvedWorkspaceCollection {
  return {
    workspaceIds: overrides.roots.map((root) => root.id),
    explicit: false,
    pinned: false,
    ...overrides,
  }
}

function makeExtension(slotIds: string[]): InstalledExtension {
  return {
    id: 'ext-workspace',
    packageId: 'example.workspace',
    name: '工坊',
    version: '1.0.0',
    source: 'local',
    installDir: 'E:\\build\\extensions\\sample-workspace',
    enabled: true,
    manifestVersion: 1,
    installedAt: 1_000,
    updatedAt: 2_000,
    contributes: {
      apps: [],
      workspaceSlots: slotIds.map((id) => ({ id, name: `槽位 ${id}`, icon: 'edit' })),
      skillSlots: [],
      skills: [],
      prompts: [],
      plugins: [],
      mcpServers: [],
      surfaceSlots: [],
      commands: [],
      keybindings: [],
    },
    requirements: [{ capability: 'workspaceSlotsV1', access: 'read-write', scope: 'workbench' }],
  } as unknown as InstalledExtension
}

describe('studioProjectSessionState, workspaceSlotsV1 bridge, and Chat sidebar slot isolation', () => {
  const rootA: Workspace = { id: 'ws-a', name: 'ProjectA', path: 'E:\\Projects\\ProjectA', branch: '' }
  const rootB: Workspace = { id: 'ws-b', name: 'ProjectB', path: 'E:\\Projects\\ProjectB', branch: '' }
  const rootC: Workspace = { id: 'ws-c', name: 'Assets', path: 'E:\\Projects\\Assets', branch: '' }

  const singleProject = makeCollection({
    id: 'ws-a',
    name: 'ProjectA',
    roots: [rootA],
    explicit: false,
    slots: ['sample-workspace.authoring'],
  })
  const multiProject = makeCollection({
    id: 'col-multi',
    name: 'MultiWorld',
    roots: [rootA, rootC],
    explicit: true,
    slots: ['sample-workspace.authoring'],
  })
  const chatOnlyProject = makeCollection({
    id: 'col-fanren',
    name: '凡人修仙传',
    roots: [rootB],
    explicit: true,
    slots: [BUILTIN_CHAT_WORKSPACE_SLOT_ID],
  })

  function createMemoryStorage() {
    const entries = new Map<string, string>()
    return {
      get length() { return entries.size },
      clear: () => { entries.clear() },
      getItem: (key: string) => entries.get(key) ?? null,
      key: (index: number) => [...entries.keys()][index] ?? null,
      removeItem: (key: string) => { entries.delete(key) },
      setItem: (key: string, value: string) => { entries.set(key, String(value)) },
    }
  }

  beforeEach(() => {
    vi.stubGlobal('window', { localStorage: createMemoryStorage() })
    resetStudioProjectStateForTests()
    useWorkbenchStore.setState({
      workspaces: [rootA, rootB, rootC],
      currentWorkspace: rootB,
      preferredWorkspaceCollectionId: 'col-fanren',
      sessions: [],
      currentSessionId: 'global-chat-session',
      workbenchPanel: {
        ...useWorkbenchStore.getState().workbenchPanel,
        open: false,
        sessionId: null,
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('strictly scopes single-folder and multi-folder project sessions and respects draft mode', () => {
    const globalUnbound = makeSession({ id: 's-global', title: 'Global chat' })
    const otherProject = makeSession({
      id: 's-other',
      title: 'Other project',
      workspacePath: rootB.path,
      metadata: { preferredWorkspacePath: rootB.path },
    })
    const conflictingCollection = makeSession({
      id: 's-conflict',
      title: 'Belongs to another collection',
      workspacePath: rootA.path,
      workspaceCollectionId: 'col-fanren',
      metadata: { preferredWorkspaceCollectionId: 'col-fanren' },
    })
    const ownSingle = makeSession({
      id: 's-single',
      title: 'Own single',
      workspacePath: rootA.path,
      metadata: { preferredWorkspacePath: rootA.path },
    })
    const ownMultiStamped = makeSession({
      id: 's-multi-stamped',
      title: 'Multi stamped',
      workspacePath: rootA.path,
      workspaceCollectionId: multiProject.id,
    })
    const ownMultiSecondRoot = makeSession({
      id: 's-multi-root2',
      title: 'Multi second root',
      workspacePath: rootC.path,
    })
    const secretarySession = makeSession({
      id: 's-sec',
      title: 'Secretary',
      sessionKind: 'secretary',
      workspacePath: rootA.path,
    })

    expect(isStrictProjectSession(globalUnbound, singleProject)).toBe(false)
    expect(isStrictProjectSession(otherProject, singleProject)).toBe(false)
    expect(isStrictProjectSession(conflictingCollection, singleProject)).toBe(false)
    expect(isStrictProjectSession(secretarySession, singleProject)).toBe(false)
    expect(isStrictProjectSession(ownSingle, singleProject)).toBe(true)

    expect(isStrictProjectSession(conflictingCollection, multiProject)).toBe(false)
    expect(isStrictProjectSession(ownMultiStamped, multiProject)).toBe(true)
    expect(isStrictProjectSession(ownMultiSecondRoot, multiProject)).toBe(true)

    const allSessions = [globalUnbound, otherProject, conflictingCollection, ownSingle]
    expect(findPreferredProjectSession(allSessions, singleProject, ['s-global'])?.id).toBe('s-single')
    expect(resolveActiveStudioSessionId(allSessions, singleProject)).toBe('s-single')

    beginStudioProjectDraft(singleProject.id)
    expect(resolveActiveStudioSessionId(allSessions, singleProject)).toBeNull()

    selectStudioProjectSession(singleProject.id, 's-single')
    expect(resolveActiveStudioSessionId(allSessions, singleProject)).toBe('s-single')
  })

  it('lazy-creates project sessions with explicit collection ownership and zero global store mutation', async () => {
    const addSession = vi.fn().mockImplementation(async (draft: {
      title: string
      workspacePath?: string
      workspaceCollectionId?: string
      metadata?: Record<string, unknown>
    }) => {
      const id = `s-created-${addSession.mock.calls.length}`
      const session = makeSession({
        id,
        title: draft.title,
        workspacePath: draft.workspacePath,
        workspaceCollectionId: draft.workspaceCollectionId,
        metadata: draft.metadata,
      })
      useWorkbenchStore.setState((state) => ({ sessions: [session, ...state.sessions] }))
      return { session }
    })
    useWorkbenchStore.setState({ addSession })

    const singleId = await createStudioProjectSession(singleProject, '先搭好基础工程目录')
    expect(singleId).toBe('s-created-1')
    expect(addSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      workspacePath: rootA.path,
      metadata: expect.objectContaining({
        preferredWorkspaceId: rootA.id,
        preferredWorkspacePath: rootA.path,
        preferredProjectPath: rootA.path,
        preferredWorkspaceCollectionId: null,
      }),
    }))
    expect(addSession.mock.calls[0]?.[0]).not.toHaveProperty('workspaceCollectionId')

    enterStudioProject({ extensionId: 'installation', slotId: 'studio', collectionId: multiProject.id })
    const multiId = await createStudioProjectSession(multiProject, '同时读取两个目录的资源')
    expect(addSession.mock.calls[1]?.[0].metadata.workspaceSlot).toEqual({ extensionId: 'installation', slotId: 'studio' })
    expect(multiId).toBe('s-created-2')
    expect(addSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
      workspacePath: rootA.path,
      workspaceCollectionId: multiProject.id,
      metadata: expect.objectContaining({
        preferredWorkspaceCollectionId: multiProject.id,
      }),
    }))

    // Global Chat & WorkbenchDock state must remain 100% untouched
    const storeAfter = useWorkbenchStore.getState()
    expect(storeAfter.currentSessionId).toBe('global-chat-session')
    expect(storeAfter.currentWorkspace).toEqual(rootB)
    expect(storeAfter.preferredWorkspaceCollectionId).toBe('col-fanren')
    expect(storeAfter.workbenchPanel.open).toBe(false)
    expect(storeAfter.workbenchPanel.sessionId).toBeNull()
  })

  it('manages isolated StudioProjectDock dynamic multi-tab lifecycle, maximize, width clamping, and per-project isolation', () => {
    enterStudioProject({ extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: singleProject.id })
    expect(getStudioProjectState()).toMatchObject({
      activeProject: { extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: singleProject.id },
      dockOpen: true,
      dockMaximized: false,
      dockWidth: DEFAULT_STUDIO_DOCK_WIDTH,
    })
    expect(getStudioProjectTabs(singleProject.id)).toEqual(['session'])
    expect(getActiveStudioSurface(singleProject.id)).toBe('session')

    setStudioDockWidth(200)
    expect(getStudioProjectState().dockWidth).toBe(MIN_STUDIO_DOCK_WIDTH)
    setStudioDockWidth(620)
    expect(getStudioProjectState().dockWidth).toBe(620)
    expect(window.localStorage.getItem('hbs.studio.dockWidth.v1')).toBe('620')

    setStudioDockMaximized(true)
    expect(getStudioProjectState()).toMatchObject({ dockOpen: true, dockMaximized: true })

    // Closing dock clears maximize flag so reopening restores split layout cleanly
    setStudioDockOpen(false)
    expect(getStudioProjectState()).toMatchObject({ dockOpen: false, dockMaximized: false })

    expect(toggleStudioDock()).toBe(true)
    openStudioSurface(singleProject.id, 'files')
    openStudioSurface(singleProject.id, 'diff')
    expect(getStudioProjectTabs(singleProject.id)).toEqual(['session', 'files', 'diff'])
    expect(getActiveStudioSurface(singleProject.id)).toBe('diff')

    // In-place replacement (e.g. new-tab launcher -> browser)
    openStudioSurface(singleProject.id, 'new-tab:1')
    openStudioSurface(singleProject.id, 'browser', { replaceSurface: 'new-tab:1' })
    expect(getStudioProjectTabs(singleProject.id)).toEqual(['session', 'files', 'diff', 'browser'])
    expect(getActiveStudioSurface(singleProject.id)).toBe('browser')

    selectStudioProjectFileRoot(multiProject.id, rootC.path)
    expect(getStudioProjectState().selectedFileRootByProject[multiProject.id]).toBe(rootC.path)

    // Switching projects isolates tab strips per project and clears maximize
    setStudioDockMaximized(true)
    enterStudioProject({ extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: multiProject.id })
    expect(getStudioProjectState()).toMatchObject({
      activeProject: { collectionId: multiProject.id },
      dockOpen: true,
      dockMaximized: false,
    })
    expect(getStudioProjectTabs(multiProject.id)).toEqual(['session'])
    expect(getStudioProjectTabs(singleProject.id)).toEqual(['session', 'files', 'diff', 'browser'])

    // Closing the last tab collapses the dock; reopening seeds a fresh new-tab launcher
    closeStudioSurface(multiProject.id, 'session')
    expect(getStudioProjectTabs(multiProject.id)).toEqual([])
    expect(getStudioProjectState().dockOpen).toBe(false)

    expect(toggleStudioDock()).toBe(true)
    const reopenedTabs = getStudioProjectTabs(multiProject.id)
    expect(reopenedTabs).toHaveLength(1)
    expect(reopenedTabs[0]?.startsWith('new-tab:')).toBe(true)

    closeStudioProject()
    expect(getStudioProjectState().activeProject).toBeNull()
  })

  it('enforces zero-trust slot ownership and read-write gating in workspaceSlotsV1 bridge', async () => {
    const ext = makeExtension(['sample-workspace.authoring'])
    const openEditor = vi.fn()
    const openSlotAttach = vi.fn()
    const detachSlot = vi.fn().mockResolvedValue(undefined)
    const hostBridge: WorkspaceSlotsHostBridge = {
      entries: [singleProject, multiProject, chatOnlyProject],
      openEditor,
      openSlotAttach,
      detachSlot,
    }
    const baseDoc: ExtensionAppDocument = {
      extensionId: 'ext-workspace',
      packageId: 'example.workspace',
      appId: 'hub',
      title: '工坊',
      srcDoc: '',
      url: 'hbs-extension://workspace/.hbs-app/hub',
      capabilities: { workspaceSlotsV1: 'read-write' },
    }

    // 1. Missing capability rejected
    const noCap = await performWorkspaceSlotsRequest(
      { ...baseDoc, capabilities: {} },
      ext,
      { type: 'list' },
      hostBridge,
      () => undefined,
    )
    expect(noCap.ok).toBe(false)

    // 2. Read-only allows list, rejects mutating actions
    const readDoc: ExtensionAppDocument = { ...baseDoc, capabilities: { workspaceSlotsV1: 'read' } }
    const readList = await performWorkspaceSlotsRequest(readDoc, ext, { type: 'list' }, hostBridge, () => undefined)
    expect(readList.ok).toBe(true)
    if (readList.ok && readList.value && 'items' in readList.value) {
      expect(readList.value.items.map((item) => item.id)).toEqual(['ws-a', 'col-multi'])
    }
    const readWriteAttempt = await performWorkspaceSlotsRequest(readDoc, ext, { type: 'create' }, hostBridge, () => undefined)
    expect(readWriteAttempt.ok).toBe(false)

    // 3. Cannot access builtin.chat or an unowned slot
    const forgedSlot = await performWorkspaceSlotsRequest(
      baseDoc,
      ext,
      { type: 'list', slotId: BUILTIN_CHAT_WORKSPACE_SLOT_ID },
      hostBridge,
      () => undefined,
    )
    expect(forgedSlot.ok).toBe(false)

    // 4. Cannot enter/edit/detach a workspace not mounted in this plugin's slot
    const unmounted = await performWorkspaceSlotsRequest(
      baseDoc,
      ext,
      { type: 'enter', id: chatOnlyProject.id },
      hostBridge,
      () => undefined,
    )
    expect(unmounted).toMatchObject({ ok: false, error: { code: 'not_found' } })

    // 5. Create delegates to Host WorkspaceCollections editor with defaultSlots + defaultProjectMemoryEnabled + auto-enter onSaved
    const created = await performWorkspaceSlotsRequest(baseDoc, ext, { type: 'create' }, hostBridge, () => undefined)
    expect(created.ok).toBe(true)
    expect(openEditor).toHaveBeenCalledWith(undefined, expect.objectContaining({
      defaultSlots: ['sample-workspace.authoring'],
      defaultProjectMemoryEnabled: true,
    }))
    const onSaved = openEditor.mock.calls[0]?.[1]?.onSaved as ((id: string) => void) | undefined
    onSaved?.('col-multi')
    expect(getStudioProjectState().activeProject).toEqual({
      extensionId: 'ext-workspace',
      slotId: 'sample-workspace.authoring',
      collectionId: 'col-multi',
    })

    // 6. Snapshot reflects activeProjectId & panelOpen, and toggle-panel flips panelOpen
    const snapBefore = buildWorkspaceSlotsSnapshot('ext-workspace', 'sample-workspace.authoring', hostBridge.entries)
    expect(snapBefore).toMatchObject({ activeProjectId: 'col-multi', panelOpen: true })
    const toggled = await performWorkspaceSlotsRequest(baseDoc, ext, { type: 'toggle-panel' }, hostBridge, () => undefined)
    expect(toggled.ok).toBe(true)
    expect(buildWorkspaceSlotsSnapshot('ext-workspace', 'sample-workspace.authoring', hostBridge.entries).panelOpen).toBe(false)

    // 7. Attach picker, edit, detach, and close
    await performWorkspaceSlotsRequest(baseDoc, ext, { type: 'open-attach-picker' }, hostBridge, () => undefined)
    expect(openSlotAttach).toHaveBeenCalledWith(expect.objectContaining({ slotId: 'sample-workspace.authoring' }))

    await performWorkspaceSlotsRequest(baseDoc, ext, { type: 'edit', id: 'col-multi' }, hostBridge, () => undefined)
    expect(openEditor).toHaveBeenCalledWith(multiProject)

    await performWorkspaceSlotsRequest(baseDoc, ext, { type: 'detach', id: 'col-multi' }, hostBridge, () => undefined)
    expect(detachSlot).toHaveBeenCalledWith('col-multi', 'sample-workspace.authoring')
    expect(getStudioProjectState().activeProject).toBeNull()
  })

  it('keeps non-Chat workspace projects and their sessions (even pinned) out of Chat sidebar projects, pinned, and recent', () => {
    const legacyEntry = makeCollection({
      id: 'ws-legacy',
      name: 'LegacyChat',
      roots: [rootB],
      explicit: false,
      slots: undefined,
    })
    const dualEntry = makeCollection({
      id: 'col-dual',
      name: 'DualMounted',
      roots: [rootC],
      explicit: true,
      slots: [BUILTIN_CHAT_WORKSPACE_SLOT_ID, 'sample-workspace.authoring'],
    })

    const studioNormalSession = makeSession({
      id: 's-studio-normal',
      title: 'Studio Normal',
      workspacePath: rootA.path,
    })
    const studioPinnedSession = makeSession({
      id: 's-studio-pinned',
      title: 'Studio Pinned',
      workspacePath: rootA.path,
      pinned: true,
    })
    const legacySession = makeSession({
      id: 's-legacy',
      title: 'Legacy Session',
      workspacePath: rootB.path,
    })
    const dualSession = makeSession({
      id: 's-dual',
      title: 'Dual Session',
      workspacePath: rootC.path,
      workspaceCollectionId: dualEntry.id,
    })
    const unboundRecentSession = makeSession({
      id: 's-unbound',
      title: 'Unbound Recent',
    })

    const model = buildSidebarModel(
      [studioNormalSession, studioPinnedSession, legacySession, dualSession, unboundRecentSession],
      [singleProject, legacyEntry, dualEntry],
      { version: 1, view: 'projects', sort: 'recent', sections: [], placements: {}, order: {}, collapsed: [] },
      false,
    )

    const projectsSection = model.sections.find((section) => section.id === 'projects')
    const pinnedSection = model.sections.find((section) => section.id === 'pinned')
    const recentSection = model.sections.find((section) => section.id === 'recent')

    const visibleProjectIds = (projectsSection?.items ?? [])
      .filter((item) => item.kind === 'project')
      .map((item) => item.id)
    expect(visibleProjectIds).toEqual(['ws-legacy', 'col-dual'])
    expect(visibleProjectIds).not.toContain('ws-a')

    // Neither normal nor pinned Studio-only sessions leak into recent or pinned
    const recentSessionIds = (recentSection?.items ?? [])
      .filter((item) => item.kind === 'session')
      .map((item) => item.row.session.id)
    expect(recentSessionIds).toEqual(['s-unbound'])

    const pinnedSessionIds = (pinnedSection?.items ?? [])
      .filter((item) => item.kind === 'session')
      .map((item) => item.row.session.id)
    expect(pinnedSessionIds).toEqual([])
  })

  it('opens ledger dialog strictly scoped to the Studio project in both active-session and draft modes', () => {
    const projectSession = makeSession({
      id: 's-studio-1',
      title: '项目对话 1',
      workspacePath: rootA.path,
      workspaceCollectionId: multiProject.id,
      updatedAt: 200,
    })
    const globalSession = makeSession({
      id: 's-global-chat',
      title: '主对话其他工作区',
      workspacePath: rootB.path,
      updatedAt: 300,
    })
    useWorkbenchStore.setState({
      currentSessionId: globalSession.id,
      sessions: [globalSession, projectSession],
      workbenchPanel: {
        ...useWorkbenchStore.getState().workbenchPanel,
        ledgerSessionId: 'global-ledger-target',
      },
    })
    enterStudioProject({ extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: multiProject.id })

    // 1. Auto-resolves preferred project session even before manual picker click
    openStudioSurface(multiProject.id, 'ledger', { project: multiProject })
    expect(useWorkbenchStore.getState().ledgerDialog).toEqual({
      open: true,
      scope: 'studio',
      collectionId: multiProject.id,
      sessionId: 's-studio-1',
      primarySessionId: 's-studio-1',
      sideSessionId: null,
      primaryKindLabel: '项目会话',
    })
    expect(useWorkbenchStore.getState().workbenchPanel.ledgerSessionId).toBe('global-ledger-target')

    // 2. When in draft mode, opens with null primarySessionId instead of falling back to global chat
    beginStudioProjectDraft(multiProject.id)
    openStudioSurface(multiProject.id, 'ledger', { project: multiProject })
    expect(useWorkbenchStore.getState().ledgerDialog).toEqual({
      open: true,
      scope: 'studio',
      collectionId: multiProject.id,
      sessionId: null,
      primarySessionId: null,
      sideSessionId: null,
      primaryKindLabel: '项目会话',
    })
  })
})

// SPDX-License-Identifier: MPL-2.0
import { VideoStudioBridge } from './bridge.ts'
import { subscribeVideoStudioLocale, t } from './i18n.ts'
import { createInitialIntentForRecipe } from './state.ts'
import type {
  HbsPluginFileLease,
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsSnapshot,
  StudioSubject,
  VideoProjectSummary,
  VideoStudioChangedEvent,
} from './types'
import { VideoHomeView } from './views/homeView.ts'
import { VideoProjectView } from './views/projectView.ts'

const content = document.querySelector('#content') as HTMLElement
const statusEl = document.querySelector('#status') as HTMLElement

let activeView: 'home' | 'project' = 'home'
let pendingProjectId: string | null = null
let creatingProjectInFlight = false
let workspaceSlots: HbsWorkspaceSlotsSnapshot | null = null
let projects: VideoProjectSummary[] = []
let subjects: StudioSubject[] = []
let fileLeases: HbsPluginFileLease[] = []
let hydrated = false
let dirtyWhileInactive = false
let lastAppliedRouteKey = ''
let refreshPending = false
let refreshAgain = false
let toastTimer: ReturnType<typeof setTimeout> | undefined

function routeKeyOf(queryParams: Record<string, string>): string {
  return `${queryParams.view ?? ''}|${queryParams.projectId ?? ''}`
}

function showToast(message: string): void {
  statusEl.textContent = message
  statusEl.hidden = !message
  clearTimeout(toastTimer)
  if (message) {
    toastTimer = setTimeout(() => {
      statusEl.hidden = true
    }, 3200)
  }
}

const bridge = new VideoStudioBridge({
  onReady: () => {
    lastAppliedRouteKey = ''
    scheduleRefresh()
    if (bridge.hasModality()) {
      void bridge.getModalityCapabilities()
        .then(channels => homeView.updateData({ channels }))
        .catch(() => homeView.updateData({ channels: null }))
    } else {
      homeView.updateData({ channels: null })
    }
  },
  onRouteContext: (queryParams, isActive) => {
    if (!isActive) return
    const nextRouteKey = routeKeyOf(queryParams)
    if (queryParams.view === 'project' && queryParams.projectId) {
      activeView = 'project'
      pendingProjectId = queryParams.projectId
    } else if (queryParams.view === 'home') {
      activeView = 'home'
    }
    syncViews()
    if (hydrated && !dirtyWhileInactive && nextRouteKey === lastAppliedRouteKey) return
    lastAppliedRouteKey = nextRouteKey
    dirtyWhileInactive = false
    scheduleRefresh()
  },
  onChanged: (event: VideoStudioChangedEvent) => {
    if (!bridge.active) {
      dirtyWhileInactive = true
      return
    }
    if (activeView === 'project' && event.projectId && event.projectId === projectView.getActiveProjectId()) {
      scheduleRefresh()
    } else if (activeView === 'home') {
      scheduleRefresh()
    }
  },
  onEnvironmentChanged: () => {
    document.title = t('视频')
    homeView.onEnvironmentChanged()
    projectView.onEnvironmentChanged()
  },
  onWorkspaceSlotsChanged: snapshot => {
    applyWorkspaceSlotsSnapshot(snapshot)
  },
  onFileLeasesDropped: leases => {
    fileLeases = [...leases, ...fileLeases.filter(prev => !leases.some(next => next.leaseId === prev.leaseId))]
    projectView.updateFileLeases(fileLeases)
    if (activeView === 'home') {
      homeView.handleDroppedLeases(leases)
    } else {
      void projectView.ingestLeases(leases, 'spine')
    }
  },
  onFileLeaseDropEnd: () => {
    homeView.setDropActive(false)
  },
  onMediaPreviewEvent: event => {
    if (event.type === 'quote' && event.timeRange && bridge.hasConversationDrafts()) {
      void bridge
        .quoteTimeRange(event.timeRange, 'side')
        .then(() => showToast(t('已将媒体预览区间写入宿主制片会话输入器')))
        .catch(err => showToast(err instanceof Error ? err.message : String(err)))
    }
  },
  onError: showToast,
})

const homeView = new VideoHomeView(bridge, {
  onCreateAndOpenProject: async opts => {
    creatingProjectInFlight = true
    try {
      let projectId: string
      if (opts.slotItem && bridge.hasWorkspaceSlots()) {
        await bridge.workspaceSlots({ type: 'enter', id: opts.slotItem.id })
      }
      const existing = opts.slotItem
        ? projects.find(p => p.projectId === opts.slotItem?.id)
        : undefined
      const created = existing ?? await bridge.callVideoEngine<VideoProjectSummary>('video_workspace', 'create_project', {
        ...(opts.slotItem ? { projectId: opts.slotItem.id } : {}),
        title: opts.title,
      })
      projectId = created.projectId
      const initialIntent = createInitialIntentForRecipe(projectId, created.revision, opts.recipeId, opts.subjectIds)
      await bridge.callVideoEngine('video_timeline_compile', 'commit_intent', {
        projectId,
        intent: initialIntent,
        summary: t('初始化配方 {{recipeId}}', { recipeId: opts.recipeId }),
      })
      activeView = 'project'
      pendingProjectId = projectId
      syncViews()
      await projectView.loadProject(projectId)
      if (opts.leases.length > 0) {
        await projectView.ingestLeases(opts.leases, 'spine')
      }
      if (opts.prompt.trim() && bridge.hasConversationDrafts()) {
        await bridge.insertDraftText(opts.prompt.trim(), 'side')
        showToast(t('已进入制片台，首轮起片提示词已写入宿主侧栏输入器（待确认发送）'))
      }
      scheduleRefresh()
    } finally {
      creatingProjectInFlight = false
    }
  },
  onOpenProject: async (projectId, slotItem) => {
    if (slotItem && bridge.hasWorkspaceSlots()) {
      await bridge.workspaceSlots({ type: 'enter', id: slotItem.id })
    }
    activeView = 'project'
    pendingProjectId = projectId
    syncViews()
    await projectView.loadProject(projectId)
    scheduleRefresh()
  },
  onRefresh: () => runRefresh(),
  onToast: showToast,
})

const projectView = new VideoProjectView(bridge, {
  onBackHome: () => {
    if (workspaceSlots?.activeProjectId && bridge.hasWorkspaceSlots()) {
      void bridge.workspaceSlots({ type: 'close' }).catch(() => undefined)
    }
    activeView = 'home'
    syncViews()
    scheduleRefresh()
  },
  onSwitchProject: projectId => {
    pendingProjectId = projectId
    void projectView.loadProject(projectId).catch(err => showToast(err instanceof Error ? err.message : String(err)))
  },
  onToast: showToast,
})

function syncViews(): void {
  homeView.root.hidden = activeView !== 'home'
  projectView.root.hidden = activeView !== 'project'
}

async function ensureProjectForSlot(slotItem: HbsWorkspaceSlotProjectItem): Promise<string> {
  const existing = projects.find(p => p.projectId === slotItem.id)
  if (existing) return existing.projectId
  const created = await bridge.callVideoEngine<VideoProjectSummary>('video_workspace', 'create_project', {
    projectId: slotItem.id,
    title: slotItem.name,
  })
  return created.projectId
}

function applyWorkspaceSlotsSnapshot(snapshot: HbsWorkspaceSlotsSnapshot): void {
  workspaceSlots = snapshot
  homeView.updateData({ workspaceSlots: snapshot })
  projectView.updateWorkspaceSlots(snapshot)
  if (!creatingProjectInFlight && snapshot.activeProjectId && activeView === 'home' && bridge.hasPluginService()) {
    const activeItem = snapshot.items.find(item => item.id === snapshot.activeProjectId)
    if (activeItem) {
      void ensureProjectForSlot(activeItem)
        .then(projectId => {
          activeView = 'project'
          pendingProjectId = projectId
          syncViews()
          return runRefresh()
        })
        .catch(err => showToast(err instanceof Error ? err.message : String(err)))
    }
  }
}

async function runRefresh(): Promise<void> {
  if (!bridge.ready || !bridge.active) return
  dirtyWhileInactive = false

  if (bridge.hasWorkspaceSlots()) {
    try {
      const snap = await bridge.workspaceSlots({ type: 'list' })
      if (snap && Array.isArray(snap.items)) {
        workspaceSlots = snap
        projectView.updateWorkspaceSlots(snap)
      }
    } catch {
      // Keep UI usable when workspace slots are unavailable.
    }
  }

  if (bridge.hasFileLeases()) {
    try {
      fileLeases = await bridge.listFileLeases()
      projectView.updateFileLeases(fileLeases)
    } catch {
      fileLeases = []
    }
  }

  if (bridge.hasPluginService()) {
    try {
      projects = await bridge.callVideoEngine<VideoProjectSummary[]>('video_workspace', 'list_projects')
      projectView.updateProjectsList(projects)
    } catch {
      projects = []
    }

    const subjectProbeId = pendingProjectId || workspaceSlots?.activeProjectId || projects[0]?.projectId
    if (subjectProbeId) {
      try {
        const res = await bridge.callVideoEngine<{ subjects?: StudioSubject[] }>('video_workspace', 'list_subjects', {
          projectId: subjectProbeId,
        })
        subjects = res?.subjects ?? []
      } catch {
        subjects = []
      }
    }
  }

  homeView.updateData({
    projects,
    workspaceSlots,
    subjects,
    fileLeases,
  })

  if (activeView === 'project') {
    const targetId = pendingProjectId || workspaceSlots?.activeProjectId || projects[0]?.projectId
    if (targetId && bridge.hasPluginService()) {
      await projectView.loadProject(targetId)
      pendingProjectId = targetId
    } else if (!targetId) {
      activeView = 'home'
      syncViews()
    }
  }

  hydrated = true
  document.documentElement.dataset.hbsSnapshotReady = 'true'
}

function scheduleRefresh(): void {
  if (refreshPending) {
    refreshAgain = true
    return
  }
  refreshPending = true
  void runRefresh()
    .catch(err => showToast(err instanceof Error ? err.message : String(err)))
    .finally(() => {
      refreshPending = false
      if (refreshAgain) {
        refreshAgain = false
        scheduleRefresh()
      }
    })
}

content.replaceChildren(homeView.root, projectView.root)
document.title = t('视频')
syncViews()

const unsubscribeLocale = subscribeVideoStudioLocale(() => {
  document.title = t('视频')
  homeView.onEnvironmentChanged()
  projectView.onEnvironmentChanged()
})

window.addEventListener('dragenter', event => {
  if (bridge.hasFileLeases() && event.dataTransfer?.types.includes('Files')) {
    bridge.setFileLeaseDropTarget(true)
    if (activeView === 'home') homeView.setDropActive(true)
  }
})

window.addEventListener('keydown', event => {
  if (activeView === 'project') {
    projectView.handleKeyDown(event)
  }
})

window.addEventListener('beforeunload', () => {
  unsubscribeLocale()
  projectView.destroy()
  bridge.destroy()
})

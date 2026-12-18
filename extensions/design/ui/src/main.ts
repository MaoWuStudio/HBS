// SPDX-License-Identifier: MPL-2.0
import { DesignBridge } from './bridge'
import { DesignHomeView } from './homeView'
import { DesignProjectView } from './projectView'
import type { DesignCatalog, DesignWorkspaceSlotItem, DesignWorkspaceSlotsSnapshot } from './types'

const content = document.querySelector('#content') as HTMLElement
const statusEl = document.querySelector('#status') as HTMLElement

let activeView: 'home' | 'project' = 'home'
let pendingProjectId: string | null = null
let workspaceSlots: DesignWorkspaceSlotsSnapshot | null = null
let lastCatalog: DesignCatalog | null = null
let hydrated = false
let dirtyWhileInactive = false
let lastAppliedRouteKey = ''
let refreshPending = false
let refreshAgain = false
let toastTimer: ReturnType<typeof setTimeout> | undefined

function routeKeyOf(queryParams: Record<string, string>): string {
  return `${queryParams.view ?? ''}|${queryParams.projectId ?? ''}|${queryParams.tab ?? ''}`
}

function showToast(message: string): void {
  statusEl.textContent = message
  statusEl.hidden = !message
  clearTimeout(toastTimer)
  if (message) toastTimer = setTimeout(() => { statusEl.hidden = true }, 3200)
}

const bridge = new DesignBridge({
  onReady: () => {
    lastAppliedRouteKey = ''
    scheduleRefresh()
  },
  onRouteContext: (queryParams, isActive) => {
    if (!isActive) return
    const nextRouteKey = routeKeyOf(queryParams)
    if (queryParams.view === 'project' && queryParams.projectId) {
      activeView = 'project'
      pendingProjectId = queryParams.projectId
    } else if (queryParams.view === 'home') {
      activeView = 'home'
      if (queryParams.tab === 'subj' || queryParams.tab === 'tpl' || queryParams.tab === 'proj') {
        homeView.setListTab(queryParams.tab)
      }
    }
    syncViews()
    if (hydrated && !dirtyWhileInactive && nextRouteKey === lastAppliedRouteKey) return
    lastAppliedRouteKey = nextRouteKey
    dirtyWhileInactive = false
    scheduleRefresh()
  },
  onChanged: () => {
    if (!bridge.active) {
      dirtyWhileInactive = true
      return
    }
    scheduleRefresh()
  },
  onWorkspaceSlotsChanged: snapshot => {
    applyWorkspaceSlotsSnapshot(snapshot)
  },
  onError: showToast,
})

async function ensureBoardForWorkspaceProject(slotItem: DesignWorkspaceSlotItem): Promise<string> {
  const catalog = lastCatalog ?? await bridge.workspace<DesignCatalog>('list')
  lastCatalog = catalog
  const existing = catalog.projects.find(p =>
    p.name === slotItem.name
    || (slotItem.primaryPathLabel && p.pathHint === slotItem.primaryPathLabel),
  )
  if (existing) return existing.id
  const created = await bridge.workspace<{ projectId: string }>('createProject', {
    name: slotItem.name,
    kind: 'adopted',
    artifactKind: 'ui',
    templateId: 'ui-desktop',
    pathHint: slotItem.primaryPathLabel || 'src/',
    summary: slotItem.pathSummary || '已接入本地工作区进行设计协作',
    subjectIds: ['hbs-ds'],
  })
  return created.projectId
}

function applyWorkspaceSlotsSnapshot(snapshot: DesignWorkspaceSlotsSnapshot): void {
  workspaceSlots = snapshot
  homeView.updateWorkspaceSlots(snapshot)
  projectView.updateWorkspaceSlots(snapshot)
  if (snapshot.activeProjectId && activeView === 'home') {
    const activeItem = snapshot.items.find(item => item.id === snapshot.activeProjectId)
    if (activeItem) {
      void ensureBoardForWorkspaceProject(activeItem)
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

const homeView = new DesignHomeView(bridge, {
  onOpenProject: projectId => {
    activeView = 'project'
    pendingProjectId = projectId
    syncViews()
    void runRefresh()
  },
  onOpenWorkspaceProject: async slotItem => {
    try {
      await bridge.workspaceSlots({ type: 'enter', id: slotItem.id })
      const projectId = await ensureBoardForWorkspaceProject(slotItem)
      activeView = 'project'
      pendingProjectId = projectId
      syncViews()
      await runRefresh()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打开设计工作区失败。')
    }
  },
  onRefresh: () => runRefresh(),
  onToast: showToast,
})

const projectView = new DesignProjectView(bridge, {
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
    void runRefresh()
  },
  onToast: showToast,
})

function syncViews(): void {
  homeView.root.hidden = activeView !== 'home'
  projectView.root.hidden = activeView !== 'project'
}

content.replaceChildren(homeView.root, projectView.root)
syncViews()

async function runRefresh(): Promise<void> {
  if (!bridge.ready || !bridge.active) return
  dirtyWhileInactive = false
  const catalog = await bridge.workspace<DesignCatalog>('list')
  lastCatalog = catalog
  if (bridge.hasWorkspaceSlots()) {
    try {
      const snapshot = await bridge.workspaceSlots<DesignWorkspaceSlotsSnapshot>({ type: 'list' })
      if (snapshot && Array.isArray(snapshot.items)) {
        workspaceSlots = snapshot
        homeView.updateWorkspaceSlots(snapshot)
        projectView.updateWorkspaceSlots(snapshot)
      }
    } catch {
      // Ignore unavailable workspaceSlotsV1 in headless contexts.
    }
  }
  homeView.update(catalog)
  projectView.updateCatalog(catalog)
  if (activeView === 'project') {
    const targetId = pendingProjectId ?? projectView.getProjectId() ?? catalog.projects[0]?.id ?? null
    if (targetId) {
      pendingProjectId = null
      await projectView.openProject(targetId, catalog)
    } else {
      activeView = 'home'
      syncViews()
    }
  }
  hydrated = true
  document.documentElement.dataset.hbsSnapshotReady = 'true'
}

function scheduleRefresh(): void {
  if (!bridge.ready || !bridge.active) return
  if (refreshPending) {
    refreshAgain = true
    return
  }
  refreshPending = true
  queueMicrotask(() => {
    void runRefresh()
      .catch(err => showToast(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        refreshPending = false
        if (refreshAgain) {
          refreshAgain = false
          scheduleRefresh()
        }
      })
  })
}

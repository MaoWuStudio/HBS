// SPDX-License-Identifier: MPL-2.0
import { renderSnapshotSummary, StudioBridge } from './bridge'
import { HubView } from './hubView'
import { ProjectCanvasView } from './projectCanvasView'
import { StudioView } from './studioView'
import type { HubTabId, LibraryInfo, StudioProjectItem, WorkspaceSlotsSnapshot } from './types'

const content = document.querySelector('#content') as HTMLElement
const snapshotStage = document.querySelector('#snapshot-stage') as HTMLElement
const statusEl = document.querySelector('#status') as HTMLElement

let route: Record<string, string> = {}
let currentWorld: string | null = null
let activeSurface: 'hub' | 'work' | 'project' = 'hub'
let hydrated = false
let dirtyWhileInactive = false
let lastAppliedRouteKey = ''
let clockDeadlineAt: number | null = null
let refreshPending = false
let refreshAgain = false
let clockTimer: ReturnType<typeof setTimeout> | undefined
let toastTimer: ReturnType<typeof setTimeout> | undefined

function routeKeyOf(queryParams: Record<string, string>): string {
  return `${queryParams.tab ?? ''}|${queryParams.worldId ?? ''}`
}

function showToast(message: string): void {
  statusEl.textContent = message
  statusEl.hidden = !message
  clearTimeout(toastTimer)
  if (message) {
    toastTimer = setTimeout(() => { statusEl.hidden = true }, 3200)
  }
}

function closeActiveProject(notifyHost = true): void {
  const wasProject = activeSurface === 'project' || projectCanvasView.getProject() !== null
  projectCanvasView.clear()
  if (activeSurface === 'project') {
    activeSurface = 'hub'
    syncSurfaceVisibility()
  }
  if (notifyHost && wasProject) {
    void bridge.workspaceSlots({ type: 'close' }).catch(() => undefined)
  }
}

function stopRunningWorld(): void {
  clearTimeout(clockTimer)
  clockTimer = undefined
  clockDeadlineAt = null
  studioView.closeWorld()
  currentWorld = null
  if (activeSurface === 'work') {
    activeSurface = 'hub'
  }
  hubView.setRunningWorld(null)
  syncSurfaceVisibility()
  hubView.render()
}

const bridge = new StudioBridge({
  onReady: () => {
    lastAppliedRouteKey = routeKeyOf(route)
    scheduleRefresh()
  },
  onRouteContext: (queryParams, isActive) => {
    route = queryParams
    if (!isActive) {
      clearTimeout(clockTimer)
      clockTimer = undefined
      return
    }
    const nextRouteKey = routeKeyOf(queryParams)
    if (queryParams.tab === 'stage' && queryParams.worldId) {
      closeActiveProject(true)
      activeSurface = 'work'
    } else if (queryParams.tab === 'store' || queryParams.tab === 'library' || queryParams.tab === 'studio') {
      closeActiveProject(true)
      hubView.setTab(queryParams.tab)
      activeSurface = 'hub'
    }
    syncSurfaceVisibility()

    if (hydrated && !dirtyWhileInactive && nextRouteKey === lastAppliedRouteKey) {
      if (clockDeadlineAt !== null) {
        const remaining = clockDeadlineAt - Date.now()
        if (remaining <= 0) {
          scheduleRefresh()
        } else {
          clearTimeout(clockTimer)
          clockTimer = setTimeout(() => scheduleRefresh(), remaining)
        }
      }
      return
    }
    lastAppliedRouteKey = nextRouteKey
    dirtyWhileInactive = false
    scheduleRefresh()
  },
  onSnapshotMode: async summary => {
    content.hidden = true
    snapshotStage.hidden = false
    statusEl.hidden = true
    await renderSnapshotSummary(snapshotStage, summary)
    document.documentElement.dataset.hbsSnapshotReady = 'true'
  },
  onWorldChanged: () => {
    if (!bridge.active) {
      dirtyWhileInactive = true
      return
    }
    scheduleRefresh()
  },
  onWorkspaceSlotsChanged: snapshot => {
    applyWorkspaceSlotsSnapshot(snapshot)
  },
  onError: message => showToast(message),
})

const hubView = new HubView(bridge, {
  onOpenWork: (worldId: string) => {
    closeActiveProject(true)
    currentWorld = worldId
    activeSurface = 'work'
    hubView.setRunningWorld(worldId)
    syncSurfaceVisibility()
    void bridge.library<LibraryInfo>('select', { worldId }).then(info =>
      studioView.openWorld(worldId, info),
    )
  },
  onOpenProject: (project: StudioProjectItem) => {
    projectCanvasView.openProject(project)
    activeSurface = 'project'
    syncSurfaceVisibility()
  },
  onResumeRunning: () => {
    if (!studioView.getWorldId()) return
    closeActiveProject(true)
    activeSurface = 'work'
    syncSurfaceVisibility()
  },
  onStopRunning: () => {
    stopRunningWorld()
  },
  onRefresh: () => runRefresh(),
  onRefreshProjects: () => refreshProjects(),
  onToast: showToast,
})

const studioView = new StudioView(bridge, {
  onBackToHub: targetTab => {
    activeSurface = 'hub'
    hubView.setRunningWorld(studioView.getWorldId())
    hubView.setTab(targetTab)
    syncSurfaceVisibility()
    scheduleRefresh()
  },
  onExitWork: () => {
    stopRunningWorld()
  },
  onToast: showToast,
})

const projectCanvasView = new ProjectCanvasView(bridge, {
  onCloseProject: () => {
    closeActiveProject(true)
    hubView.setTab('studio')
    void refreshProjects()
  },
  onToast: showToast,
})

function syncSurfaceVisibility(): void {
  hubView.root.hidden = activeSurface !== 'hub'
  studioView.root.hidden = activeSurface !== 'work'
  projectCanvasView.root.hidden = activeSurface !== 'project'

  if (activeSurface !== 'hub') hubView.root.setAttribute('inert', '')
  else hubView.root.removeAttribute('inert')

  if (activeSurface !== 'work') studioView.root.setAttribute('inert', '')
  else studioView.root.removeAttribute('inert')

  if (activeSurface !== 'project') projectCanvasView.root.setAttribute('inert', '')
  else projectCanvasView.root.removeAttribute('inert')
}

content.replaceChildren(hubView.root, studioView.root, projectCanvasView.root)
syncSurfaceVisibility()

function applyWorkspaceSlotsSnapshot(snapshot: WorkspaceSlotsSnapshot): void {
  const items = Array.isArray(snapshot.items) ? snapshot.items : []
  hubView.updateProjects(items)

  if (snapshot.activeProjectId) {
    const matched = items.find(item => item.id === snapshot.activeProjectId)
    if (matched) {
      projectCanvasView.syncProject(matched, snapshot.panelOpen)
      if (activeSurface !== 'project') {
        activeSurface = 'project'
        syncSurfaceVisibility()
      }
      return
    }
  }

  if (activeSurface === 'project') {
    projectCanvasView.clear()
    activeSurface = 'hub'
    hubView.setTab('studio')
    syncSurfaceVisibility()
  }
}

async function refreshProjects(): Promise<void> {
  if (!bridge.ready) return
  try {
    const snapshot = await bridge.workspaceSlots<WorkspaceSlotsSnapshot>({ type: 'list' })
    if (snapshot && Array.isArray(snapshot.items)) {
      applyWorkspaceSlotsSnapshot(snapshot)
      return
    }
    hubView.updateProjects([])
  } catch {
    hubView.updateProjects([])
  }
}

async function runRefresh(): Promise<void> {
  if (!bridge.ready || !bridge.active) return
  dirtyWhileInactive = false
  const info = await bridge.library<LibraryInfo>('list')
  currentWorld = route.worldId ?? currentWorld ?? info.activeWorldId
  if (route.worldId && info.activeWorldId !== route.worldId && info.worlds.some(w => w.id === route.worldId)) {
    await bridge.library('select', { worldId: route.worldId })
  }

  const desiredTab = route.tab
  if (desiredTab === 'store' || desiredTab === 'library' || desiredTab === 'studio') {
    if (activeSurface === 'hub') hubView.setTab(desiredTab as HubTabId)
  }

  const runningId = studioView.getWorldId()
  hubView.setRunningWorld(runningId)
  hubView.update(info, currentWorld)
  studioView.updateLibrary(info)
  await refreshProjects()

  if (activeSurface === 'work' && currentWorld) {
    if (studioView.getWorldId() !== currentWorld) {
      await studioView.openWorld(currentWorld, info)
      hubView.setRunningWorld(studioView.getWorldId())
    } else {
      await studioView.reloadAll()
    }
  }

  hydrated = true
  document.documentElement.dataset.hbsSnapshotReady = 'true'

  const pumpWorldId = studioView.getWorldId() ?? currentWorld
  if (pumpWorldId) {
    await bridge.pump(pumpWorldId)
    clearTimeout(clockTimer)
    clockDeadlineAt = null
    const tick = await bridge.stage<{ nextAt: number | null; now: number }>('nextTick', pumpWorldId)
    if (tick?.nextAt !== null && tick?.nextAt !== undefined) {
      const wait = Math.max(250, Math.min(30_000, Number(tick.nextAt) - Number(tick.now)))
      clockDeadlineAt = Date.now() + wait
      clockTimer = setTimeout(() => scheduleRefresh(), wait)
    }
  }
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

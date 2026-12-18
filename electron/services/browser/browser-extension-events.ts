// SPDX-License-Identifier: MPL-2.0
import type { IpcMainInvokeEvent, IpcMainServiceWorkerInvokeEvent, ServiceWorkerMain, Session, WebContents, WebFrameMain } from 'electron'

export type ExtensionEvent = IpcMainInvokeEvent | IpcMainServiceWorkerInvokeEvent

export function sourceSession(event: ExtensionEvent) {
  return event.type === 'service-worker' ? event.session : event.sender.session
}

function ownsFrame(frame: WebFrameMain | null, id: string): frame is WebFrameMain {
  const origin = `chrome-extension://${id}`
  return Boolean(frame && !frame.isDestroyed() && !frame.detached && frame.origin === origin && frame.url.startsWith(`${origin}/`))
}

export function ownsExtensionSource(event: ExtensionEvent, id: unknown, session: Session): id is string {
  if (typeof id !== 'string' || !/^[a-p]{32}$/u.test(id) || sourceSession(event) !== session) return false
  return event.type === 'service-worker'
    ? event.serviceWorker.scope.startsWith(`chrome-extension://${id}/`)
    : ownsFrame(event.senderFrame, id)
}

const permissions = new Map(Object.entries({
  webRequest: 'webRequest', search: 'search', sessions: 'sessions', history: 'history', topSites: 'topSites', scripting: 'scripting', bookmarks: 'bookmarks', cookies: 'cookies', notifications: 'notifications', contextMenus: 'contextMenus', webNavigation: 'webNavigation',
  downloads: 'downloads', debugger: 'debugger', tabGroups: 'tabGroups', sidePanel: 'sidePanel', storage: 'storage', userScripts: 'userScripts',
}))

export function extensionApiPermission(method: string) {
  if (method === 'downloads.open') return 'downloads.open'
  if (method === 'runtime.sidePanelContexts') return 'sidePanel'
  return permissions.get(method.split('.')[0])
}

interface Subscribers {
  frames: Map<WebContents, WeakMap<WebFrameMain, Set<string>>>
  workers: Map<string, WorkerSubscription>
}
interface PendingEvent { name: string; args: unknown[]; done: () => void }
interface WorkerSubscription {
  id: string; scope: string; versionId: number; names: Set<string>
  pending: PendingEvent[]; wake?: symbol
}
type WorkerStatus = Electron.ServiceWorkersRunningStatusChangedEventParams['runningStatus']
function cancelPending(route: WorkerSubscription, name?: string) {
  route.pending = route.pending.filter(event => {
    if (name !== undefined && event.name !== name) return true
    event.done()
    return false
  })
  if (!route.pending.length) route.wake = undefined
}

export class BrowserExtensionEvents {
  private readonly subscribers = new Map<string, Subscribers>()
  private readonly observed = new WeakSet<WebContents>()
  private readonly active = new Map<number, { status: WorkerStatus; worker: ServiceWorkerMain; scope: string }>()
  constructor(private readonly session: Session, private readonly permitted: (id: string, name: string, subscribing?: boolean) => boolean) {}

  listen(event: ExtensionEvent, id: string, name: unknown, add: boolean) {
    if (typeof name !== 'string' || !/^[a-zA-Z]+\.on[A-Z][a-zA-Z]*$/u.test(name)) throw new Error('扩展事件无效。')
    if (add && !this.permitted(id, name, true)) throw new Error('扩展缺少订阅此事件的权限。')
    let state = this.subscribers.get(id)
    if (!state) {
      if (!add) return
      state = { frames: new Map(), workers: new Map() }
      this.subscribers.set(id, state)
    }
    if (event.type === 'service-worker') {
      const { scope, versionId } = event.serviceWorker
      let route = state.workers.get(scope)
      if (add) {
        if (!route || versionId > route.versionId) {
          if (route) cancelPending(route)
          route = { id, scope, versionId, names: new Set(), pending: [] }
          state.workers.set(scope, route)
        }
        if (route.versionId === versionId) route.names.add(name)
      } else if (route?.versionId === versionId) {
        route.names.delete(name)
        cancelPending(route, name)
        if (!route.names.size) state.workers.delete(scope)
      }
    } else {
      const frame = event.senderFrame
      if (!ownsFrame(frame, id)) throw new Error('扩展来源无效。')
      const contents = event.sender
      const frames = state.frames.get(contents) ?? new WeakMap<WebFrameMain, Set<string>>()
      state.frames.set(contents, frames)
      if (!this.observed.has(contents)) {
        this.observed.add(contents)
        contents.once('destroyed', () => { for (const listeners of this.subscribers.values()) listeners.frames.delete(contents) })
      }
      const names = frames.get(frame) ?? new Set<string>()
      frames.set(frame, names)
      if (add) names.add(name)
      else {
        names.delete(name)
        if (!names.size) frames.delete(frame)
        if (!contents.mainFrame.framesInSubtree.some(current => frames.has(current))) state.frames.delete(contents)
      }
    }
    if (!state.workers.size && !state.frames.size) this.subscribers.delete(id)
  }

  workerStatus(versionId: number, status: WorkerStatus, worker?: ServiceWorkerMain) {
    const current = this.active.get(versionId)
    const instance = worker ?? current?.worker
    if (!instance) {
      // A wake can fail before Chromium exposes a ServiceWorkerMain instance.
      if (status === 'stopped') for (const state of this.subscribers.values()) {
        for (const route of state.workers.values()) if (route.versionId === versionId) cancelPending(route)
      }
      return
    }
    // Electron may have destroyed the native worker by the stopped callback.
    const scope = current?.scope ?? instance.scope, id = new URL(scope).hostname
    const route = this.subscribers.get(id)?.workers.get(scope)
    if (status === 'stopped') this.active.delete(versionId)
    else this.active.set(versionId, { status, worker: instance, scope })
    if (!route || route.versionId !== versionId) return
    if (status === 'running') this.flush(route, instance)
    else if (status === 'stopped' && current?.status === 'stopping' && route.pending.length) {
      // Events that arrived during idle shutdown belong to the next wake.
      void this.wake(route)
    } else if (status === 'stopped' || status === 'stopping' && current?.status !== 'stopping') cancelPending(route)
  }

  private send(route: WorkerSubscription, worker: ServiceWorkerMain, name: string, args: unknown[]) {
    if (this.subscribers.get(route.id)?.workers.get(route.scope) !== route || !route.names.has(name) || !this.permitted(route.id, name)) return
    try {
      if (worker.scope === route.scope && worker.versionId === route.versionId) worker.send(`hbs:extension-event:${name}`, ...args)
    } catch { /* Chromium retired the worker before the IPC was sent. */ }
  }

  private flush(route: WorkerSubscription, worker: ServiceWorkerMain) {
    const pending = route.pending
    route.pending = []
    route.wake = undefined
    for (const event of pending) {
      this.send(route, worker, event.name, event.args)
      event.done()
    }
  }

  private async wake(route: WorkerSubscription) {
    const token = route.wake = Symbol()
    try {
      const worker = await this.session.serviceWorkers.startWorkerForScope(route.scope)
      if (route.wake !== token) return
      if (worker.versionId !== route.versionId || worker.scope !== route.scope) { cancelPending(route); return }
      // Chromium can expose the instance during top-level evaluation, while
      // unsolicited worker IPC is still dropped. Wait for the running event.
      const live = this.active.get(route.versionId)
      if (!live) {
        this.active.set(route.versionId, { scope: route.scope, worker, status: 'running' })
        this.flush(route, worker)
      }
    } catch {
      if (route.wake === token && this.active.get(route.versionId)?.status !== 'starting') cancelPending(route)
    }
  }

  async emit(id: string, name: string, args: unknown[], readyWorker?: ServiceWorkerMain) {
    const state = this.subscribers.get(id)
    if (!state || !this.permitted(id, name)) return
    const channel = `hbs:extension-event:${name}`
    for (const [contents, frames] of state.frames) {
      if (contents.isDestroyed()) continue
      for (const frame of contents.mainFrame.framesInSubtree) {
        if (frames.get(frame)?.has(name) && ownsFrame(frame, id)) frame.send(channel, ...args)
      }
    }
    const deliveries: Promise<void>[] = []
    for (const route of state.workers.values()) {
      if (!route.names.has(name)) continue
      const live = this.active.get(route.versionId)
      if (live?.status === 'running') {
        this.send(route, live.worker, name, args)
      } else if (readyWorker?.scope === route.scope && readyWorker.versionId === route.versionId) {
        this.send(route, readyWorker, name, args)
      } else {
        deliveries.push(new Promise<void>(done => route.pending.push({ name, args, done })))
        if (!live && !route.wake) void this.wake(route)
      }
    }
    await Promise.all(deliveries)
  }

  revoke(id: string) {
    for (const route of this.subscribers.get(id)?.workers.values() ?? []) cancelPending(route)
    for (const [versionId, live] of this.active) if (new URL(live.scope).hostname === id) this.active.delete(versionId)
    this.subscribers.delete(id)
  }
}

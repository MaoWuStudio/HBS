// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HbsBrowserCompanionBrowserKind as BrowserKind, HbsBrowserCompanionProfile as Profile, HbsBrowserCompanionState, HbsBrowserCompanionTab as Tab } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserActionAuthorizer, BrowserAutomation } from '@shared/browser/browserControlPlugin'
import type { BrowserControllerIdentity, BrowserPageFrame } from '@shared/browser/browserPresentation'
import type { BrowserWorkbenchActionRequest, BrowserWorkbenchBounds } from '@shared/browser/browserWorkbench'
import { visibleScreenshotRegion } from '../browser-page-screenshot'
import { createBrowserAutomation } from '../browser-control-plugin'
import { CompanionBridge, type CompanionPeer } from './companion-bridge'
import { CompanionTabTransport, webUrl, type CompanionTabPort } from './companion-tab-transport'
import { CompanionRegistry } from './companion-registry'
import { extensionId, record } from './companion-protocol'
import { identity, readProfile } from './companion-profile'
import { secureDirectory, localPath } from './companion-paths'

type Target = Tab['target']
type Control = 'pause' | 'takeover' | 'resume' | 'finish' | 'close'
type Event = Parameters<CompanionTabPort['subscribe']>[0]
interface Operation {
  controller: AbortController
  authority?: () => void
  retain?: boolean
  owner?: BrowserControllerIdentity
  revision: number
  url: string
  port?: CompanionTabPort
  attachedPort?: CompanionTabPort
  event?: Event
  detached?: (reason: string) => void
  automation?: BrowserAutomation
}
interface Connection {
  profile: Profile
  peer: CompanionPeer
  operations: Map<string, Operation>
  releasing: Map<string, Promise<void>>
}

function sameTurn(a: BrowserControllerIdentity | undefined, b: BrowserControllerIdentity | undefined) {
  return a && b && a.sessionId === b.sessionId && a.turnId === b.turnId && a.turnId.length > 0
    && a.taskId === b.taskId && a.executionId === b.executionId && a.rootSessionId === b.rootSessionId
}
export class CompanionService {
  private connections = new Map<string, Connection>()
  private bridge: CompanionBridge
  private detected = { chrome: false, edge: false }
  private registrations: HbsBrowserCompanionState['registrations'] = { chrome: 'missing', edge: 'missing' }
  private management = Promise.resolve()
  private stopped = false
  constructor(private registry: CompanionRegistry, private changed: () => void, private reveal: (dir: string) => Promise<void>, private automation = createBrowserAutomation, private enabled = () => true) {
    this.bridge = new CompanionBridge(registry, (peer, msg) => this.receive(peer, msg), peer => this.disconnect(peer))
  }
  async start() {
    await this.refreshAsync()
    if (fs.existsSync(localPath(path.join(this.registry.root, 'trusted.json')))) {
      try {
        ;(this.registry.env.secure ?? secureDirectory)(this.registry.root)
        await this.refreshAsync()
        const browsers = (['chrome','edge'] as const).filter(browser => this.registrations[browser] !== 'missing')
        if (browsers.length) { this.registry.install(browsers); await this.refreshAsync(); await this.bridge.start() }
        if (this.stopped) this.bridge.stop()
      } catch (error) {
        console.error('[BrowserCompanion] Startup bridge restore failed:', error)
      }
    }
  }
  private async refreshAsync() {
    this.detected = { chrome: this.registry.detected('chrome'), edge: this.registry.detected('edge') }
    const [chrome, edge] = await Promise.all([this.registry.statusAsync('chrome'), this.registry.statusAsync('edge')])
    this.registrations = { chrome, edge }
  }
  state(): HbsBrowserCompanionState {
    return { extensionId, browserDetected: { ...this.detected }, extensionDir: this.registry.extensionDir, registrations: { ...this.registrations },
      profiles: [...this.connections.values()].map(({profile}) => ({ ...profile, tabs: profile.tabs.map(tab => ({ ...tab })) })) }
  }
  private abort(conn: Connection, id: string, reason: string) {
    const op = conn.operations.get(id)
    if (!op) return
    op.controller.abort(new Error(reason))
    if (op.authority) op.detached?.(reason)
    else void this.release(conn, id, op)
  }
  private release(conn: Connection, id: string, op: Operation) {
    if (conn.operations.get(id) !== op) return conn.releasing.get(id)
    conn.operations.delete(id)
    const closing = (op.automation?.close() ?? Promise.resolve()).catch(() => {}).finally(() => {
      if (conn.releasing.get(id) === closing) conn.releasing.delete(id)
    })
    conn.releasing.set(id, closing)
    return closing
  }
  private disconnect(peer: CompanionPeer) {
    for (const [id, conn] of this.connections) if (conn.peer === peer) {
      // Detaching can synchronously deliver final CDP events. Retire the
      // operation before removing its profile so these have no recipient.
      for (const tabId of conn.operations.keys()) this.abort(conn, tabId, 'companion_disconnected')
      this.connections.delete(id)
      this.changed()
    }
  }
  receive(peer: CompanionPeer, msg: Record<string, unknown>) {
    if (!this.enabled()) throw new Error('browser_module_disabled')
    const current = [...this.connections.values()].find(conn => conn.peer === peer)
    if (msg.kind === 'profile') {
      const profile = readProfile(msg)
      if (this.registrations[profile.browser] !== 'registered' || current && (current.profile.profileId !== profile.profileId || current.profile.browser !== profile.browser)) throw new Error('companion_profile_denied')
      const previous = this.connections.get(profile.profileId)
      if (previous && previous.peer !== peer) throw new Error('companion_profile_in_use')
      const conn: Connection = previous ?? { profile, peer, operations: new Map(), releasing: new Map() }
      for (const old of conn.profile.tabs) {
        const tab = profile.tabs.find(t => t.target.tabId === old.target.tabId)
        if (tab && old.control) {
          tab.control = old.control
          if (tab.phase === 'waiting' && old.phase === 'running') tab.phase = 'running'
          if (tab.phase === 'paused' || tab.phase === 'human' || tab.phase === 'ended') tab.control = { ...old.control, phase: tab.phase }
        }
        if (!tab || tab.phase === 'human' || tab.phase === 'paused' || tab.phase === 'ended') this.abort(conn, old.target.tabId, 'browser_user_takeover')
        else if (tab.documentRevision !== old.documentRevision || tab.url !== old.url) {
          const op = conn.operations.get(old.target.tabId)
          if (op?.authority) op.automation?.documentChanged()
          else if (op) void this.release(conn, old.target.tabId, op)
        }
      }
      conn.profile = profile; this.connections.set(profile.profileId, conn); this.changed(); return
    }
    if (!current || typeof msg.tabId !== 'string') throw new Error('companion_profile_required')
    const tab = current.profile.tabs.find(t => t.target.tabId === msg.tabId)
    if (!tab) return
    if (msg.kind === 'tab_detached') {
      tab.phase = msg.phase === 'paused' ? 'paused' : msg.phase === 'ended' ? 'ended' : 'human'
      if (tab.control) tab.control = { ...tab.control, phase: tab.phase, revision: tab.control.revision + 1 }
      this.abort(current, msg.tabId, 'browser_user_takeover'); this.changed()
    } else if (msg.kind === 'cdp_event' && typeof msg.method === 'string' && (msg.sessionId === undefined || typeof msg.sessionId === 'string')) {
      current.operations.get(msg.tabId)?.event?.(msg.method, record(msg.params), msg.sessionId)
    } else throw new Error('companion_event_invalid')
  }
  private connection(id: string) {
    const conn = this.connections.get(id)
    if (!conn) throw new Error('companion_profile_offline')
    return conn
  }
  tab(target: Target) { return this.connections.get(target.profileId)?.profile.tabs.find(tab => tab.target.tabId === target.tabId) }
  watchTarget(sessionId: string, tabId: string) {
    const tabs = [...this.connections.values()].flatMap(conn => conn.profile.tabs.filter(tab =>
      tab.target.tabId === tabId && tab.control?.owner.sessionId === sessionId && !['human','paused','ended'].includes(tab.phase)))
    return tabs.length === 1 ? tabs[0]?.target : undefined
  }
  async create(profileId: string, url: string) {
    const conn = this.connection(profileId)
    if (!conn.profile.allowNewTabs) throw new Error('companion_new_tab_denied')
    const result = await conn.peer.request('create', { url: webUrl(url) })
    const target: Target = { engine: 'companion', profileId, tabId: identity(result.tabId) }
    return { target }
  }
  async navigate(target: Target, action: string, url: unknown, assertCurrent: () => void) {
    const conn = this.connection(target.profileId)
    const initial = this.tab(target)
    const prior = conn.operations.get(target.tabId)
    if (prior?.authority) throw new Error('browser_tab_busy')
    if (prior) await this.release(conn, target.tabId, prior)
    else if (conn.releasing.has(target.tabId)) await conn.releasing.get(target.tabId)
    assertCurrent()
    if (!this.enabled()) throw new Error('browser_module_disabled')
    if (conn.operations.has(target.tabId)) throw new Error('browser_tab_busy')
    const tab = this.tab(target)
    if (!tab || conn !== this.connections.get(target.profileId)) throw new Error('companion_tab_not_authorized')
    if (tab.phase === 'human' || tab.phase === 'paused') throw new Error('browser_user_takeover')
    if (tab !== initial) throw new Error('browser_action_target_changed')
    if (tab.control?.observationRequired) throw new Error('browser_observation_required')
    await conn.peer.request('navigate', { tabId: target.tabId, navigation: action, ...(action === 'open' ? {url: webUrl(url)} : {}) })
  }
  finishTurn(sessionId: string, turnId?: string) {
    for (const conn of this.connections.values()) for (const tab of conn.profile.tabs) {
      const control = tab.control
      if (control?.owner.sessionId !== sessionId || turnId && control.owner.turnId !== turnId || !['running','waiting'].includes(control.phase)) continue
      tab.phase = 'ended'
      tab.control = { ...control, phase: 'ended', revision: control.revision + 1 }
      this.abort(conn, tab.target.tabId, 'browser_control_ended')
      this.changed()
    }
  }
  async control(target: Target, action: Control) {
    const conn = this.connection(target.profileId)
    if (!this.tab(target)) throw new Error('companion_tab_not_authorized')
    if (action !== 'resume') this.abort(conn, target.tabId, 'browser_user_takeover')
    await conn.peer.request(action, { tabId: target.tabId })
    const tab = this.tab(target)
    if (action === 'resume' && tab?.control) {
      tab.phase = 'waiting'
      tab.control = { ...tab.control, phase: tab.phase, revision: tab.control.revision + 1, observationRequired: true }
      this.changed()
    }
  }
  private async operate<T>(target: Target, assertCurrent: () => void, signal: AbortSignal | undefined, fn: (op: Operation, port: CompanionTabPort, check: () => void, tab: () => Tab) => Promise<T>, owner?: BrowserControllerIdentity) {
    const conn = this.connection(target.profileId), id = target.tabId
    const tab = () => {
      const current = this.tab(target)
      if (conn !== this.connections.get(target.profileId) || !current) throw new Error('companion_tab_not_authorized')
      if (current.phase === 'human' || current.phase === 'paused') throw new Error('browser_user_takeover')
      return current
    }
    if (conn.releasing.has(id)) await conn.releasing.get(id)
    let previous = conn.operations.get(id)
    if (previous?.authority) throw new Error('browser_tab_busy')
    signal?.throwIfAborted()
    assertCurrent()
    const current = tab()
    if (previous && (!sameTurn(previous.owner, owner) || previous.revision !== current.documentRevision
      || previous.url !== current.url || previous.automation?.isClosed() || !previous.attachedPort)) {
      await this.release(conn, id, previous)
      if (conn.operations.has(id)) throw new Error('browser_tab_busy')
      previous = undefined
    }
    const op: Operation = previous ?? { controller: new AbortController(), owner, revision: tab().documentRevision, url: tab().url }
    if (previous) op.controller = new AbortController()
    // A retained Playwright bridge owns a connection, never the previous call's
    // grant. Every CDP dispatch resolves the live assertion for this operation.
    const check = () => {
      if (!this.enabled()) throw new Error('browser_module_disabled')
      if (conn.operations.get(id) !== op || !op.authority) throw new Error('browser_control_ended')
      tab()
      op.controller.signal.throwIfAborted()
      op.authority()
    }
    op.retain = false
    op.authority = () => { signal?.throwIfAborted(); assertCurrent() }
    conn.operations.set(id, op)
    const abort = () => op.controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const leaseId = randomUUID()
    const port: CompanionTabPort = op.port ?? {
      async request(action, fields) {
        if (action !== 'release') check()
        else op.attachedPort = undefined
        const result = await conn.peer.request(action, { ...fields, leaseId, tabId: id, ...(action === 'release' ? {} : { documentRevision: tab().documentRevision }) }, action === 'release' ? undefined : op.controller.signal)
        if (action === 'attach') op.attachedPort = port
        return result
      },
      subscribe(event, detached) { op.event = event; op.detached = detached; return () => { op.event = undefined; op.detached = undefined } },
    }
    op.port = port
    try {
      check()
      this.changed()
      return await fn(op, port, check, tab)
    }
    finally {
      signal?.removeEventListener('abort', abort)
      op.authority = undefined
      const page = this.tab(target)
      const retain = op.retain && !op.controller.signal.aborted && op.attachedPort && !op.automation?.isClosed()
        && !op.automation?.isBusy() && page?.control?.phase === 'running'
        && page.documentRevision === op.revision && page.url === op.url
      if (page?.control?.phase === 'running' && conn === this.connections.get(target.profileId)) {
        page.phase = 'waiting'
        page.control = { ...page.control, phase: page.phase }
      }
      if (!retain) await this.release(conn, id, op)
      this.changed()
    }
  }
  async perform(target: Target, input: BrowserWorkbenchActionRequest, assertCurrent: () => void, authorize: BrowserActionAuthorizer, owner: BrowserControllerIdentity, signal?: AbortSignal) {
    return this.operate(target, assertCurrent, signal, async (op, port, check, tab) => {
      const page = tab(), previous = page.control
      const observe = input.action === 'snapshot' || input.action === 'screenshot'
      if (previous?.observationRequired && !observe) throw new Error('browser_observation_required')
      page.phase = 'running'
      page.control = { phase: 'running', owner, revision: (previous?.revision ?? 0) + 1, observationRequired: previous?.observationRequired }
      this.changed()
      const revision = page.documentRevision, url = page.url
      const checkDocument = () => { check(); if (tab().documentRevision !== revision || tab().url !== url) throw new Error('browser_action_target_changed') }
      op.automation ??= this.automation({ tabId: target.tabId, assertCurrent: check,
        createTransport: (assertLease, onInput) => new CompanionTabTransport(tab, port, assertLease, onInput),
        publicUrl: () => this.tab(target)?.url ?? null, documentRevision: () => this.tab(target)?.documentRevision ?? revision, keepAwake: () => () => {},
        stopInspection: async () => {}, activity: () => this.changed(),
        capture: async (token, measureRegion) => {
          const region = await measureRegion?.()
          token.throwIfAborted()
          return (await this.capture(port, region)).dataUrl
        },
      })
      const result = await op.automation.run(input, checkDocument, op.controller.signal, check, authorize)
      if (op.controller.signal.aborted && !signal?.aborted) return { ...result, ok: false, reasonCode: op.controller.signal.reason instanceof Error ? op.controller.signal.reason.message : 'browser_user_takeover' }
      op.retain = result.ok && result.outcome === 'completed' && !signal?.aborted
      return result
    }, owner)
  }
  completeObservation(target: Target, callId: string) {
    const control = this.tab(target)?.control
    if (control?.observationRequired && control.owner.callId === callId && control.phase === 'waiting') {
      control.observationRequired = false
      this.changed()
    }
  }
  private async capture(port: CompanionTabPort, region?: BrowserWorkbenchBounds) {
    let clip
    if (region) {
      const metrics = await port.request('cdp', { method: 'Page.getLayoutMetrics', params: {} })
      const viewport = record(metrics.cssVisualViewport)
      const { clientWidth, clientHeight, pageX, pageY, zoom = 1 } = viewport
      if (typeof clientWidth !== 'number' || typeof clientHeight !== 'number' || typeof pageX !== 'number'
          || typeof pageY !== 'number' || typeof zoom !== 'number') throw new Error('browser_page_geometry_unavailable')
      const box = visibleScreenshotRegion(region, clientWidth, clientHeight)
      clip = { x: (pageX + box.x) * zoom, y: (pageY + box.y) * zoom,
        width: box.width * zoom, height: box.height * zoom, scale: 1 }
    }
    const row = await port.request('cdp', { method: 'Page.captureScreenshot', params: { format: 'png', captureBeyondViewport: false, ...(clip && { clip }) } })
    if (typeof row.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/u.test(row.data)) throw new Error('browser_page_frame_invalid')
    const header = Buffer.from(row.data.slice(0, 32), 'base64')
    if (header.length < 24 || !header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw new Error('browser_page_frame_invalid')
    return { dataUrl: 'data:image/png;base64,' + row.data, width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  }
  /** Chat borrows an already attached automation lease. It never attaches, releases or queues an operation. */
  async activityFrame(target: Target): Promise<BrowserPageFrame | null> {
    const op = this.connections.get(target.profileId)?.operations.get(target.tabId)
    const tab = this.tab(target)
    const port = op?.attachedPort
    if (!op?.authority || !op.automation || !port || tab?.control?.phase !== 'running') return null
    const authority = op.authority
    const image = await this.capture(port)
    const current = this.tab(target)
    if (op.authority !== authority || op.controller.signal.aborted || op.attachedPort !== port || current?.control?.phase !== 'running'
      || current.documentRevision !== tab.documentRevision || current.url !== tab.url) return null
    return { target, ...image, capturedAt: Date.now(), documentRevision: tab.documentRevision }
  }
  async frame(target: Target, assertCurrent: () => void, signal?: AbortSignal): Promise<BrowserPageFrame> {
    return this.operate(target, assertCurrent, signal, async (_op, port, check, tab) => {
      const revision = tab().documentRevision
      try {
        await port.request('attach')
        const image = await this.capture(port)
        check()
        if (revision !== tab().documentRevision) throw new Error('browser_document_changed')
        return { target, ...image, capturedAt: Date.now(), documentRevision: revision }
      } finally { await port.request('release').catch(() => {}) }
    })
  }
  request(raw: unknown, assertCurrent = () => {}) {
    const next = this.management.then(async () => {
      assertCurrent()
      if (this.stopped) throw new Error('companion_disconnected')
      const input = record(raw)
      if (!this.enabled() && input.action !== 'uninstall_host' && input.action !== 'status') throw new Error('browser_module_disabled')
      const browsers: BrowserKind[] = ['chrome','edge']
      const allowed = input.action === 'install_host' ? ['browsers','extraExtensionIds'] : input.action === 'uninstall_host' ? ['browsers'] : input.action === 'disconnect_profile' ? ['profileId'] : []
      if (Object.keys(input).some(key => key !== 'action' && !allowed.includes(key))) throw new Error('companion_request_invalid')
      if (input.browsers !== undefined) {
        if (!Array.isArray(input.browsers) || !input.browsers.length || !input.browsers.every((b): b is BrowserKind => b === 'chrome' || b === 'edge')) throw new Error('companion_browser_invalid')
        browsers.splice(0, browsers.length, ...new Set(input.browsers as BrowserKind[]))
      }
      switch (input.action) {
        case 'status': await this.refreshAsync(); break
        case 'install_host': {
          const ids = input.extraExtensionIds
          if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[a-p]{32}$/u.test(id)))) throw new Error('companion_origin_denied')
          this.registry.install(browsers, ids as string[] | undefined)
          await this.refreshAsync()
          if (ids !== undefined) for (const conn of this.connections.values()) conn.peer.close()
          await this.bridge.start(); break
        }
        case 'uninstall_host':
          this.registry.uninstall(browsers)
          for (const conn of [...this.connections.values()]) if (browsers.includes(conn.profile.browser)) { this.disconnect(conn.peer); conn.peer.close() }
          await this.refreshAsync()
          if (Object.values(this.registrations).every(status => status === 'missing')) { this.bridge.stop(); this.registry.cleanRuntime() }
          break
        case 'disconnect_profile': { const conn = this.connection(identity(input.profileId)); this.disconnect(conn.peer); conn.peer.close(true); break }
        case 'export_extension': this.registry.exportExtension(); break
        case 'reveal_extension_dir': this.registry.exportExtension(); await this.reveal(this.registry.extensionDir); break
        default: throw new Error('companion_request_invalid')
      }
      if (this.stopped) this.bridge.stop()
      if (input.action !== 'status') this.changed()
      return this.state()
    })
    this.management = next.then(() => {}, () => {})
    return next
  }
  close() { this.stopped = true; this.bridge.stop(); for (const conn of [...this.connections.values()]) this.disconnect(conn.peer) }
}
let installed: CompanionService | undefined
export function bindBrowserCompanion(value?: CompanionService) { installed?.close(); installed = value }
export function currentBrowserCompanion() { return installed }
export function browserCompanion() {
  if (!installed) throw new Error('companion_service_unavailable')
  return installed
}

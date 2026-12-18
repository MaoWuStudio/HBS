// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'

type Parameters = Record<string, unknown>
type MessageListener = (method: string, params: Parameters, sessionId?: string) => void
const record = (value: unknown): Parameters => value && typeof value === 'object' && !Array.isArray(value) ? value as Parameters : {}

/** One native attachment per WebContents. Each consumer has its own CDP session and child tree. */
export class BrowserDebugger {
  private attached = false
  private disposed = false
  private readonly leases = new Set<BrowserDebuggerLease>()
  private readonly sessions = new Map<string, BrowserDebuggerLease>()
  private readonly parents = new Map<string, string>()
  private pending = 0
  private generation = 0
  private readonly nativePending = new Set<(error: Error) => void>()

  constructor(private readonly contents: WebContents) {}

  async acquire(onMessage?: MessageListener, onClosed?: (reason: string) => void): Promise<BrowserDebuggerLease> {
    if (this.disposed || this.contents.isDestroyed()) throw new Error('browser_debugger_closed')
    if (!this.attached) {
      if (this.contents.debugger.isAttached()) throw new Error('browser_debugger_in_use')
      this.contents.debugger.attach('1.3')
      this.attached = true
      this.contents.debugger.on('message', this.message)
      this.contents.debugger.on('detach', this.detached)
    }
    const generation = this.generation
    this.pending += 1
    try {
      const info = record(record(await this.nativeCommand('Target.getTargetInfo')).targetInfo)
      if (this.disposed || !this.attached || generation !== this.generation) throw new Error('browser_debugger_closed')
      if (typeof info.targetId !== 'string') throw new Error('browser_debugger_target_unavailable')
      const result = record(await this.nativeCommand('Target.attachToTarget', { targetId: info.targetId, flatten: true }))
      if (this.disposed || !this.attached || generation !== this.generation) throw new Error('browser_debugger_closed')
      if (typeof result.sessionId !== 'string') throw new Error('browser_debugger_session_unavailable')
      const lease = new BrowserDebuggerLease(this, result.sessionId, info.targetId, onMessage, onClosed)
      this.leases.add(lease)
      this.sessions.set(lease.id, lease)
      return lease
    } finally { this.pending -= 1; this.detachIfIdle() }
  }

  private readonly message = (_event: Electron.Event, method: string, raw: unknown, sessionId?: string) => {
    const params = record(raw)
    if (!sessionId && method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      const detached = this.sessions.get(params.sessionId)
      if (detached?.id === params.sessionId) void this.release(detached)
      return
    }
    const lease = sessionId ? this.sessions.get(sessionId) : undefined
    if (!lease) return
    if (method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') { this.sessions.set(params.sessionId, lease); this.parents.set(params.sessionId, sessionId!) }
    lease.message(method, params, sessionId === lease.id ? undefined : sessionId)
    if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') this.removeSessionTree(params.sessionId)
  }
  private readonly detached = (_event: Electron.Event, reason: string) => this.invalidate(`browser_debugger_detached: ${reason}`)
  private removeSessionTree(sessionId: string): void {
    for (const [child, parent] of this.parents) if (parent === sessionId) this.removeSessionTree(child)
    this.parents.delete(sessionId); this.sessions.delete(sessionId)
  }

  private invalidate(reason: string) {
    this.generation += 1
    this.attached = false
    for (const reject of this.nativePending) reject(new Error(reason))
    this.nativePending.clear()
    if (!this.contents.isDestroyed()) {
      this.contents.debugger.off('message', this.message)
      this.contents.debugger.off('detach', this.detached)
    }
    const leases = [...this.leases]
    this.leases.clear()
    this.sessions.clear()
    this.parents.clear()
    for (const lease of leases) lease.closed(reason)
  }
  private nativeCommand(method: string, params?: Parameters): Promise<unknown> {
    if (!this.attached) return Promise.reject(new Error('browser_debugger_closed'))
    return new Promise((resolve, reject) => {
      this.nativePending.add(reject)
      try { void this.contents.debugger.sendCommand(method, params).then(resolve, reject).finally(() => this.nativePending.delete(reject)) }
      catch (error) { this.nativePending.delete(reject); reject(error) }
    })
  }
  private detachIfIdle() {
    if (this.leases.size || this.pending || !this.attached) return
    this.invalidate('browser_debugger_released')
    if (!this.contents.isDestroyed() && this.contents.debugger.isAttached()) this.contents.debugger.detach()
  }

  async command(lease: BrowserDebuggerLease, method: string, params?: Parameters, sessionId = lease.id): Promise<Parameters> {
    if (!this.attached || this.sessions.get(sessionId) !== lease) throw new Error('browser_debugger_session_closed')
    const result: unknown = await this.contents.debugger.sendCommand(method, params, sessionId)
    if (!this.attached || this.sessions.get(sessionId) !== lease) throw new Error('browser_debugger_session_closed')
    return record(result)
  }

  async isCurrentLease(lease: BrowserDebuggerLease): Promise<boolean> {
    if (this.disposed || !this.attached || this.contents.isDestroyed() || !this.leases.has(lease)) return false
    const generation = this.generation
    this.pending += 1
    try {
      const info = record(record(await this.nativeCommand('Target.getTargetInfo')).targetInfo)
      return !this.disposed && this.attached && generation === this.generation && this.leases.has(lease) && info.targetId === lease.targetId
    } catch {
      return false
    } finally {
      this.pending -= 1
      this.detachIfIdle()
    }
  }

  async release(lease: BrowserDebuggerLease): Promise<void> {
    if (!this.leases.delete(lease)) return
    this.removeSessionTree(lease.id)
    lease.closed('browser_debugger_lease_released')
    try {
      if (this.attached && !this.contents.isDestroyed()) await this.nativeCommand('Target.detachFromTarget', { sessionId: lease.id })
    } catch { /* A native detach or closed page has already invalidated the lease. */ }
    finally { this.detachIfIdle() }
  }

  dispose(reason = 'browser_debugger_closed'): void {
    this.disposed = true
    const attached = this.attached
    this.invalidate(reason)
    if (attached && !this.contents.isDestroyed() && this.contents.debugger.isAttached()) this.contents.debugger.detach()
  }
}

/** A closed lease never reacquires silently: callers decide when a fresh operation can start. */
export class BrowserDebuggerLease {
  private active = true
  private readonly pending = new Set<(error: Error) => void>()
  constructor(private readonly owner: BrowserDebugger, readonly id: string, readonly targetId: string, private readonly listener?: MessageListener, private readonly onClosed?: (reason: string) => void) {}
  send(method: string, params?: Parameters, sessionId?: string): Promise<Parameters> {
    if (!this.active) return Promise.reject(new Error('browser_debugger_session_closed'))
    return new Promise((resolve, reject) => {
      this.pending.add(reject)
      void this.owner.command(this, method, params, sessionId).then(resolve, reject).finally(() => this.pending.delete(reject))
    })
  }
  message(method: string, params: Parameters, sessionId?: string): void { if (this.active) this.listener?.(method, params, sessionId) }
  closed(reason: string): void {
    if (!this.active) return
    this.active = false
    for (const reject of this.pending) reject(new Error(reason))
    this.pending.clear()
    this.onClosed?.(reason)
  }
  release(): Promise<void> { return this.owner.release(this) }
}

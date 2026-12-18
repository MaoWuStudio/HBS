// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import { BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT } from '@shared/browser/browserPageContent'
import type { BrowserPrivateFormCapture } from '@shared/browser/browserAccountWorkflow'
import type { BrowserDebugger, BrowserDebuggerLease } from './browser-debugger'

export type BrowserPrivateObservationEvent =
  | { type: 'private' }
  | { type: 'changed' }
  | { type: 'forms-updated' }
  | { type: 'draft-username'; origin: string; username: string }
  | {
      type: 'field-focus'
      origin: string
      formId: string
      kind: 'account' | 'card' | 'address'
      fieldName: string
      empty: boolean
      isNewPassword?: boolean
      explicit?: boolean
      rect: { x: number; y: number; width: number; height: number }
    }
  | { type: 'submitted'; capture: BrowserPrivateFormCapture }

/** Private DOM events stay in Main memory; the callback never publishes captured values. */
export class BrowserPrivatePageMonitor {
  private lease?: BrowserDebuggerLease
  private contextId?: number
  private closed = false
  private installing?: Promise<void>
  private revision = 0
  constructor(
    private readonly contents: WebContents,
    private readonly debuggerOwner: BrowserDebugger,
    private readonly current: () => boolean,
    private readonly receive: (event: BrowserPrivateObservationEvent, frame?: Electron.WebFrameMain) => void,
    private readonly nativePreload = false,
  ) {}
  install(): Promise<void> {
    if (this.nativePreload) return Promise.resolve()
    this.revision += 1
    return this.installing ??= (async () => { let prepared: number; do { prepared = this.revision; await this.prepare() } while (!this.closed && prepared !== this.revision) })().catch(async error => { const lease = this.lease; this.lease = undefined; this.contextId = undefined; await lease?.release(); throw error }).finally(() => { this.installing = undefined })
  }
  private async prepare() {
    if (this.closed || !this.current() || this.contents.isDestroyed()) return
    const previous = this.lease
    if (previous && !await this.debuggerOwner.isCurrentLease(previous)) {
      this.lease = undefined
      this.contextId = undefined
    }
    try {
      this.lease ??= await this.debuggerOwner.acquire((method, params) => {
        if (method !== 'Runtime.bindingCalled' || params.name !== '__hbsPrivateFormObservation' || params.executionContextId !== this.contextId || typeof params.payload !== 'string' || !this.current()) return
        this.accept(params.payload)
      }, () => { this.lease = undefined; this.contextId = undefined })
    } finally {
      if (previous && previous !== this.lease) await previous.release()
    }
    const lease = this.lease, tree = await lease.send('Page.getFrameTree')
    const frame = (tree.frameTree as { frame?: { id?: string } } | undefined)?.frame
    if (!frame?.id || this.closed || !this.current()) { this.lease = undefined; await lease.release(); return }
    await lease.send('Runtime.enable')
    const world = await lease.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'hbs-private-form-observation' })
    if (typeof world.executionContextId !== 'number') { this.lease = undefined; await lease.release(); return }
    this.contextId = world.executionContextId
    await lease.send('Runtime.addBinding', { name: '__hbsPrivateFormObservation', executionContextId: this.contextId })
    const installed = await lease.send('Runtime.evaluate', { contextId: this.contextId, expression: BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT })
    if (installed.exceptionDetails) throw new Error('browser_private_form_observer_unavailable')
  }
  accept(payload: unknown, frame?: Electron.WebFrameMain) {
    if (this.closed || !this.current() || this.contents.isDestroyed() || typeof payload !== 'string') return
    try {
      const value: unknown = JSON.parse(payload)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const input = value as Record<string, unknown>, origin = frame ? frame.origin : new URL(this.contents.getURL()).origin
      if (input.origin !== origin || !/^https?:/u.test(origin)) return
      if (input.action === 'private') { this.receive({ type: 'private' }, frame); return }
      if (input.action === 'changed') { this.receive({ type: 'changed' }, frame); return }
      if (input.action === 'forms-updated') { this.receive({ type: 'forms-updated' }, frame); return }
      if (input.action === 'draft-username' && typeof input.username === 'string' && input.username.trim()) {
        this.receive({ type: 'draft-username', origin, username: input.username.trim() }, frame)
        return
      }
      if (input.action === 'field-focus' && typeof input.formId === 'string' && ['account', 'card', 'address'].includes(String(input.kind)) && input.rect && typeof input.rect === 'object' && !Array.isArray(input.rect)) {
        const rect = input.rect as Record<string, unknown>
        if (['x', 'y', 'width', 'height'].every(k => typeof rect[k] === 'number' && Number.isFinite(rect[k]))) {
          this.receive({
            type: 'field-focus',
            origin,
            formId: input.formId,
            kind: input.kind as 'account' | 'card' | 'address',
            fieldName: typeof input.fieldName === 'string' ? input.fieldName : '',
            empty: input.empty === true,
            isNewPassword: input.isNewPassword === true,
            explicit: input.explicit === true,
            rect: { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) },
          }, frame)
        }
        return
      }
      if (input.action !== 'submitted' || !['account', 'card', 'address'].includes(String(input.kind)) || !input.values || typeof input.values !== 'object' || Array.isArray(input.values)) return
      const values = Object.fromEntries(Object.entries(input.values).filter(([key, value]) => key !== 'origin' && typeof value === 'string')) as Record<string, string>
      this.receive({ type: 'submitted', capture: { kind: input.kind as BrowserPrivateFormCapture['kind'], origin, title: typeof input.title === 'string' ? input.title : '', values } }, frame)
    } catch { /* Invalid private observations are discarded without logging their payload. */ }
  }
  async close() { this.closed = true; this.contextId = undefined; const lease = this.lease; this.lease = undefined; await lease?.release() }
}

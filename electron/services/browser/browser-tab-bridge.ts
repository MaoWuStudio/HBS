// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import type { BrowserControlTransport } from '@shared/browser/browserControlPlugin'
import type { BrowserDebuggerLease } from './browser-debugger'

type Params = Record<string, unknown>
const record = (value: unknown): Params => value && typeof value === 'object' && !Array.isArray(value) ? value as Params : {}

type PageLease = Pick<BrowserDebuggerLease, 'targetId' | 'send' | 'release'>
interface TabOwner<L extends PageLease> {
  tabId: string
  contents: Pick<WebContents, 'getTitle' | 'getURL' | 'getUserAgent'>
  debugger: {
    acquire(listener: (method: string, params: Params, sessionId?: string) => void, closed: (reason: string) => void): Promise<L>
    isCurrentLease(lease: L): Promise<boolean>
  }
  assertCurrent: () => void
  validateNavigation: (url: string) => void
  pointer?: (input: { x: number; y: number; action: 'move' | 'click' | 'double_click' }) => void | Promise<void>
  beforeAgentInput?: (kind: 'mouse' | 'key') => void | Promise<void>
  afterAgentInput?: (kind: 'mouse' | 'key') => void
  onInput?: () => void
  waitForInputSurface?: (mouseMove: boolean) => Promise<void>
}

// This is a page transport, never a browser-wide CDP proxy. Context/storage/window
// commands must acquire their authority from a separate Host owner.
const PAGE_DOMAINS = new Set(['DOM', 'CSS', 'Runtime', 'Accessibility', 'Input', 'Page', 'Log', 'Performance'])
const NETWORK_COMMANDS = new Set(['Network.enable', 'Network.disable', 'Network.getResponseBody', 'Network.getRequestPostData', 'Network.setCacheDisabled', 'Network.setBypassServiceWorker'])
const EMULATION_COMMANDS = new Set(['Emulation.setFocusEmulationEnabled', 'Emulation.setEmulatedMedia', 'Emulation.setEmulatedVisionDeficiency'])

/** Private in-process transport. Neither a listening port nor a raw protocol IPC is exposed. */
export class TabTransport<L extends PageLease = BrowserDebuggerLease> implements BrowserControlTransport {
  onmessage?: (message: object) => void
  onclose?: (reason?: string) => void
  onFileChooserOpened?: () => void
  private lease: L | null = null
  private closed = false
  private attached = false
  private inputTail: Promise<unknown> = Promise.resolve()
  private readonly children = new Set<string>()

  constructor(private readonly owner: TabOwner<L>) {}

  async start(): Promise<void> {
    if (this.closed) throw new Error('browser_tab_bridge_closed')
    this.owner.assertCurrent()
    const lease = await this.owner.debugger.acquire((method, params, sessionId) => {
      if (method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') this.children.add(params.sessionId)
      if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') this.children.delete(params.sessionId)
      if (this.attached && !this.closed) {
        if (method === 'Page.fileChooserOpened' && params.backendNodeId) this.onFileChooserOpened?.()
        if (!this.closed) this.onmessage?.({ method, params, sessionId: sessionId ?? this.owner.tabId })
      }
    }, (reason) => this.close(reason))
    if (this.closed) { await lease.release(); throw new Error('browser_tab_bridge_closed') }
    this.lease = lease
  }

  private targetInfo() {
    return { targetId: this.lease!.targetId, browserContextId: `hbs-${this.owner.tabId}`, type: 'page', title: this.owner.contents.getTitle(), url: this.owner.contents.getURL(), attached: this.attached, canAccessOpener: false }
  }

  send(raw: object): void {
    const message = record(raw)
    if (typeof message.id !== 'number' || typeof message.method !== 'string') { this.close('browser_cdp_message_invalid'); return }
    const { id, method, sessionId } = message
    const dispatch = () => this.dispatch(method, record(message.params), typeof sessionId === 'string' ? sessionId : undefined)
    // Playwright may enqueue press/release together. Presentation preparation
    // must preserve their wire order, while unrelated CDP requests stay concurrent.
    const operation = method.startsWith('Input.') ? this.inputTail.then(dispatch) : dispatch()
    if (method.startsWith('Input.')) this.inputTail = operation.catch(() => {})
    void operation.then(
      (result) => { if (!this.closed) this.onmessage?.({ id, sessionId, result }) },
      (error: unknown) => { if (!this.closed) this.onmessage?.({ id, sessionId, error: { code: -32000, message: String(error) } }) },
    )
  }

  private async dispatch(method: string, params: Params, sessionId?: string): Promise<Params> {
    this.owner.assertCurrent()
    if (this.closed || !this.lease) throw new Error('browser_tab_bridge_closed')
    if (!sessionId) {
      switch (method) {
        case 'Browser.getVersion': return { protocolVersion: '1.3', product: `Chrome/${process.versions.chrome}`, revision: '', userAgent: this.owner.contents.getUserAgent(), jsVersion: process.versions.v8 }
        case 'Target.getBrowserContexts': return { browserContextIds: [] }
        case 'Target.getTargets': return { targetInfos: [this.targetInfo()] }
        case 'Target.getTargetInfo':
          if (params.targetId !== undefined && params.targetId !== this.lease.targetId) throw new Error('browser_cdp_target_out_of_scope')
          return { targetInfo: this.targetInfo() }
        case 'Target.setDiscoverTargets':
          if (params.discover) this.onmessage?.({ method: 'Target.targetCreated', params: { targetInfo: this.targetInfo() } })
          return {}
        case 'Target.setAutoAttach':
          if (params.flatten !== true || params.autoAttach !== true) throw new Error('browser_cdp_use_tab_owner')
          if (params.autoAttach === true && !this.attached) {
            this.attached = true
            this.onmessage?.({ method: 'Target.attachedToTarget', params: { sessionId: this.owner.tabId, targetInfo: this.targetInfo(), waitingForDebugger: false } })
          }
          return {}
        default: throw new Error(`browser_cdp_browser_command_unavailable: ${method}`)
      }
    }
    if (sessionId !== this.owner.tabId && !this.children.has(sessionId)) throw new Error('browser_cdp_session_out_of_scope')
    if (method === 'Target.getTargetInfo') {
      if (params.targetId !== undefined) throw new Error('browser_cdp_target_out_of_scope')
      if (sessionId === this.owner.tabId) return { targetInfo: this.targetInfo() }
    } else if (method === 'Target.detachFromTarget') {
      if (typeof params.sessionId !== 'string' || !this.children.has(params.sessionId)) throw new Error('browser_cdp_session_out_of_scope')
    } else if (method !== 'Target.setAutoAttach' && !PAGE_DOMAINS.has(method.split('.')[0]) && !NETWORK_COMMANDS.has(method) && !EMULATION_COMMANDS.has(method)) {
      throw new Error(`browser_cdp_page_command_unavailable: ${method}`)
    }
    // CDP navigation bypasses Electron's will-navigate for programmatic loads.
    if (method === 'Page.navigate') {
      if (typeof params.url !== 'string') throw new Error('browser_navigation_url_required')
      this.owner.validateNavigation(params.url)
    }
    if (method === 'Page.close' || method === 'Page.crash' || method === 'Page.setDownloadBehavior') throw new Error('browser_cdp_use_tab_owner')
    const scopedParams = method === 'Target.setAutoAttach'
      // Electron queues commands for a new target until its first document exists.
      // Pausing that document's startup can deadlock nested OOPIF initialization.
      ? { ...params, waitForDebuggerOnStart: false, filter: [{ type: 'iframe', exclude: false }, { type: 'worker', exclude: false }, { exclude: true }] }
      : params
    // Bind feedback to the document receiving the input, before a click can
    // navigate it. A late CDP reply must not paint that old point in a new page.
    if (method === 'Input.dispatchMouseEvent' && sessionId === this.owner.tabId && typeof params.x === 'number' && Number.isFinite(params.x) && typeof params.y === 'number' && Number.isFinite(params.y)
      && (params.type === 'mouseMoved' || params.type === 'mousePressed')) await this.owner.pointer?.({ x: params.x, y: params.y, action: params.type === 'mouseMoved' ? 'move' : params.clickCount === 2 ? 'double_click' : 'click' })
    const inputKind: 'mouse' | 'key' | undefined = (
      method === 'Input.dispatchKeyEvent' || method === 'Input.insertText'
    )
      ? 'key'
      : method.startsWith('Input.')
        ? 'mouse'
        : undefined
    if (inputKind) await this.owner.beforeAgentInput?.(inputKind)
    try {
      if (method.startsWith('Input.')) await this.owner.waitForInputSurface?.(params.type === 'mouseMoved')
      this.owner.assertCurrent()
      if (this.closed || !this.lease) throw new Error('browser_tab_bridge_closed')
      // Recheck document authority after presentation, immediately before input.
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent'
        || method === 'Input.dispatchMouseEvent' && (params.type === 'mousePressed' || params.type === 'mouseReleased')) this.owner.onInput?.()
      return await this.lease.send(method, scopedParams, sessionId === this.owner.tabId ? undefined : sessionId)
    } finally {
      if (inputKind) this.owner.afterAgentInput?.(inputKind)
    }
  }

  async hasCurrentTarget(): Promise<boolean> {
    this.owner.assertCurrent()
    if (this.closed || !this.lease) return false
    return await this.owner.debugger.isCurrentLease(this.lease)
  }
  async focus(enabled: boolean): Promise<void> {
    this.owner.assertCurrent()
    if (!this.lease) throw new Error('browser_tab_bridge_closed')
    await this.lease.send('Emulation.setFocusEmulationEnabled', { enabled })
  }
  async dismissDialog(): Promise<void> { await this.lease?.send('Page.handleJavaScriptDialog', { accept: false }) }
  async close(reason = 'browser_tab_bridge_closed'): Promise<void> {
    if (this.closed) return
    this.closed = true
    const lease = this.lease
    this.lease = null
    this.children.clear()
    this.onclose?.(reason)
    await lease?.release()
  }
  isClosed(): boolean { return this.closed }
}

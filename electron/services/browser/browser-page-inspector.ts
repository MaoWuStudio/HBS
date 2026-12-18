// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import type { BrowserReviewElement, BrowserReviewMode } from '@shared/browser/browserReview'
import type { BrowserWorkbenchBounds } from '@shared/browser/browserWorkbench'
import type { BrowserDebugger, BrowserDebuggerLease } from './browser-debugger'

interface PickedElement { text: string; selector: string; rect: BrowserWorkbenchBounds; element: BrowserReviewElement }
interface InspectorOwner {
  assertCurrent: () => void
  viewportScale?: () => number
  picked: (result: PickedElement) => Promise<void>
  region: (rect: BrowserWorkbenchBounds) => Promise<void>
  cancelled: () => void
  failed: (error: unknown) => void
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function string(value: unknown): string { return typeof value === 'string' ? value : '' }
function rect(value: unknown): BrowserWorkbenchBounds {
  const item = record(value)
  if (!['x', 'y', 'width', 'height'].every((key) => typeof item[key] === 'number' && Number.isFinite(item[key])) || Number(item.width) <= 0 || Number(item.height) <= 0) throw new Error('browser_selection_empty')
  return { x: Number(item.x), y: Number(item.y), width: Number(item.width), height: Number(item.height) }
}

// Fixed read-only extraction in an isolated world; no page-supplied program reaches CDP.
const DESCRIBE_ELEMENT = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element) return null;
  const segments = []; let current = element;
  while (current && current.nodeType === 1) {
    let part = current.tagName.toLowerCase();
    if (current.id) { segments.unshift(part + '#' + CSS.escape(current.id)); break; }
    if (current.parentElement) { const same = Array.from(current.parentElement.children).filter(item => item.tagName === current.tagName); if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(current) + 1) + ')'; }
    segments.unshift(part); current = current.parentElement;
  }
  const box = element.getBoundingClientRect();
  const tag = element.tagName.toLowerCase();
  return {text: ['input','textarea','select'].includes(tag) ? '' : (element.innerText || element.textContent || ''), selector: segments.join(' > '), tagName: tag,
    rect: {x: box.x, y: box.y, width: box.width, height: box.height}};
}`

/** Native DevTools overlay consumes the user's pointer without running page click handlers. */
export class BrowserPageInspector {
  private lease: BrowserDebuggerLease | null = null
  private attaching: Promise<void> | null = null
  private disposed = false
  private mode: BrowserReviewMode = 'browse'
  private generation = 0
  private swallowMouseUp = false
  private regionStart: { x: number; y: number } | null = null
  private readonly sessions = new Map<string, { frameId: string; parentSessionId?: string; ready: Promise<void> }>()
  constructor(private readonly contents: WebContents, private readonly debuggerOwner: BrowserDebugger, private readonly owner: InspectorOwner) {}

  private async command(method: string, parameters?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> {
    this.owner.assertCurrent()
    if (!this.lease) throw new Error('browser_inspector_closed')
    const result = await this.lease.send(method, parameters, sessionId)
    this.owner.assertCurrent()
    return record(result)
  }

  private readonly message = (method: string, raw: unknown, sessionId?: string) => {
    sessionId ||= undefined
    const value = record(raw)
    if (method === 'Target.attachedToTarget') {
      const info = record(value.targetInfo)
      if (info.type !== 'iframe' || typeof value.sessionId !== 'string' || typeof info.targetId !== 'string') return
      const childId = value.sessionId
      const ready = this.prepareSession(childId).then(async () => {
        if (this.mode !== 'browse') await this.command('Overlay.setInspectMode', this.modeParameters(this.mode), childId)
      })
      this.sessions.set(childId, { frameId: info.targetId, parentSessionId: sessionId, ready })
      void ready.catch((error: unknown) => { if (this.sessions.has(childId)) this.owner.failed(error) })
      return
    }
    if (method === 'Target.detachedFromTarget') { this.sessions.delete(string(value.sessionId)); return }
    if (this.mode === 'browse') return
    const generation = this.generation
    const operation = method === 'Overlay.inspectNodeRequested' && Number.isInteger(value.backendNodeId)
      ? () => this.describe(Number(value.backendNodeId), sessionId).then(async (element) => { if (generation === this.generation) await this.owner.picked(element) })
      : method === 'Overlay.screenshotRequested'
        ? () => { const viewport = rect(value.viewport); return this.owner.region(viewport) }
        : null
    if (method === 'Overlay.inspectModeCanceled') { void this.stop(); this.owner.cancelled(); return }
    if (!operation) return
    // Stop the native picker, but keep this generation until extraction finishes.
    this.mode = 'browse'
    void this.disableOverlays().then(operation).catch((error: unknown) => {
      if (generation === this.generation) this.owner.failed(error)
    })
  }
  private readonly detached = () => {
    this.lease = null
    this.sessions.clear()
    this.mode = 'browse'
    this.generation += 1
    this.contents.off('before-mouse-event', this.mouse)
    if (!this.disposed) this.owner.cancelled()
  }
  private readonly mouse = (event: Electron.Event, input: Electron.MouseInputEvent) => {
    if (input.type === 'mouseUp' && this.swallowMouseUp) { event.preventDefault(); this.swallowMouseUp = false; return }
    if (this.mode === 'browse') return
    if (input.type !== 'mouseDown' && input.type !== 'mouseMove' && input.type !== 'mouseUp') return
    const factor = this.contents.getZoomFactor() * (this.owner.viewportScale?.() ?? 1)
    const point = { x: input.x / factor, y: input.y / factor }
    const generation = this.generation
    if (this.mode === 'region') {
      if (input.type === 'mouseDown' && input.button === 'left') { event.preventDefault(); this.regionStart = point; return }
      const start = this.regionStart
      if (!start) return
      event.preventDefault()
      const rectangle = { x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), width: Math.abs(point.x - start.x), height: Math.abs(point.y - start.y) }
      if (input.type === 'mouseMove') {
        void this.command('Overlay.highlightRect', { x: Math.round(rectangle.x), y: Math.round(rectangle.y), width: Math.round(rectangle.width), height: Math.round(rectangle.height), color: { r: 130, g: 103, b: 207, a: 0.15 }, outlineColor: { r: 130, g: 103, b: 207, a: 1 } }).catch(() => {})
      } else if (input.type === 'mouseUp') {
        this.regionStart = null
        this.mode = 'browse'
        void this.disableOverlays().then(() => this.command('Overlay.hideHighlight')).then(async () => { if (generation === this.generation) await this.owner.region(rect(rectangle)) }).catch((error: unknown) => { if (generation === this.generation) this.owner.failed(error) })
      }
      return
    }
    if (input.type !== 'mouseDown' || input.button !== 'left') return
    // Main receives the native user gesture before Blink's overlay. Consume both halves
    // so selecting a link/button cannot also activate the untrusted page's handler.
    event.preventDefault()
    this.swallowMouseUp = true
    this.mode = 'browse'
    void this.elementAt(point).then(async (target) => {
      await this.disableOverlays()
      const element = await this.describe(target.backendNodeId, target.sessionId)
      if (generation === this.generation) await this.owner.picked(element)
    }).catch((error: unknown) => { if (generation === this.generation) this.owner.failed(error) })
  }

  private modeParameters(mode: BrowserReviewMode) {
    return { mode: mode === 'browse' ? 'none' : mode === 'region' ? 'captureAreaScreenshot' : 'searchForNode', highlightConfig: { showInfo: true, contentColor: { r: 130, g: 103, b: 207, a: 0.2 }, borderColor: { r: 130, g: 103, b: 207, a: 0.8 } } }
  }
  private async prepareSession(sessionId?: string) {
    await this.command('DOM.enable', undefined, sessionId)
    await this.command('DOM.getDocument', { depth: 0 }, sessionId)
    await this.command('Overlay.enable', undefined, sessionId)
    await this.command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, sessionId)
  }
  private async disableOverlays() {
    await this.command('Overlay.setInspectMode', this.modeParameters('browse'))
    for (const sessionId of this.sessions.keys()) await this.command('Overlay.setInspectMode', this.modeParameters('browse'), sessionId)
  }
  private async elementAt(point: { x: number; y: number }, sessionId?: string): Promise<{ backendNodeId: number; sessionId?: string }> {
    const located = await this.command('DOM.getNodeForLocation', { x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: false }, sessionId)
    const backendNodeId = Number(located.backendNodeId)
    const described = await this.command('DOM.describeNode', { backendNodeId, depth: 0 }, sessionId)
    const frameId = string(record(described.node).frameId)
    const child = [...this.sessions.entries()].find(([, value]) => value.frameId === frameId && value.parentSessionId === sessionId)
    if (!child) return { backendNodeId, sessionId }
    await child[1].ready
    const model = await this.command('DOM.getBoxModel', { backendNodeId }, sessionId)
    const content = record(model.model).content
    if (!Array.isArray(content) || typeof content[0] !== 'number' || typeof content[1] !== 'number') throw new Error('browser_frame_geometry_unavailable')
    return this.elementAt({ x: point.x - content[0], y: point.y - content[1] }, child[0])
  }
  private async frameOffset(sessionId?: string): Promise<{ x: number; y: number }> {
    if (!sessionId) return { x: 0, y: 0 }
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('browser_frame_changed')
    const owner = await this.command('DOM.getFrameOwner', { frameId: session.frameId }, session.parentSessionId)
    const model = await this.command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, session.parentSessionId)
    const content = record(model.model).content
    if (!Array.isArray(content) || typeof content[0] !== 'number' || typeof content[1] !== 'number') throw new Error('browser_frame_geometry_unavailable')
    const parent = await this.frameOffset(session.parentSessionId)
    return { x: parent.x + content[0], y: parent.y + content[1] }
  }

  private async ensureAttached(): Promise<void> {
    this.owner.assertCurrent()
    if (this.disposed) throw new Error('browser_inspector_closed')
    if (!this.attaching && !this.lease) {
      this.attaching = (async () => {
        const lease = await this.debuggerOwner.acquire(this.message, this.detached)
        if (this.disposed) { await lease.release(); throw new Error('browser_inspector_closed') }
        this.lease = lease
        this.contents.on('before-mouse-event', this.mouse)
        await this.prepareSession()
        await Promise.all([...this.sessions.values()].map((value) => value.ready))
      })().catch(async (error: unknown) => { await this.dispose(); throw error }).finally(() => { this.attaching = null })
    }
    await this.attaching
  }
  async setMode(mode: BrowserReviewMode): Promise<void> {
    if (mode === 'browse') { await this.stop(); return }
    await this.ensureAttached()
    this.generation += 1
    this.mode = mode
    await this.command('Overlay.setInspectMode', this.modeParameters(mode))
    for (const sessionId of this.sessions.keys()) await this.command('Overlay.setInspectMode', this.modeParameters(mode), sessionId)
  }

  async selection(): Promise<Pick<PickedElement, 'text' | 'selector' | 'rect'>> {
    await this.ensureAttached()
    let sessionId: string | undefined
    let frameId = string(record(record((await this.command('Page.getFrameTree')).frameTree).frame).id)
    const seen = new Set<string>()
    while (frameId && !seen.has(frameId)) {
      seen.add(frameId)
      const world = await this.command('Page.createIsolatedWorld', { frameId, worldName: 'hbs-read-only-inspector' }, sessionId)
      const active = await this.command('Runtime.evaluate', { expression: 'document.activeElement', contextId: world.executionContextId, objectGroup: 'hbs-page-selection', silent: true }, sessionId)
      const objectId = string(record(active.result).objectId)
      const described = objectId ? await this.command('DOM.describeNode', { objectId, depth: 0 }, sessionId) : {}
      const nextFrameId = string(record(described.node).frameId)
      if (objectId) await this.command('Runtime.releaseObject', { objectId }, sessionId)
      if (nextFrameId && !seen.has(nextFrameId)) {
        const child = [...this.sessions.entries()].find(([, value]) => value.frameId === nextFrameId)
        if (child) { await child[1].ready; sessionId = child[0] }
        frameId = nextFrameId
        continue
      }
      const result = await this.command('Runtime.evaluate', { expression: BROWSER_SELECTION_SCRIPT, contextId: world.executionContextId, returnByValue: true, silent: true }, sessionId)
      if (result.exceptionDetails) throw new Error('browser_text_selection_unavailable')
      const selected = readBrowserSelection(record(result.result).value)
      const tree = await this.command('Page.getFrameTree', undefined, sessionId)
      const rootId = string(record(record(tree.frameTree).frame).id)
      const offset = await this.frameOffset(sessionId)
      if (frameId !== rootId) {
        const owner = await this.command('DOM.getFrameOwner', { frameId }, sessionId)
        const model = await this.command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId)
        const content = record(model.model).content
        if (!Array.isArray(content) || typeof content[0] !== 'number' || typeof content[1] !== 'number') throw new Error('browser_frame_geometry_unavailable')
        offset.x += content[0]; offset.y += content[1]
      }
      return { ...selected, rect: { ...selected.rect, x: selected.rect.x + offset.x, y: selected.rect.y + offset.y } }
    }
    throw new Error('browser_text_selection_empty')
  }
  async capturePoint(point: { x: number; y: number }): Promise<PickedElement> {
    await this.ensureAttached()
    const factor = this.contents.getZoomFactor() * (this.owner.viewportScale?.() ?? 1)
    const node = await this.elementAt({ x: point.x / factor, y: point.y / factor })
    return this.describe(node.backendNodeId, node.sessionId)
  }

  async stop(): Promise<void> {
    this.generation += 1
    this.mode = 'browse'
    if (this.lease) await this.disableOverlays().catch(() => {})
  }
  async dispose(): Promise<void> {
    this.disposed = true
    this.generation += 1
    this.contents.off('before-mouse-event', this.mouse)
    const lease = this.lease
    this.lease = null
    this.sessions.clear()
    await lease?.release()
  }

  private async describe(backendNodeId: number, sessionId?: string): Promise<PickedElement> {
    const tree = await this.command('Page.getFrameTree', undefined, sessionId)
    const frames: string[] = []
    const visit = (value: unknown) => { const node = record(value); const frame = record(node.frame); if (typeof frame.id === 'string') frames.push(frame.id); if (Array.isArray(node.childFrames)) node.childFrames.forEach(visit) }
    visit(tree.frameTree)
    let objectId = ''
    for (const frameId of frames) {
      try {
        const world = await this.command('Page.createIsolatedWorld', { frameId, worldName: 'hbs-read-only-inspector' }, sessionId)
        const result = await this.command('DOM.resolveNode', { backendNodeId, executionContextId: world.executionContextId, objectGroup: 'hbs-page-inspection' }, sessionId)
        objectId = string(record(result.object).objectId)
        if (objectId) break
      } catch { this.owner.assertCurrent() }
    }
    if (!objectId) throw new Error('browser_element_context_unavailable')
    try {
      const result = await this.command('Runtime.callFunctionOn', { objectId, functionDeclaration: DESCRIBE_ELEMENT, returnByValue: true, silent: true }, sessionId)
      if (result.exceptionDetails) throw new Error('browser_element_read_failed')
      const data = record(record(result.result).value)
      const accessibility = await this.command('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false }, sessionId)
      const nodes = Array.isArray(accessibility.nodes) ? accessibility.nodes : []
      const ax = record(nodes.find((node) => record(node).backendDOMNodeId === backendNodeId) ?? nodes[0])
      const properties = Array.isArray(ax.properties) ? ax.properties : []
      const focusable = properties.some((property) => { const entry = record(property); return entry.name === 'focusable' && record(entry.value).value === true })
      const box = await this.command('DOM.getBoxModel', { backendNodeId }, sessionId)
      const border = record(box.model).border
      let bounds = rect(data.rect)
      if (Array.isArray(border) && border.length === 8 && border.every((value) => typeof value === 'number' && Number.isFinite(value))) {
        const xs = border.filter((_value, index) => index % 2 === 0) as number[], ys = border.filter((_value, index) => index % 2 === 1) as number[]
        bounds = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }
      }
      const offset = await this.frameOffset(sessionId)
      return { text: string(data.text), selector: string(data.selector), rect: { ...bounds, x: bounds.x + offset.x, y: bounds.y + offset.y },
        element: { tagName: string(data.tagName), role: string(record(ax.role).value), name: string(record(ax.name).value), focusable } }
    } finally {
      await this.lease?.send('Runtime.releaseObjectGroup', { objectGroup: 'hbs-page-inspection' }, sessionId).catch(() => {})
    }
  }
}

export const BROWSER_SELECTION_SCRIPT = `(() => {
  const selection = window.getSelection(); if (!selection || !selection.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0); const box = range.getBoundingClientRect();
  const element = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  return {text: selection.toString(), selector: element?.id ? '#' + CSS.escape(element.id) : element?.tagName?.toLowerCase() || '', rect: {x:box.x,y:box.y,width:box.width,height:box.height}};
})()`

export function readBrowserSelection(value: unknown): Pick<PickedElement, 'text' | 'selector' | 'rect'> {
  const data = record(value)
  if (!string(data.text).trim()) throw new Error('browser_text_selection_empty')
  return { text: string(data.text), selector: string(data.selector), rect: rect(data.rect) }
}

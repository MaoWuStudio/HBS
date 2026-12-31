// SPDX-License-Identifier: MPL-2.0
import type { ElementHandle, FrameLocator, JSHandle, Locator, Page } from 'playwright-core'
import { watchBrowserActionUpdates } from '@shared/browser/browserActionUpdates'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWorkbenchActionRequest, BrowserWorkbenchActionResult, BrowserWorkbenchBounds, BrowserWorkbenchLocator } from '@shared/browser/browserWorkbench'
import type { BrowserActionAuthorizer, BrowserAutomationHost, BrowserAutomationSignal } from '@shared/browser/browserControlPlugin'
import {
  type BrowserActionElement,
  firstVisibleBrowserLocator,
  observeBrowserActionElement,
  readBrowserActionObservation,
  readSingleLocatorCenterPoint,
} from '@shared/browser/browserActionEvidence'
import { BrowserTabBridge } from './browser-automation-bridge'
import { observeBrowserFeedbackTarget, readBrowserRenderedContent } from './browser-rendered-content'

function sameActionTarget(a: BrowserActionElement | null, b: BrowserActionElement | null) {
  if (!a || !b) return a === b
  const countdownSuffix = /\s+\(\d+ seconds?\)$/iu
  return a.text.replace(countdownSuffix, '') === b.text.replace(countdownSuffix, '')
    && (['tag', 'role', 'inputType', 'href', 'formAction', 'formMethod', 'download', 'autocomplete', 'identityField', 'sensitiveForm', 'editable'] as const)
      .every(key => a[key] === b[key])
}

interface SameCardPointerResolution {
  target: HTMLElement | SVGElement | null
  position: { x: number; y: number } | null
}

/**
 * Runs inside the page on an already-resolved non-control element (such as a card
 * thumbnail <img> or title <span>). If a sibling overlay inside the same tight
 * interactive card covers its center, returns the card container (or card link)
 * plus the padding-box offset pointing at the original element's center.
 * Foreign overlays (cookie banners, modals, page headers) are never retargeted.
 */
function resolveSameCardPointerInPage(rawElement: HTMLElement | SVGElement): SameCardPointerResolution {
  const doc = rawElement.ownerDocument
  const view = doc?.defaultView
  if (!doc || !view || !rawElement.isConnected) return { target: null, position: null }
  const nativeControlSelector = 'button, a[href], input, select, textarea, summary, label, option, [contenteditable="true"]'
  if (rawElement.matches(nativeControlSelector)) return { target: null, position: null }
  const rawRole = (rawElement.getAttribute('role') || '').trim().toLowerCase()
  const controlRoles = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton'])
  if (rawRole && controlRoles.has(rawRole)) return { target: null, position: null }

  const sampleCenter = () => {
    const rect = rawElement.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return null
    const cx = Math.min(Math.max(1, rect.left + rect.width / 2), Math.max(1, view.innerWidth - 1))
    const cy = Math.min(Math.max(1, rect.top + rect.height / 2), Math.max(1, view.innerHeight - 1))
    return { rect, cx, cy, topHit: doc.elementFromPoint(cx, cy) }
  }

  rawElement.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  let sample = sampleCenter()
  if (!sample) return { target: null, position: null }

  const isInsideStickyOrFixed = (el: Element | null): boolean => {
    for (let cur: Element | null = el; cur && cur !== doc.body && cur !== doc.documentElement; cur = cur.parentElement) {
      if (cur.contains(rawElement)) return false
      const pos = view.getComputedStyle(cur).position
      if (pos === 'fixed' || pos === 'sticky') return true
    }
    return false
  }

  if (sample.topHit && !rawElement.contains(sample.topHit) && !sample.topHit.contains(rawElement) && isInsideStickyOrFixed(sample.topHit)) {
    rawElement.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    sample = sampleCenter()
    if (!sample) return { target: null, position: null }
  }

  const { rect: rawRect, cx, cy, topHit } = sample
  if (!topHit || rawElement.contains(topHit) || topHit.contains(rawElement)) return { target: null, position: null }

  const semanticSelector = 'a[href], button, [role="button"], [role="link"]'
  const rawSemantic = rawElement.closest(semanticSelector)
  const hitSemantic = topHit.closest(semanticSelector)
  if (rawSemantic && rawSemantic === hitSemantic) return { target: null, position: null }

  const rawAncestors = new Set<Element>()
  for (let cur: Element | null = rawElement.parentElement; cur; cur = cur.parentElement) rawAncestors.add(cur)
  let lca: Element | null = null
  for (let cur: Element | null = topHit.parentElement; cur; cur = cur.parentElement) {
    if (rawAncestors.has(cur)) { lca = cur; break }
  }
  const disallowedContainerTags = new Set(['body', 'html', 'main', 'form', 'table', 'tbody', 'ul', 'ol', 'section', 'nav', 'header', 'footer'])
  if (!lca || lca === doc.body || lca === doc.documentElement || disallowedContainerTags.has(lca.tagName.toLowerCase())) {
    return { target: null, position: null }
  }

  for (let cur: Element | null = topHit; cur && cur !== lca; cur = cur.parentElement) {
    const style = view.getComputedStyle(cur)
    const role = (cur.getAttribute('role') || '').trim().toLowerCase()
    if (style.position === 'fixed' || role === 'dialog' || role === 'alertdialog') {
      return { target: null, position: null }
    }
  }

  const lcaRect = lca.getBoundingClientRect()
  if (!(lcaRect.width > 0 && lcaRect.height > 0)
    || lcaRect.width > Math.max(rawRect.width * 1.85, rawRect.width + 120)
    || lcaRect.height > Math.max(rawRect.height * 2.8, rawRect.height + 240)) {
    return { target: null, position: null }
  }

  let interactive = false
  for (let cur: Element | null = topHit; cur; cur = cur.parentElement) {
    if (cur.matches('a[href], button, [role="link"], [role="button"], [tabindex]') || view.getComputedStyle(cur).cursor === 'pointer') {
      interactive = true
      break
    }
    if (cur === lca) break
  }
  if (!interactive) return { target: null, position: null }

  const retargeted = (hitSemantic && lca.contains(hitSemantic) ? hitSemantic : lca) as HTMLElement | SVGElement
  const retRect = retargeted.getBoundingClientRect()
  if (!(retRect.width > 0 && retRect.height > 0)) return { target: null, position: null }
  const retStyle = view.getComputedStyle(retargeted)
  const borderLeft = Number.parseFloat(retStyle.borderLeftWidth || '0') || 0
  const borderRight = Number.parseFloat(retStyle.borderRightWidth || '0') || 0
  const borderTop = Number.parseFloat(retStyle.borderTopWidth || '0') || 0
  const borderBottom = Number.parseFloat(retStyle.borderBottomWidth || '0') || 0
  const padWidth = Math.max(2, retRect.width - borderLeft - borderRight)
  const padHeight = Math.max(2, retRect.height - borderTop - borderBottom)
  const offsetX = Math.min(Math.max(1, cx - (retRect.left + borderLeft)), padWidth - 1)
  const offsetY = Math.min(Math.max(1, cy - (retRect.top + borderTop)), padHeight - 1)
  return { target: retargeted, position: { x: offsetX, y: offsetY } }
}

async function resolveSameCardPointerTarget(
  rawHandle: ElementHandle<HTMLElement | SVGElement>,
): Promise<{ element: ElementHandle<HTMLElement | SVGElement>; position: { x: number; y: number } | null; retargeted: boolean }> {
  if (typeof rawHandle.evaluateHandle !== 'function') {
    return { element: rawHandle, position: null, retargeted: false }
  }
  const resolvedHandle = await rawHandle.evaluateHandle(resolveSameCardPointerInPage).catch(() => null)
  if (!resolvedHandle) return { element: rawHandle, position: null, retargeted: false }
  try {
    const targetProp = await resolvedHandle.getProperty('target')
    const targetElement = targetProp.asElement() as ElementHandle<HTMLElement | SVGElement> | null
    if (!targetElement) {
      await targetProp.dispose().catch(() => {})
      return { element: rawHandle, position: null, retargeted: false }
    }
    const positionProp = await resolvedHandle.getProperty('position')
    const rawPosition = await positionProp.jsonValue().catch(() => null) as { x?: unknown; y?: unknown } | null
    await positionProp.dispose().catch(() => {})
    if (!rawPosition || typeof rawPosition.x !== 'number' || typeof rawPosition.y !== 'number'
      || !Number.isFinite(rawPosition.x) || !Number.isFinite(rawPosition.y)) {
      await targetProp.dispose().catch(() => {})
      return { element: rawHandle, position: null, retargeted: false }
    }
    return { element: targetElement, position: { x: rawPosition.x, y: rawPosition.y }, retargeted: true }
  } finally {
    await resolvedHandle.dispose().catch(() => {})
  }
}

function locatorRoot(page: Page, input: BrowserWorkbenchLocator): Page | FrameLocator {
  let root: Page | FrameLocator = page
  for (const selector of input.frames ?? []) root = root.frameLocator(selector)
  return root
}

function locate(page: Page, input: BrowserWorkbenchLocator): Locator {
  const root = locatorRoot(page, input)
  if ('selector' in input) return root.locator(input.selector)
  if ('role' in input) return root.getByRole(input.role as Parameters<Page['getByRole']>[0], { name: input.name, exact: input.exact ?? true })
  if ('label' in input) return root.getByLabel(input.label, { exact: input.exact ?? true })
  return root.getByText(input.text, { exact: input.exact ?? true }).filter({ visible: true })
}

function visibleActionLocator(locator: Locator, action: BrowserWorkbenchActionRequest['action']): Locator {
  if (action === 'upload' || action === 'wait' || typeof locator.filter !== 'function') return locator
  const filtered = locator.filter({ visible: true }) as Partial<Locator>
  return filtered && (typeof filtered.waitFor === 'function' || typeof filtered.ariaSnapshot === 'function' || typeof filtered.count === 'function')
    ? filtered as Locator
    : locator
}

async function diagnoseExactMismatch(page: Page, input: BrowserWorkbenchLocator, options: { timeout: number; signal: AbortSignal }, knownMissing = false): Promise<BrowserWorkbenchActionResult['locatorDiagnostics']> {
  if ('selector' in input || ('role' in input ? !input.name : input.exact === false)) return undefined
  const initial = locate(page, input)
  const visibleInitial = typeof initial.filter === 'function' ? initial.filter({ visible: true }) : initial
  if (!knownMissing && await visibleInitial.count() !== 0) return undefined
  const broadened = input.exact === false ? visibleInitial : locate(page, { ...input, exact: false })
  let candidates = typeof broadened.filter === 'function' ? broadened.filter({ visible: true }) : broadened
  let matchedBy: 'role' | 'label' | 'text' = 'role' in input ? 'role' : 'label' in input ? 'label' : 'text'
  // Labels can reveal a role mismatch (for example a combobox requested as a
  // textbox). Playwright supplies the actual accessible role/name in the snapshot.
  if (!await candidates.count() && 'role' in input && input.name) {
    candidates = locatorRoot(page, input).getByLabel(input.name, { exact: false }).filter({ visible: true })
    matchedBy = 'label'
    if (!await candidates.count()) {
      candidates = locatorRoot(page, input).getByText(input.name, { exact: false }).filter({ visible: true })
      matchedBy = 'text'
    }
  }
  const candidateCount = await candidates.count()
  if (!candidateCount) return undefined
  const snapshots: string[] = []
  let truncated = candidateCount > 5
  // This is a compact diagnostic preview; snapshot remains the complete read path.
  for (let index = 0; index < Math.min(candidateCount, 5); index += 1) {
    const candidate = candidates.nth(index)
    let snapshot = (await candidate.ariaSnapshot(options)).trim()
    if (!snapshot) {
      snapshot = await candidate.evaluate((element) => {
        const interactive = element.closest('[role],a[href],button,input,select,textarea,summary,[tabindex]') ?? element
        const role = interactive.getAttribute('role') || interactive.tagName.toLowerCase()
        const label = (interactive.getAttribute('aria-label') || interactive.textContent || '').replace(/\s+/g, ' ').trim()
        return label ? `- ${role} ${JSON.stringify(label.slice(0, 200))}` : `- ${role}`
      }).catch(() => '')
    }
    truncated ||= snapshot.length > 2000
    snapshots.push(snapshot.slice(0, 2000))
  }
  return { matchedBy, candidateCount, candidates: snapshots, truncated }
}

async function readSnapshot(scope: Locator, options: { timeout: number; signal: AbortSignal }) {
  const snapshot = await scope.ariaSnapshot(options)
  const content = await readBrowserRenderedContent(scope, options)
  return { snapshot, content }
}

async function disposeUpdates(handle: JSHandle<ReturnType<typeof watchBrowserActionUpdates>>) {
  await handle.evaluate(state => state.dispose()).catch(() => {})
  await handle.dispose().catch(() => {})
}

async function readPostSnapshot(page: Page, input: BrowserWorkbenchLocator, options: { timeout: number; signal: AbortSignal }) {
  const scope = visibleActionLocator(locate(page, input), 'snapshot')
  const count = await scope.count()
  if (count !== 1) return { reasonCode: count ? 'browser_action_target_ambiguous' : 'browser_action_target_unavailable' }
  return readSnapshot(scope, options)
}

async function observeFeedbackTextDigest(scope: Locator, options: { timeout: number; signal: AbortSignal }): Promise<string | undefined> {
  if (typeof scope.evaluate !== 'function') return undefined
  const digest = await scope.evaluate((element) => {
    const text = (element as HTMLElement).innerText ?? ''
    let h1 = 0x811c9dc5, h2 = 0x9e3779b9
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
      h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0
    }
    return `${text.length}:${h1.toString(16)}:${h2.toString(16)}`
  }, undefined, options)
  return typeof digest === 'string' ? digest : undefined
}

/** Chromium clips through scroll containers and ancestor frames. Map the visible
 * fraction in the element's document onto Playwright's top-level viewport box. */
async function measureScreenshotRegion(element: ElementHandle<HTMLElement | SVGElement>): Promise<BrowserWorkbenchBounds> {
  const [box, visible] = await Promise.all([
    element.boundingBox(),
    element.evaluate(node => new Promise<BrowserWorkbenchBounds | null>(resolve => {
      const observer = new IntersectionObserver(([{ boundingClientRect: rect, intersectionRect: clip }]) => {
        observer.disconnect()
        resolve(clip.width && clip.height ? {
          x: (clip.x - rect.x) / rect.width, y: (clip.y - rect.y) / rect.height,
          width: clip.width / rect.width, height: clip.height / rect.height,
        } : null)
      })
      observer.observe(node)
    })),
  ])
  if (!box) throw new Error('browser_action_target_unavailable')
  if (!visible) throw new Error('browser_action_target_outside_viewport')
  return {
    x: box.x + visible.x * box.width, y: box.y + visible.y * box.height,
    width: visible.width * box.width, height: visible.height * box.height,
  }
}

/** Runs in the selected document. Instant scrolling makes the receipt describe
 * the completed movement even when the site's default is smooth scrolling. */
function scrollPage(input: { element: Element | null; scroll: { mode?: 'by' | 'to'; x?: number; y?: number } }): NonNullable<BrowserWorkbenchActionResult['scroll']> {
  const document = input.element?.ownerDocument ?? window.document
  const view = document.defaultView!
  const root = document.scrollingElement ?? document.documentElement
  const horizontal = input.scroll.x !== undefined, vertical = input.scroll.y !== undefined || !horizontal
  const hasRange = (element: Element) => horizontal && element.scrollWidth > element.clientWidth
    || vertical && element.scrollHeight > element.clientHeight
  const visibleArea = (element: Element) => {
    const box = element.getBoundingClientRect(), style = view.getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none') return 0
    return Math.max(0, Math.min(box.right, view.innerWidth) - Math.max(box.left, 0))
      * Math.max(0, Math.min(box.bottom, view.innerHeight) - Math.max(box.top, 0))
  }
  const scrollable = (element: Element) => {
    const style = view.getComputedStyle(element)
    return visibleArea(element) > 0 && (horizontal && element.scrollWidth > element.clientWidth && /^(auto|scroll)$/.test(style.overflowX)
      || vertical && element.scrollHeight > element.clientHeight && /^(auto|scroll)$/.test(style.overflowY))
  }
  let target = input.element === document.body || input.element === document.documentElement ? root : input.element
  if (!target) {
    target = root
    if (!hasRange(root)) {
      let focused = document.activeElement
      while (focused && focused !== root && !scrollable(focused)) focused = focused.parentElement
      if (focused && focused !== root && scrollable(focused)) target = focused
      else {
        let largestArea = 0
        for (const element of document.querySelectorAll('*')) {
          if (!scrollable(element)) continue
          const area = visibleArea(element)
          if (area > largestArea) { target = element; largestArea = area }
        }
      }
    }
  }
  const before = { x: target.scrollLeft, y: target.scrollTop }
  const options: ScrollToOptions = { left: input.scroll.x ?? 0, top: input.scroll.y ?? 0, behavior: 'instant' }
  if (input.scroll.mode === 'to') target.scrollTo(options)
  else target.scrollBy(options)
  const x = target.scrollLeft, y = target.scrollTop
  return {
    x, y, before, moved: x !== before.x || y !== before.y,
    max: { x: Math.max(0, target.scrollWidth - target.clientWidth), y: Math.max(0, target.scrollHeight - target.clientHeight) },
    target: { kind: target === root ? 'document' : 'element', tagName: target.tagName.toLowerCase(), ...(target.id ? { id: target.id } : {}) },
  }
}

/** Serializes operations on one explicit tab, with no automatic replay after interruption. */
export class BrowserTabAutomation {
  private bridge: BrowserTabBridge | null = null
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false
  private pending = 0
  private interrupt: (() => void) | null = null
  private interactionReady: (() => void) | null = null
  private assertAuthorized: (() => void) | undefined
  private inputDispatched = false
  private assertInputDocument: (() => void) | undefined
  constructor(private readonly owner: BrowserAutomationHost) {}

  run(request: BrowserWorkbenchActionRequest, assertDocument: () => void, signal?: BrowserAutomationSignal, assertAuthorized?: () => void, authorize?: BrowserActionAuthorizer): Promise<BrowserWorkbenchActionResult> {
    this.pending += 1
    let started = false
    let finishCancelled!: (value: BrowserWorkbenchActionResult) => void
    const cancelled = new Promise<BrowserWorkbenchActionResult>((resolve) => { finishCancelled = resolve })
    const abortQueued = () => {
      if (!started) finishCancelled({ tabId: this.owner.tabId, action: request.action, currentUrl: this.owner.publicUrl(), ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_automation_cancelled' })
    }
    signal?.addEventListener('abort', abortQueued, { once: true })
    if (signal?.aborted) abortQueued()
    const operation = this.tail.then(() => {
      started = true
      signal?.removeEventListener('abort', abortQueued)
      this.assertAuthorized = assertAuthorized
      return this.execute(request, assertDocument, signal, authorize)
    }).finally(() => { this.pending -= 1 })
    this.tail = operation.catch(() => {})
    return Promise.race([operation, cancelled])
  }

  isBusy(): boolean { return this.pending > 0 }
  isClosed(): boolean { return this.closed }

  documentChanged(): void {
    // Let Playwright settle an input which triggered navigation. Locating on an
    // obsolete document and queued actions still cannot migrate to the next page.
    if (!this.inputDispatched) this.interrupt?.()
  }

  private async execute(request: BrowserWorkbenchActionRequest, assertDocument: () => void, signal?: BrowserAutomationSignal, authorize?: BrowserActionAuthorizer): Promise<BrowserWorkbenchActionResult> {
    const base = { tabId: this.owner.tabId, action: request.action, target: request.target }
    let started = false
    let resolvingTarget = false
    let locatorDiagnostics: BrowserWorkbenchActionResult['locatorDiagnostics']
    let restoreAwake: (() => void) | undefined
    let restoreInputSurface: (() => void) | undefined
    const startedAt = Date.now()
    const targetName = request.locator && ('name' in request.locator ? request.locator.name : 'label' in request.locator ? request.locator.label : 'text' in request.locator ? request.locator.text : 'selector' in request.locator ? request.locator.selector : request.locator.role)
    const report = (status: 'running' | 'completed' | 'pending' | 'unknown' | 'failed', error?: string) => this.owner.activity({ action: request.action, status, startedAt, ...(status !== 'running' ? { completedAt: Date.now() } : {}), ...(targetName ? { target: targetName } : {}), ...(error ? { error } : {}) })
    let bridge: BrowserTabBridge | null = null
    const approvedTarget: { element: ElementHandle<HTMLElement | SVGElement> | null } = { element: null }
    const rawLocatedTarget: { element: ElementHandle<HTMLElement | SVGElement> | null } = { element: null }
    const feedbackTarget: { element: ElementHandle<HTMLElement | SVGElement> | null } = { element: null }
    let pointerPosition: { x: number; y: number } | null = null
    let pointerRetargeted = false
    let feedbackBefore: NonNullable<BrowserWorkbenchActionResult['feedback']>['before'] | undefined
    let feedbackText: string | undefined
    let updates: JSHandle<ReturnType<typeof watchBrowserActionUpdates>> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let interruption: Error | undefined
    const captureCancellation = new AbortController()
    let rejectInterrupted!: (error: Error) => void
    const interrupted = new Promise<never>((_resolve, reject) => { rejectInterrupted = reject })
    void interrupted.catch(() => {})
    const interrupt = (reason: string) => {
      interruption ??= new Error(reason)
      captureCancellation.abort(interruption)
      bridge?.close()
      rejectInterrupted(interruption)
    }
    const aborted = () => interrupt('browser_automation_cancelled')
    try {
      signal?.throwIfAborted()
      if (this.closed) throw new Error('browser_automation_closed')
      this.owner.assertCurrent()
      this.assertAuthorized?.()
      assertDocument()
      report('running')
      if (['click', 'double_click', 'hover', 'focus', 'type', 'clear', 'select', 'checkbox', 'dropdown_options'].includes(request.action) && !request.locator) throw new Error('browser_action_locator_required')
      if ((request.action === 'type' || request.action === 'find_text') && request.text === undefined) throw new Error('browser_action_text_required')
      if (request.action === 'select' && request.value === undefined) throw new Error('browser_action_value_required')
      if (request.action === 'checkbox' && request.checked === undefined) throw new Error('browser_action_checked_required')
      if (request.action === 'send_keys' && !request.keys) throw new Error('browser_action_keys_required')
      if (request.action === 'upload' && !request.files) throw new Error('browser_action_files_required')
      if (request.action === 'handle_dialog' && request.accept === undefined) throw new Error('browser_action_accept_required')
      await this.owner.stopInspection()
      this.owner.assertCurrent()
      assertDocument()
      if (this.closed) throw new Error('browser_automation_closed')
      this.inputDispatched = false
      this.assertInputDocument = assertDocument
      const createBridge = () => new BrowserTabBridge({ ...this.owner, assertCurrent: () => { this.owner.assertCurrent(); this.assertAuthorized?.() }, onInteraction: () => this.interactionReady?.(), onInput: () => { this.assertInputDocument?.(); this.inputDispatched = true } })
      if (!this.bridge || this.bridge.isClosed()) this.bridge = createBridge()
      bridge = this.bridge
      this.interrupt = () => interrupt('browser_automation_interrupted')
      signal?.addEventListener('abort', aborted, { once: true })
      signal?.throwIfAborted()
      // The caller can choose 0 (no timeout), matching Playwright's API.
      const timeout = request.timeoutMs ?? (request.action === 'record_clip' ? 0 : 30_000)
      let remainingMs = timeout, budgetStartedAt = Date.now()
      const pauseDeadline = () => {
        if (timeout > 0) remainingMs -= Date.now() - budgetStartedAt
        clearTimeout(timer)
        if (timeout > 0 && remainingMs <= 0) throw new Error('browser_automation_timeout')
      }
      const resumeDeadline = () => {
        budgetStartedAt = Date.now()
        if (timeout > 0) {
          if (remainingMs <= 0) { interrupt('browser_automation_timeout'); return }
          timer = setTimeout(() => interrupt('browser_automation_timeout'), remainingMs)
        }
      }
      resumeDeadline()
      let staleBridge: BrowserTabBridge | null = null
      if (typeof bridge.hasCurrentTarget === 'function' && !await Promise.race([bridge.hasCurrentTarget(), interrupted])) {
        staleBridge = bridge
        this.bridge = bridge = createBridge()
      }
      let page: Page
      try {
        page = await Promise.race([bridge.page(), interrupted])
      } finally {
        if (staleBridge) await staleBridge.close().catch(() => {})
      }
      await Promise.race([bridge.settleInteraction(), interrupted])
      this.owner.assertCurrent()
      assertDocument()
      if (bridge.interaction().dialog && request.action !== 'handle_dialog') { report('pending'); return { ...base, ok: true, executed: false, outcome: 'pending', currentUrl: this.owner.publicUrl(), interaction: bridge.interaction() } }
      if (request.action === 'handle_dialog' && !bridge.interaction().dialog) throw new Error('browser_dialog_not_found')
      if (request.action === 'upload' && !request.locator && !bridge.interaction().fileChooser) throw new Error('browser_file_chooser_not_found')
      restoreAwake = this.owner.keepAwake()
      if (!bridge.interaction().dialog) await bridge.focus(true)
      const locator = request.locator ? visibleActionLocator(locate(page, request.locator), request.action) : null
      // A requested result region and editable fields have their own evidence.
      // Never describe a scoped observation as a whole-page text comparison.
      const feedbackScope = !request.postSnapshot && ['click', 'double_click', 'select', 'checkbox', 'send_keys'].includes(request.action)
        ? (request.locator ? locatorRoot(page, request.locator) : page).locator('body') : undefined
      const target = () => { if (!locator) throw new Error('browser_action_locator_required'); return locator }
      const inputTarget = () => approvedTarget.element ?? feedbackTarget.element ?? target()
      const options = { timeout, signal: captureCancellation.signal }
      const result: Partial<BrowserWorkbenchActionResult> = {}
      if (request.action === 'snapshot' || request.action === 'screenshot' || request.postSnapshot) {
        result.documentRevision = this.owner.documentRevision()
      }
      let needsInteraction = false
      const interaction = new Promise<void>((resolve, reject) => { this.interactionReady = () => {
        if (!started) { interrupt('browser_automation_interrupted'); return }
        needsInteraction = true
        void bridge!.settleInteraction().then(resolve, reject)
      } })
      const execute = async () => {
        if (locator && ['click', 'double_click', 'hover', 'focus', 'type', 'clear', 'select', 'checkbox', 'send_keys', 'upload', 'scroll', 'snapshot', 'screenshot', 'record_start', 'record_clip', 'dropdown_options'].includes(request.action)) {
          resolvingTarget = true
          // An explicit deadline retains Playwright's waiting contract. With the
          // default, a visible longer/differently named target is actionable
          // diagnostic evidence, not a reason to wait 30 seconds or click it.
          // Default clicks and scoped reads resolve against the current page. An
          // explicit timeout (including zero) opts into waiting for a future match.
          const checkNow = request.timeoutMs === undefined &&
            ['snapshot', 'screenshot', 'record_start', 'record_clip', 'click', 'double_click'].includes(request.action)
          if (checkNow && typeof locator.count === 'function') {
            // Capture the currently visible candidate once. Never re-resolve a
            // replacement for dispatch. Approval still verifies identity below.
            const handles = (request.action === 'click' || request.action === 'double_click')
              && typeof locator.elementHandles === 'function' ? await locator.elementHandles() : undefined
            const matchCount = handles ? handles.length : await locator.count()
            if (handles?.length === 1) rawLocatedTarget.element = handles[0] as ElementHandle<HTMLElement | SVGElement>
            else if (handles?.length) await Promise.all(handles.map(handle => handle.dispose().catch(() => {})))
            if (matchCount === 0) {
              if (request.locator) locatorDiagnostics = await diagnoseExactMismatch(page, request.locator, options, true)
              throw new Error('browser_action_target_unavailable')
            }
            if (matchCount > 1) throw new Error(`strict mode violation: locator resolved to ${matchCount} elements`)
          } else {
            if (request.timeoutMs === undefined && request.locator && request.action !== 'upload') {
              locatorDiagnostics = await diagnoseExactMismatch(page, request.locator, options)
              if (locatorDiagnostics) throw new Error('browser_action_target_unavailable')
            }
            await locator.waitFor({ ...options, state: request.action === 'upload' ? 'attached' : 'visible' })
          }
          resolvingTarget = false
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          assertDocument()
        }
        const isPointerAction = request.action === 'click' || request.action === 'double_click' || request.action === 'hover'
        if (authorize) {
          // Queries can legitimately match nothing. Do not wait for an element before approval.
          let observedLocator = request.action === 'wait' || request.action === 'find_text' ? null : locator
          if (!observedLocator && request.action === 'send_keys') observedLocator = await page.locator(':focus').count() ? page.locator(':focus') : page.locator('body')
          if (observedLocator) {
            rawLocatedTarget.element ??= await observedLocator.elementHandle(options)
            if (!rawLocatedTarget.element) throw new Error('browser_action_target_unavailable')
            if (isPointerAction) {
              const resolved = await resolveSameCardPointerTarget(rawLocatedTarget.element)
              approvedTarget.element = resolved.element
              pointerPosition = resolved.position
              pointerRetargeted = resolved.retargeted
            } else {
              approvedTarget.element = rawLocatedTarget.element
            }
          }
          const observation = readBrowserActionObservation({ tabId: this.owner.tabId, documentRevision: this.owner.documentRevision(), url: this.owner.publicUrl() ?? '',
            element: approvedTarget.element ? await approvedTarget.element.evaluate(observeBrowserActionElement) : null })
          const interactionIdentity = bridge!.interactionIdentity()
          pauseDeadline()
          await Promise.race([authorize(observation, captureCancellation.signal), interrupted])
          captureCancellation.signal.throwIfAborted()
          signal?.throwIfAborted()
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          assertDocument()
          resumeDeadline()
          options.timeout = timeout > 0 ? remainingMs : 0
          const currentElement = approvedTarget.element ? await approvedTarget.element.evaluate(observeBrowserActionElement) : null
          const identityCheckHandle = rawLocatedTarget.element ?? approvedTarget.element
          if (this.owner.documentRevision() !== observation.documentRevision || (this.owner.publicUrl() ?? '') !== observation.url
              || bridge!.interactionIdentity() !== interactionIdentity
              || !sameActionTarget(currentElement, observation.element)
              || approvedTarget.element && !await approvedTarget.element.evaluate(element => element.isConnected)
              || pointerRetargeted && rawLocatedTarget.element && !await rawLocatedTarget.element.evaluate(element => element.isConnected)
              || observedLocator && identityCheckHandle && !await observedLocator.evaluate((element, approved) => element === approved, identityCheckHandle)) {
            throw new Error('browser_action_target_changed')
          }
        }
        captureCancellation.signal.throwIfAborted()
        signal?.throwIfAborted()
        this.owner.assertCurrent()
        this.assertAuthorized?.()
        assertDocument()
        if (!approvedTarget.element && isPointerAction && locator) {
          const rawHandle = rawLocatedTarget.element ?? await locator.elementHandle(options).catch(() => null)
          if (rawHandle) {
            rawLocatedTarget.element = rawHandle
            const resolved = await resolveSameCardPointerTarget(rawHandle)
            feedbackTarget.element = resolved.element
            pointerPosition = resolved.position
            pointerRetargeted = resolved.retargeted
          }
        }
        if (['click', 'double_click', 'select', 'checkbox', 'type', 'clear', 'send_keys'].includes(request.action)) {
          // Capture the exact resolved element. A detached/replaced target must
          // never be silently re-resolved for either input or its feedback.
          try {
            feedbackTarget.element ??= approvedTarget.element ?? (locator ? await locator.elementHandle(options) : null)
            const [targetBefore, digest] = await Promise.all([
              feedbackTarget.element ? feedbackTarget.element.evaluate(observeBrowserFeedbackTarget) : null,
              feedbackScope ? observeFeedbackTextDigest(feedbackScope, options).catch(() => undefined) : undefined,
            ])
            feedbackBefore = { url: page.url(), target: targetBefore }
            feedbackText = digest
          } catch { /* Optional observation must not alter input authority. */ }
          captureCancellation.signal.throwIfAborted()
          signal?.throwIfAborted()
          assertDocument()
        }
        if ((request.locator?.frames?.length || !this.owner.isInputSurfaceVisible?.()) && ['click', 'double_click', 'hover', 'checkbox', 'type', 'clear', 'send_keys'].includes(request.action)) {
          restoreInputSurface = await this.owner.prepareInput?.(captureCancellation.signal, isPointerAction || request.action === 'checkbox')
          captureCancellation.signal.throwIfAborted()
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          assertDocument()
        }
        if (request.postSnapshot && feedbackBefore && typeof page.evaluateHandle === 'function') {
          const scope = visibleActionLocator(locate(page, request.postSnapshot), 'snapshot')
          const matches = await scope.elementHandles().catch(() => [])
          // A regional observation must not be unblocked by unrelated changes
          // elsewhere, for example a page clock or a notification badge.
          const probe = matches.length === 1
            ? await matches[0].evaluateHandle(watchBrowserActionUpdates).catch(() => undefined)
            : await page.evaluateHandle(watchBrowserActionUpdates, undefined).catch(() => undefined)
          for (const match of matches) void match.dispose().catch(() => {})
          if (captureCancellation.signal.aborted) {
            if (probe) void disposeUpdates(probe)
            captureCancellation.signal.throwIfAborted()
          }
          updates = probe
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          assertDocument()
        }
        started = true
        // The scoped transport observes actual mouse input for presentation; no extra page action or delay is added here.
        switch (request.action) {
          case 'handle_dialog': await bridge!.handleDialog(request.accept!, request.promptText); break
          case 'upload':
            await bridge!.upload(request.files!, approvedTarget.element ?? locator ?? undefined, options)
            result.uploadedFiles = request.files!.map((file) => ({ name: file.name, mimeType: file.mimeType, byteLength: Buffer.byteLength(file.content, 'base64') }))
            break
          case 'snapshot': {
            Object.assign(result, await readSnapshot(locator ?? page.locator('body'), options))
            break
          }
          case 'record_start':
          case 'record_checkpoint':
          case 'record_stop':
          case 'record_clip': {
            if (!this.owner.record) throw new Error('browser_recording_requires_embedded_tab')
            if (locator) rawLocatedTarget.element ??= approvedTarget.element ?? await locator.elementHandle(options)
            const element = rawLocatedTarget.element
            if (locator && !element) throw new Error('browser_action_target_unavailable')
            result.recording = await this.owner.record(request, captureCancellation.signal, signal, element ? () => measureScreenshotRegion(element) : undefined)
            assertDocument()
            break
          }
          case 'screenshot': {
            if (locator) rawLocatedTarget.element ??= await locator.elementHandle(options)
            const element = rawLocatedTarget.element
            if (locator && !element) throw new Error('browser_action_target_unavailable')
            const data = await this.owner.capture(captureCancellation.signal, element ? () => measureScreenshotRegion(element) : undefined)
            assertDocument()
            result.screenshotDataUrl = data
            break
          }
          case 'click': await inputTarget().click(pointerPosition ? { ...options, position: pointerPosition } : options); break
          case 'double_click': await inputTarget().dblclick(pointerPosition ? { ...options, position: pointerPosition } : options); break
          case 'hover': await inputTarget().hover(pointerPosition ? { ...options, position: pointerPosition } : options); break
          case 'focus': if (approvedTarget.element) await approvedTarget.element.focus(); else await target().focus(options); break
          case 'type': {
            if (request.text === undefined) throw new Error('browser_action_text_required')
            if (request.replace === false) {
              if (approvedTarget.element) await approvedTarget.element.type(request.text, options)
              else await target().pressSequentially(request.text, options)
            } else {
              const handle = approvedTarget.element ?? feedbackTarget.element
              const lastChar = Array.from(request.text).at(-1)
              const eventKey = !lastChar ? 'Backspace' : lastChar === '\n' || lastChar === '\r' ? 'Unidentified' : lastChar
              const dispatchKeyUp = (element: HTMLElement | SVGElement, key: string) => {
                if (!element.isConnected) return
                const EventCtor = element.ownerDocument?.defaultView?.KeyboardEvent
                  ?? (typeof KeyboardEvent === 'function' ? KeyboardEvent : undefined)
                if (!EventCtor) return
                element.dispatchEvent(new EventCtor('keyup', { key, bubbles: true }))
              }
              if (handle) {
                await handle.fill(request.text, options)
                if (typeof handle.evaluate === 'function') await handle.evaluate(dispatchKeyUp, eventKey).catch(() => {})
              } else {
                const locatorTarget = target()
                await locatorTarget.fill(request.text, options)
                if (typeof locatorTarget.evaluate === 'function') await locatorTarget.evaluate(dispatchKeyUp, eventKey, options).catch(() => {})
              }
            }
            break
          }
          case 'clear': if (approvedTarget.element) await approvedTarget.element.fill('', options); else await target().clear(options); break
          case 'select':
            if (request.value === undefined) throw new Error('browser_action_value_required')
            await inputTarget().selectOption(request.value, options); break
          case 'checkbox':
            if (request.checked === undefined) throw new Error('browser_action_checked_required')
            await inputTarget().setChecked(request.checked, options); break
          case 'send_keys':
            if (!request.keys) throw new Error('browser_action_keys_required')
            if (approvedTarget.element || locator) await inputTarget().press(request.keys, options)
            else await page.keyboard.press(request.keys)
            break
          case 'wait': {
            // The delay or locator already owns this interval. Keep the default
            // deadline for setup and settlement, and honor explicit total timeouts.
            const selfTimed = request.timeoutMs === undefined && (request.waitMs ?? 0) > 0
            if (selfTimed) pauseDeadline()
            if (locator) {
              resolvingTarget = true
              const visible = firstVisibleBrowserLocator(locator)
              if (request.waitMs === 0) {
                if (!await visible.count()) throw new Error('browser_action_target_unavailable')
              } else {
                await visible.waitFor({ ...options, timeout: request.waitMs ?? options.timeout, state: 'visible' })
              }
              resolvingTarget = false
            }
            else await delay(request.waitMs ?? 0, undefined, { signal: captureCancellation.signal })
            if (selfTimed) {
              captureCancellation.signal.throwIfAborted()
              resumeDeadline()
            }
            break
          }
          case 'find_text':
            if (!request.text) throw new Error('browser_action_text_required')
            // Query the current visible matches, not the first DOM match (which
            // may be a hidden responsive duplicate). Waiting is the wait action.
            result.foundText = await (locator ?? page).getByText(request.text, { exact: false }).filter({ visible: true }).count() > 0
            break
          case 'scroll': {
            const element = approvedTarget.element ?? (locator ? await locator.elementHandle(options) : null)
            try {
              const frame = element ? await element.ownerFrame() : page
              if (!frame) throw new Error('browser_action_target_unavailable')
              result.scroll = await frame.evaluate(scrollPage, { element, scroll: request.scroll ?? {} })
            } finally { if (element !== approvedTarget.element) await element?.dispose() }
            break
          }
          case 'dropdown_options':
            result.options = await target().evaluate((element) => {
              if (!(element instanceof HTMLSelectElement)) throw new Error('browser_action_select_required')
              return Array.from(element.options, (item, index) => ({ index, text: item.text, value: item.value, selected: item.selected, disabled: item.disabled }))
            }, undefined, options)
            break
        }
      }
      await Promise.race([execute().then(() => bridge!.settleInteraction()), interrupted, interaction])
      this.owner.assertCurrent()
      if (bridge.isClosed() || this.closed) throw new Error('browser_automation_interrupted')
      // fill/focus/select can change a real target without dispatching mouse
      // input. Paint its observed viewport position; never invent mouse travel.
      if (!needsInteraction && locator && ['focus', 'type', 'clear', 'select', 'send_keys'].includes(request.action)) {
        try {
          assertDocument()
          const center = await readSingleLocatorCenterPoint(locator)
          assertDocument()
          if (center) await this.owner.pointer?.({ x: center.x, y: center.y, action: 'move' })
        } catch { /* Feedback cannot change an already settled action result. */ }
      }
      captureCancellation.signal.throwIfAborted()
      let observationFailed = false
      if (updates && !needsInteraction) {
        try {
          assertDocument()
          const budget = timeout ? Math.min(500, Math.max(0, remainingMs - (Date.now() - budgetStartedAt))) : 500
          await Promise.race([updates.evaluate((state, ms) => state.wait({ budget: ms }), budget), interrupted, interaction])
          captureCancellation.signal.throwIfAborted()
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          assertDocument()
        } catch { observationFailed = true }
      }
      if (feedbackBefore) {
        result.feedback = { before: feedbackBefore, status: 'unavailable', reason: needsInteraction ? 'interaction_pending' : 'observation_failed' }
        if (!needsInteraction && !observationFailed) {
          try {
            // Feedback uses the remaining operation lifetime. Its failure cannot
            // change a settled click into an unknown input or trigger a replay.
            const after = await Promise.race([Promise.all([
              feedbackTarget.element ? feedbackTarget.element.evaluate(observeBrowserFeedbackTarget) : Promise.resolve(null),
              feedbackScope && feedbackText !== undefined ? observeFeedbackTextDigest(feedbackScope, options) : undefined,
            ]), interrupted, interaction])
            this.owner.assertCurrent()
            this.assertAuthorized?.()
            if (after) result.feedback = { before: feedbackBefore, after: { url: page.url(), target: after[0] }, status: 'observed',
              targetChanged: JSON.stringify(feedbackBefore.target) !== JSON.stringify(after[0]),
              ...(feedbackText !== undefined && after[1] !== undefined ? { pageTextChanged: feedbackText !== after[1] } : {}) }
          } catch { /* Preserve the already completed operation. */ }
        }
      }
      if (request.postSnapshot && !needsInteraction) {
        // The input has settled. Never turn a missing panel or navigation into a failed click.
        try {
          assertDocument()
          if (observationFailed) throw new Error('browser_observation_failed')
          const snapshot = await Promise.race([readPostSnapshot(page, request.postSnapshot, options), interrupted, interaction])
          assertDocument()
          this.owner.assertCurrent()
          this.assertAuthorized?.()
          if (snapshot) result.postSnapshot = snapshot
        } catch {
          result.postSnapshot = { reasonCode: 'browser_observation_failed' }
        }
      }
      report(needsInteraction ? 'pending' : 'completed')
      return { ...base, ...result, currentUrl: this.owner.publicUrl(), ok: true, executed: true, outcome: needsInteraction ? 'pending' : 'completed', interaction: bridge.interaction() }
    } catch (error) {
      const errorMessage = String(error)
      const callLogIndex = errorMessage.indexOf('Call log:')
      const rawMessage = interruption && callLogIndex >= 0
        ? `${String(interruption)}\n${errorMessage.slice(callLogIndex)}`
        : String(interruption ?? error)
      const invalidKeys = !this.inputDispatched && request.action === 'send_keys' && /\bUnknown key:/i.test(errorMessage)
      const trackedInputAction = request.action === 'click'
        || request.action === 'double_click'
        || request.action === 'send_keys'
        || (request.action === 'type' && request.replace === false)
      const actionabilityError = /\b(?:intercepts pointer events|element is not (?:visible|enabled|stable)|outside of the viewport)\b/i.test(errorMessage)
      const preInputActionabilityFailure = !this.inputDispatched && (
        actionabilityError
        || (bridge?.tracksInput === true && trackedInputAction)
      )
      const targetFailed = resolvingTarget && !signal?.aborted && (!interruption || interruption.message === 'browser_automation_timeout')
      const preDispatchFailure = targetFailed || invalidKeys || preInputActionabilityFailure
      const keepBridge = (
        ((!started || request.action === 'wait') && targetFailed)
        || invalidKeys
        || (!this.inputDispatched && actionabilityError)
      ) && !interruption && !signal?.aborted && !this.closed
      if (!keepBridge) bridge?.close()
      const targetAmbiguous = targetFailed && errorMessage.includes('strict mode violation')
      const targetUnavailable = targetFailed && (interruption?.message === 'browser_automation_timeout' || error instanceof Error && (error.name === 'TimeoutError' || error.message === 'browser_action_target_unavailable'))
      const detail = targetFailed
        ? [
            targetAmbiguous ? 'Multiple elements matched' : targetUnavailable ? 'No visible target matched' : 'Could not resolve locator',
            `${JSON.stringify(request.locator)}. ${rawMessage} The action did not start and no input was dispatched.`,
            'Observe the current page and correct the locator.',
            locatorDiagnostics && 'Visible candidates are attached for observation only. Use their reported role or a text locator for ordinary text. Use their full name/text or explicitly choose substring matching.',
            targetUnavailable && 'Use wait if the target is expected to appear.',
          ].filter(Boolean).join(' ')
        : invalidKeys
          ? `Invalid key descriptor ${JSON.stringify(request.keys)} for send_keys. ${errorMessage} Pass a single key or chord such as Enter, Tab, Escape, Backspace, or Control+A, or use type to enter text strings; no input was dispatched.`
          : preInputActionabilityFailure
            ? `${rawMessage} No input was dispatched to the page.`
            : rawMessage
      const outcomeUnknown = started && !preDispatchFailure && !(error instanceof Error && error.message === 'browser_action_target_outside_viewport')
      report(outcomeUnknown ? 'unknown' : 'failed', detail)
      const failureCode = invalidKeys
        ? 'browser_action_invalid_keys'
        : error instanceof Error && /^browser_(?:action_[a-z_]+|recording_[a-z_]+|dialog_not_found|file_chooser_not_found|automation_timeout)$/.test(error.message)
          ? error.message
          : 'browser_automation_failed'
      return { ...base, currentUrl: this.owner.publicUrl(), ok: false, executed: false, outcome: outcomeUnknown ? 'unknown' : 'not-started', reasonCode: targetAmbiguous ? 'browser_action_target_ambiguous' : targetUnavailable ? 'browser_action_target_unavailable' : targetFailed ? 'browser_action_locator_failed' : interruption?.message ?? (signal?.aborted ? 'browser_automation_cancelled' : failureCode), error: detail, ...(locatorDiagnostics ? { locatorDiagnostics } : {}) }
    } finally {
      try {
        if (updates) void disposeUpdates(updates)
        const handlesToDispose = new Set([feedbackTarget.element, approvedTarget.element, rawLocatedTarget.element])
        for (const handle of handlesToDispose) {
          if (handle) await handle.dispose().catch(() => {})
        }
        clearTimeout(timer)
        captureCancellation.abort(new Error('browser_automation_settled'))
        restoreInputSurface?.()
      } finally {
        signal?.removeEventListener('abort', aborted)
        this.interrupt = null
        this.interactionReady = null
        this.assertAuthorized = undefined
        this.inputDispatched = false
        this.assertInputDocument = undefined
        try {
          if (bridge && !bridge.isClosed() && !bridge.interaction().dialog) await bridge.focus(false).catch(() => {})
        } finally {
          restoreAwake?.()
        }
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.interrupt?.()
    await this.bridge?.close()
    await this.tail
  }
}

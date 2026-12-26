// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { BROWSER_PAGE_CONTENT_SCRIPT, BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT } from '../../../shared/browser/browserPageContent.ts'
import { isRedactedWebSourceUrl, projectWebSourceUrl } from '../../../shared/runtime/readback/webSourceUrl.ts'
import {
  firstVisibleBrowserLocator,
  observeBrowserActionElement,
  readSingleLocatorCenterPoint,
} from '../../../shared/browser/browserActionEvidence.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserWorkspaceFiles } from './workspace-files.mjs'
import { watchBrowserActionUpdates } from '../../../shared/browser/browserActionUpdates.ts'

// The SDK owns request completion, navigation and modal races. Replace only
// the passive settle waits inside an input, never an explicit browser_wait_for.
async function completeInput(tab, previous, callback, signal) {
  let probe
  let closed = false
  let responseAt
  const finished = () => { responseAt = performance.now() }
  const dispose = handle => {
    // A modal can block page JS until a later tool handles it.
    void handle.evaluate(state => state.dispose()).catch(() => {}).finally(() => handle.dispose().catch(() => {}))
  }
  tab.page.on('requestfinished', finished)
  tab.page.on('requestfailed', finished)
  try {
    tab.waitForTimeout = async ms => {
      if (signal.aborted) return
      if (probe) {
        // The SDK may call us a second time after a slow fetch. An earlier
        // placeholder must not count as the response's completed render.
        const sinceResponse = responseAt === undefined ? undefined : performance.now() - responseAt
        try { await probe.evaluate((state, timing) => state.wait(timing), { budget: ms, sinceResponse }); return }
        catch { /* A navigation destroyed the originating execution context. */ }
      }
      if (!signal.aborted) await previous.waitForTimeout.call(tab, ms)
    }
    return await previous.waitForCompletion.call(tab, async () => {
      signal.throwIfAborted()
      if (!tab.modalStates().length && typeof tab.page.evaluateHandle === 'function') {
        const handle = await tab.page.evaluateHandle(watchBrowserActionUpdates).catch(() => undefined)
        if (closed && handle) dispose(handle)
        else probe = handle
      }
      signal.throwIfAborted()
      if (closed || tab.modalStates().length) return
      return callback()
    })
  } finally {
    closed = true
    tab.page.off('requestfinished', finished)
    tab.page.off('requestfailed', finished)
    tab.waitForTimeout = previous.waitForTimeout
    if (probe) dispose(probe)
  }
}

async function translationContent(page, entry, expression, action) {
  // The bundled in-process Playwright driver owns a utility world on Chromium,
  // Firefox and WebKit. Use the same document registry for every translation command.
  const frame = page.mainFrame()
  const serverFrame = frame._connection?.toImpl?.(frame)
  if (serverFrame) {
    const value = await serverFrame._evaluateExpression(expression, { world: 'utility', returnByValue: true })
    if (action === 'apply') {
      // Playwright's AI snapshots include aria-hidden nodes. Project original text
      // synchronously at the same capture point that allocates the SDK's element refs.
      const context = await serverFrame.context('utility')
      const injected = await context.injectedScript()
      await injected.evaluate(api => {
        const state = window.__hbsUserPageContent
        if (!state?.shown || state.restoreSnapshot) return
        const capture = api.ariaSnapshotJSON
        const wrapped = function (...args) { return state.readOriginal(() => capture.apply(this, args)) }
        api.ariaSnapshotJSON = wrapped
        state.restoreSnapshot = () => {
          if (api.ariaSnapshotJSON === wrapped) api.ariaSnapshotJSON = capture
          delete state.restoreSnapshot
        }
      })
    }
    return value
  }
  const cdp = await (entry.translationSession ??= page.context().newCDPSession(page))
  const tree = await cdp.send('Page.getFrameTree')
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: tree.frameTree.frame.id, worldName: 'hbs-translation-741',
  })
  const result = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'browser_translation_source_invalid')
  return result.result.value
}

export class BrowserActionNotStartedError extends Error {
  constructor() { super('browser_action_target_changed: Observe the page again; the action was not started.') }
}

const safeUrl = raw => {
  if (typeof raw !== 'string' || !raw) return null
  try { return new URL(raw) } catch { return null }
}

/** Owns views of the BrowserBackend's existing pages; it never opens a replacement browser. */
export class BrowserPageControl {
  workspaceFiles = new BrowserWorkspaceFiles()
  context
  toolContext
  pages = new Map()
  #phase = 'waiting'
  #controlRevision = 0
  observationRequired = false
  selectionRequired = false
  activeCall
  activeAbort
  wake = new Set()
  sequence = 0
  manualTail = Promise.resolve()
  controlledPage
  creatingPrivate = 0
  observedTargets = new Map()

  get phase() { return this.#phase }
  set phase(phase) {
    this.#phase = phase
    this.#controlRevision += 1
  }

  bind(context) {
    this.context = context
    for (const page of context.pages()) this.track(page)
    context.on('page', page => this.track(page))
    context.on('close', () => { for (const token of this.observedTargets.keys()) void this.releaseObservation(token) })
  }
  track(page) {
    if (this.pages.has(page)) return this.pages.get(page)
    const entry = { id: randomUUID(), revision: 0, pointer: undefined, contextId: undefined, documentUrl: page.url().split('#')[0], faviconUrl: undefined, iconRequest: 0, privateAutofill:this.creatingPrivate > 0 }
    if (this.activeCall && this.phase === 'running') entry.pointer = { x: 24, y: 24, documentRevision: entry.revision, sequence: ++this.sequence, action: 'move' }
    this.pages.set(page, entry)
    if (page.opener) void page.opener().then(opener => { if (this.pages.get(opener)?.privateAutofill) entry.privateAutofill = true }).catch(() => {})
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) { entry.faviconUrl = undefined; entry.iconRequest += 1 }
    })
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) {
      for (const [token, target] of this.observedTargets) if (target.page === page) void this.releaseObservation(token)
      entry.revision += 1
      const documentUrl = page.url().split('#')[0]
      if (documentUrl !== entry.documentUrl) { entry.documentUrl = documentUrl; entry.faviconUrl = undefined; entry.iconRequest += 1 }
      if (entry.pointer) entry.pointer = { ...entry.pointer, documentRevision: entry.revision, sequence: ++this.sequence, action: 'move' }
      if (this.activeCall) this.controlledPage = page
    } })
    const refreshIcon = async () => {
      const iconRequest = ++entry.iconRequest
      // Decode in the browser, respecting the page's image/CORS policy. Only a
      // small raster crosses the plugin boundary, never a remote Renderer URL.
      const faviconUrl = await page.evaluate(async () => {
        for (const link of document.querySelectorAll('link[rel~="icon"]')) {
          try {
            const image = new Image(); image.crossOrigin = 'anonymous'; image.src = link.href
            await image.decode()
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 32
            canvas.getContext('2d').drawImage(image, 0, 0, 32, 32)
            return canvas.toDataURL('image/png')
          } catch { /* Try the next declared icon. */ }
        }
      }).catch(() => undefined)
      if (!page.isClosed() && entry.iconRequest === iconRequest && faviconUrl) entry.faviconUrl = faviconUrl
    }
    page.on('domcontentloaded', () => { void refreshIcon() })
    void refreshIcon()
    page.on('close', () => {
      this.pages.delete(page)
      for (const [token, target] of this.observedTargets) if (target.page === page) void this.releaseObservation(token)
    })
    // Chromium provides trusted input positions in a document-scoped isolated world.
    void this.context.newCDPSession(page).then(async cdp => {
      await cdp.send('Runtime.enable')
      const prepare = async () => {
        const tree = await cdp.send('Page.getFrameTree')
        const world = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'hbs-pointer-observation' })
        entry.contextId = world.executionContextId
        await cdp.send('Runtime.addBinding', { name: '__hbsPointerObservation', executionContextId: entry.contextId })
        await cdp.send('Runtime.evaluate', { contextId: entry.contextId, expression: `if(!globalThis.__hbsPointerListening){globalThis.__hbsPointerListening=true;for(const type of ['pointermove','pointerdown'])document.addEventListener(type,event=>{if(event.isTrusted)__hbsPointerObservation(JSON.stringify({x:event.clientX,y:event.clientY,action:type==='pointerdown'?'click':'move'}));},true);}` })
        await cdp.send('Runtime.addBinding', { name: '__hbsPrivateFormObservation', executionContextId: entry.contextId })
        await cdp.send('Runtime.evaluate', { contextId: entry.contextId, expression: BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT })
      }
      cdp.on('Runtime.bindingCalled', event => {
        if (event.executionContextId === entry.contextId && event.name === '__hbsPrivateFormObservation') {
          try {
            const value = JSON.parse(event.payload)
            const currentOrigin = safeUrl(page.url())?.origin
            if (!currentOrigin || value.origin !== currentOrigin) return
            // Discovery of an empty form carries no private data. This never
            // releases an existing handoff or a populated/trusted input guard.
            if (value.action === 'forms-updated' && value.populated === false) return
            entry.privateAutofill = true; this.phase = 'human'; this.activeAbort?.abort(new Error('browser_private_login_waiting_user'))
            if (value.action === 'submitted' && ['account','card'].includes(value.kind) && value.values && typeof value.values === 'object') entry.privateOffer = {kind:value.kind,origin:value.origin,title:typeof value.title === 'string' ? value.title : '',values:Object.fromEntries(Object.entries(value.values).filter(([key,value])=>key!=='origin' && typeof value==='string'))}
          } catch { /* Do not log private payloads. */ }
          return
        }
        if (!this.activeCall || this.phase !== 'running' || event.executionContextId !== entry.contextId || event.name !== '__hbsPointerObservation') return
        try { const value = JSON.parse(event.payload); if (Number.isFinite(value.x) && Number.isFinite(value.y) && ['move', 'click'].includes(value.action)) { this.controlledPage = page; entry.pointer = { ...value, sequence: ++this.sequence, documentRevision: entry.revision } } } catch { /* Invalid observations do not alter control. */ }
      })
      cdp.on('Page.frameNavigated', event => { if (!event.frame.parentId) void prepare().catch(() => {}) })
      await cdp.send('Page.enable'); await prepare()
    }).catch(() => {})
    return entry
  }
  wrap(definition) {
    return { ...definition, handle: async (context, parameters, response, signal) => {
      signal?.throwIfAborted()
      this.toolContext = context
      const tab = context.currentTab(), entry = tab && this.track(tab.page)
      const documentRevision = entry?.revision
      if (entry?.privateAutofill) throw new Error('browser_private_login_waiting_user')
      if (tab) this.controlledPage = tab.page
      if (entry && !entry.pointer) entry.pointer = { x: 24, y: 24, documentRevision: entry.revision, sequence: ++this.sequence, action: 'move' }
      // Host serializes model calls on this retained backend. Upstream tool
      // handlers forward the tab options to Playwright but do not forward signal.
      // Scope those options to this call, including a first tab created by a tool.
      const lifetime = new AbortController()
      const actionSignal = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])])
      const bound = new Map(), pendingActions = new Set()
      const ensureTab = context.ensureTab, newTab = context.newTab
      const bind = tab => {
        if (tab && !bound.has(tab)) {
          const previous = { actionTimeoutOptions: tab.actionTimeoutOptions, navigationTimeoutOptions: tab.navigationTimeoutOptions, expectTimeoutOptions: tab.expectTimeoutOptions, waitForCompletion: tab.waitForCompletion, waitForTimeout: tab.waitForTimeout, navigate: tab.navigate, checkUrlAndNavigate: tab.checkUrlAndNavigate }
          bound.set(tab, previous)
          for (const key of ['actionTimeoutOptions', 'navigationTimeoutOptions', 'expectTimeoutOptions']) tab[key] = { ...previous[key], signal: actionSignal }
          tab.navigate = url => this.withNavigationCancellation(tab.page, actionSignal, () => previous.navigate.call(tab, url))
          tab.checkUrlAndNavigate = url => this.workspaceFiles.navigate(tab, url, raw => previous.checkUrlAndNavigate.call(tab, raw))
          // Modal arrival may settle the SDK's wait before its input callback.
          // Keep cancellable input work owned until it has stopped; a later dialog
          // handler must never resume this call's typing/submission sequence.
          if (['browser_click', 'browser_drag', 'browser_type', 'browser_press_key', 'browser_select_option'].includes(definition.schema.name)) tab.waitForCompletion = callback => completeInput(tab, previous, () => {
            const action = Promise.resolve().then(() => { actionSignal.throwIfAborted(); return callback() })
            pendingActions.add(action)
            void action.finally(() => pendingActions.delete(action)).catch(() => {})
            return action
          }, actionSignal)
        }
        return tab
      }
      bind(tab)
      const acquire = method => async (...args) => {
        actionSignal.throwIfAborted()
        const tab = await method.apply(context, args)
        actionSignal.throwIfAborted()
        return bind(tab)
      }
      context.ensureTab = acquire(ensureTab)
      context.newTab = acquire(newTab)
      let result
      try {
        if (definition.schema.name === 'browser_file_upload') {
          await this.uploadFiles(context, parameters, response, signal)
        } else if (definition.schema.name === 'browser_drop' && parameters.paths?.length && this.workspaceFiles.available) {
          const targetTab = await context.ensureTab()
          const revision = this.track(targetTab.page).revision
          const { locator } = await targetTab.targetLocator(parameters)
          const files = await this.workspaceFiles.uploadPayloads(parameters.paths, signal)
          signal?.throwIfAborted()
          if (context.currentTab() !== targetTab || this.track(targetTab.page).revision !== revision) throw new BrowserActionNotStartedError()
          response.setIncludeSnapshot()
          await targetTab.waitForCompletion(() => locator.drop({ files, data: parameters.data }, targetTab.actionTimeoutOptions))
          response.addTextResult(`Dropped ${files.length} file(s).`)
        } else if (definition.schema.name === 'browser_wait_for') {
          const { text, textGone, time } = parameters
          if (!text && !textGone && !time) throw new Error('Either time, text or textGone must be provided')
          if (time) await delay(time * 1000, undefined, { signal })
          const waitingTab = context.currentTabOrDie()
          // The first DOM match can be a hidden responsive duplicate. Wait for
          // any visible match, or for all visible matches to disappear.
          if (textGone) await firstVisibleBrowserLocator(waitingTab.page.getByText(textGone)).waitFor({ state: 'hidden', ...waitingTab.actionTimeoutOptions })
          if (text) await firstVisibleBrowserLocator(waitingTab.page.getByText(text)).waitFor({ state: 'visible', ...waitingTab.actionTimeoutOptions })
          response.addTextResult(`Waited for ${text || textGone || time}`)
          response.setIncludeSnapshot()
        } else if (['browser_navigate_back', 'browser_navigate_forward', 'browser_reload'].includes(definition.schema.name)) {
          const navigating = await context.ensureTab()
          result = await this.withNavigationCancellation(navigating.page, actionSignal, () => definition.handle(context, parameters, response, signal))
        } else result = await definition.handle(context, parameters, response, signal)
        signal?.throwIfAborted()
      } finally {
        lifetime.abort(new Error('browser_action_settled'))
        await Promise.allSettled([...pendingActions])
        context.ensureTab = ensureTab
        context.newTab = newTab
        for (const [tab, previous] of bound) Object.assign(tab, previous)
      }
      // Feedback is observational. Never add a second scroll/actionability wait
      // before the real input, or delay a failed action to animate its pointer.
      if (tab && !tab.modalStates().length && entry.revision === documentRevision && typeof parameters.target === 'string' && definition.schema.type === 'input'
          && !['browser_click', 'browser_hover'].includes(definition.schema.name)) {
        try {
          const { locator } = await tab.targetLocator(parameters)
          const center = await readSingleLocatorCenterPoint(locator)
          if (center && entry.revision === documentRevision && !signal?.aborted && this.phase === 'running') {
            entry.pointer = { x: center.x, y: center.y, documentRevision, sequence: ++this.sequence, action: 'move' }
          }
        } catch { /* Feedback cannot change the action's result. */ }
      }
      const completedTab = context.currentTab()
      if (completedTab && this.pages.get(completedTab.page)?.privateAutofill) throw new Error('browser_private_login_waiting_user')
      if (completedTab && this.phase === 'running') {
        this.controlledPage = completedTab.page
        const current = this.track(completedTab.page)
        if (!current.pointer) current.pointer = { x: 24, y: 24, documentRevision: current.revision, sequence: ++this.sequence, action: 'move' }
      }
      return result
    } }
  }
  async uploadFiles(context, parameters, response, signal) {
    const tab = await context.ensureTab(), page = tab.page
    const revision = this.track(page).revision
    const current = () => !page.isClosed() && this.pages.get(page)?.revision === revision && context.currentTab() === tab
    let modal = tab.modalStates().find(state => state.type === 'fileChooser')
    response.setIncludeSnapshot()
    try {
      signal?.throwIfAborted()
      if (!modal) {
        if (tab.modalStates().length) throw new Error('browser_file_chooser_unavailable: Handle the current dialog before uploading.')
        // Chromium resolves the input asynchronously before Playwright exposes
        // its chooser. Only an explicit upload waits for it, using the existing
        // action deadline and cancellation, rather than delaying every click.
        const chooser = await page.waitForEvent('filechooser', tab.actionTimeoutOptions)
        modal = tab.modalStates().find(state => state.type === 'fileChooser' && state.fileChooser === chooser)
      }
      signal?.throwIfAborted()
      if (!modal || !current()) throw new BrowserActionNotStartedError()
      const paths = parameters.paths && (this.workspaceFiles.available
        ? await this.workspaceFiles.uploadPayloads(parameters.paths, signal)
        : await Promise.all(parameters.paths.map(filename => response.resolveClientFilename(filename))))
      signal?.throwIfAborted()
      if (!current() || !tab.modalStates().includes(modal)) throw new BrowserActionNotStartedError()
      tab.clearModalState(modal)
      if (paths) {
        response.addCode(`await fileChooser.setFiles(${JSON.stringify(parameters.paths)})`)
        // setFiles also prepares local files asynchronously. Forward the signal
        // through that work to the final browser protocol command. A second
        // modal may end the SDK's settle wait, but must not detach the transfer.
        const transfer = modal.fileChooser.setFiles(paths, tab.actionTimeoutOptions)
        await Promise.all([transfer, tab.waitForCompletion(() => transfer)])
      } else response.addTextResult('File chooser cancelled; no files were uploaded.')
      signal?.throwIfAborted()
    } catch (error) {
      // A cancelled request cannot retain a chooser for an implicit retry.
      // Non-cancellation failures retain the same interaction for a fresh call.
      if (modal && !signal?.aborted && current() && !(error instanceof BrowserActionNotStartedError)) {
        if (!tab.modalStates().includes(modal)) tab.setModalState(modal)
      } else if (modal) {
        tab.clearModalState(modal)
        void modal.fileChooser.element().dispose().catch(() => {})
      }
      throw error
    }
    void modal.fileChooser.element().dispose().catch(() => {})
  }
  async stopPageNavigation(page) {
    if (page.isClosed()) return
    let cdp
    try {
      cdp = await page.context().newCDPSession(page)
      await cdp.send('Page.stopLoading')
    } catch (error) {
      if (!page.isClosed()) throw error
    } finally {
      // Chromium can delay the detach acknowledgement while a JS dialog is
      // open. Release the session without making handoff wait for that dialog.
      void cdp?.detach().catch(() => {})
    }
  }
  async withNavigationCancellation(page, signal, navigate) {
    signal?.throwIfAborted()
    let stopping
    const abort = () => {
      stopping ??= this.stopPageNavigation(page)
      void stopping.catch(() => {})
    }
    signal?.addEventListener('abort', abort, { once: true })
    try { return await navigate() }
    finally {
      signal?.removeEventListener('abort', abort)
      // Playwright cancellation ends its wait, but does not stop Chromium from
      // committing a late response. Finish stopping before handing back control.
      await stopping
    }
  }
  async metadata() {
    const active = this.toolContext?.currentTab()?.page
    // The SDK's header observation handles modal dialogs without evaluating JS
    // in a blocked page. A bare page.title() can hold the entire tool receipt.
    const pages = await Promise.all([...this.pages].filter(([page]) => !page.isClosed()).map(async ([page, entry]) => ({ id: entry.id, title: (await this.toolContext?.tabs().find(tab => tab.page === page)?.headerSnapshot().catch(() => undefined))?.title ?? '', url: page.url(), documentRevision: entry.revision, privatePage:entry.privateAutofill === true, ...(entry.faviconUrl ? { faviconUrl: entry.faviconUrl } : {}) })))
    return { version: 1, pages, activeTabId: active ? this.pages.get(active)?.id : undefined, controlledTabId: this.controlledPage ? this.pages.get(this.controlledPage)?.id : undefined, control: this.phase, live: true, input: true, handoff: true }
  }
  async captureActionObservation(input) {
    const tab = this.toolContext?.currentTab(), page = tab?.page, entry = this.pages.get(page)
    if (!page || page.isClosed() || !entry || entry.id !== input.tabId) throw new Error('browser_action_target_changed')
    if (entry.privateAutofill) throw new Error('browser_private_login_waiting_user')
    const revision = entry.revision, url = page.url()
    let element = null
    let handle
    const args = input.arguments ?? {}
    const locator = typeof args.target === 'string' ? (await tab.targetLocator(args)).locator
      : input.toolName === 'browser_press_key' ? page.locator(':focus') : null
    try {
      if (locator) {
        const handles = await locator.elementHandles()
        if (handles.length !== 1) {
          await Promise.all(handles.map(value => value.dispose().catch(() => {})))
          throw new Error('browser_action_target_unavailable: Observe the page and choose one target; the action was not started.')
        }
        handle = handles[0]
        element = await handle.evaluate(observeBrowserActionElement)
      }
      if (page.isClosed() || this.pages.get(page) !== entry || entry.revision !== revision || page.url() !== url
          || this.toolContext.currentTab()?.page !== page) throw new Error('browser_action_target_changed')
      return { page, handle, observation: { tabId: entry.id, documentRevision: revision, url, element } }
    } catch (error) {
      await handle?.dispose().catch(() => {})
      throw error
    }
  }
  async observeAction(input, signal) {
    signal?.throwIfAborted()
    if (this.observedTargets.has(input.targetToken)) throw new Error('browser_action_observation_token_reused')
    // Register the in-flight lifetime too: release can arrive while observation
    // is still reading the page, including after its RPC caller has cancelled.
    const retained = { released: false, toolName: input.toolName, target: input.arguments?.target ?? null }
    this.observedTargets.set(input.targetToken, retained)
    let captured
    try {
      captured = await this.captureActionObservation(input)
      signal?.throwIfAborted()
      if (retained.released) throw new Error('browser_action_observation_released')
      if (!captured.handle) { this.observedTargets.delete(input.targetToken); return captured.observation }
      retained.page = captured.page; retained.handle = captured.handle
      return { ...captured.observation, targetToken: input.targetToken }
    } catch (error) {
      this.observedTargets.delete(input.targetToken)
      await captured?.handle?.dispose().catch(() => {})
      throw error
    }
  }
  async releaseObservation(token) {
    const retained = this.observedTargets.get(token)
    if (!retained) return false
    retained.released = true
    this.observedTargets.delete(token)
    // Closing/navigating a page may already have destroyed its remote handles.
    await retained.handle?.dispose().catch(() => {})
    return true
  }
  async verifyActionObservation(name, args, expected) {
    const { targetToken, ...expectedPage } = expected
    const retained = targetToken ? this.observedTargets.get(targetToken) : undefined
    const captured = await this.captureActionObservation({ tabId: expected.tabId, toolName: name, arguments: args })
    try {
      if (captured.handle) {
        if (!retained?.handle || retained.page !== captured.page || retained.toolName !== name || retained.target !== (args.target ?? null)
            || !await captured.handle.evaluate((current, approved) => current === approved, retained.handle)) throw new BrowserActionNotStartedError()
      } else if (targetToken) throw new BrowserActionNotStartedError()
      if (JSON.stringify(captured.observation) !== JSON.stringify(expectedPage)) throw new BrowserActionNotStartedError()
    } finally { await captured.handle?.dispose().catch(() => {}) }
  }
  async runModel(name, args, signal, execute, expectedObservation) {
    try { return await this.runModelWithObservation(name, args, signal, execute, expectedObservation) }
    finally { if (expectedObservation?.targetToken) await this.releaseObservation(expectedObservation.targetToken) }
  }
  async runModelWithObservation(name, args, signal, execute, expectedObservation) {
    signal?.throwIfAborted()
    const current = this.toolContext?.currentTab()?.page
    if (name === 'browser_tabs' && [...this.pages.values()].some(entry => entry.privateAutofill)) {
      if (!args.action || args.action === 'list') return {content:[{type:'text',text:JSON.stringify([...this.pages].filter(([page])=>!page.isClosed()).map(([page,entry])=>({index:this.toolContext?.tabs?.().findIndex?.(tab=>tab.page===page),id:entry.id,url:entry.privateAutofill ? (safeUrl(page.url())?.origin ?? '') : page.url(),privatePage:entry.privateAutofill===true})))}]}
      if (args.action === 'select' && this.pages.get(this.toolContext?.tabs?.()[args.index]?.page)?.privateAutofill) throw new Error('browser_private_login_waiting_user')
    }
    if (this.pages.get(current)?.privateAutofill && name !== 'browser_tabs'
      || ['browser_run_code','browser_run_code_unsafe','browser_evaluate'].includes(name) && [...this.pages.values()].some(entry => entry.privateAutofill)) throw new Error('browser_private_login_waiting_user')
    if (['pausing', 'paused', 'human'].includes(this.phase)) await new Promise((resolve, reject) => {
      const done = () => { signal?.removeEventListener('abort', abort); this.wake.delete(done); resolve() }
      const abort = () => { this.wake.delete(done); reject(signal.reason) }
      this.wake.add(done); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
    })
    if (this.selectionRequired && name !== 'browser_tabs') throw new Error('browser_original_page_closed: list and explicitly select a page before continuing')
    const observation = name === 'browser_snapshot' || name === 'browser_take_screenshot'
    if (this.observationRequired && !observation && name !== 'browser_tabs' && name !== 'browser_handle_dialog') throw new Error('browser_observation_required: the user changed the page; observe it before a new action')
    if (name === 'browser_tabs' && (args.action === 'select' || args.action === 'new')) this.selectionRequired = false
    this.phase = 'running'
    const controller = new AbortController(); this.activeAbort = controller
    const active = Promise.resolve().then(async () => {
      if (expectedObservation) {
        try { await this.verifyActionObservation(name, args, expectedObservation) }
        catch { throw new BrowserActionNotStartedError() }
      }
      return execute(AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]))
    })
    this.activeCall = active
    try {
      const result = await active
      if (observation && !result.isError) this.observationRequired = false
      return result
    } finally {
      if (this.activeCall === active) { this.activeCall = undefined; this.activeAbort = undefined }
      if (this.phase === 'running') this.phase = 'waiting'
    }
  }
  async request(input, signal) {
    signal?.throwIfAborted()
    if (input.operation === 'observeAction') return this.observeAction(input, signal)
    if (input.operation === 'releaseObservation') return { released: await this.releaseObservation(input.targetToken) }
    const pair = [...this.pages].find(([page, entry]) => entry.id === input.tabId && !page.isClosed())
    if (!pair) throw new Error('browser_original_page_closed')
    const [page, entry] = pair
    if (input.operation === 'privateOffer') { const value = entry.privateOffer; entry.privateOffer = undefined; return {...await this.metadata(),value} }
    if (input.operation === 'createPrivateLogin') {
      this.phase = 'human'; this.creatingPrivate += 1
      let privatePage
      try { privatePage = await this.context.newPage() } finally { this.creatingPrivate -= 1 }
      const created = this.track(privatePage)
      created.privateAutofill = true; this.phase = 'human'
      signal?.throwIfAborted()
      try { await this.withNavigationCancellation(privatePage, signal, () => privatePage.goto(page.url(),{waitUntil:'domcontentloaded', signal})) } catch (error) { signal?.throwIfAborted(); throw new Error('browser_private_login_navigation_failed', { cause: error }) }
      return {...await this.metadata(),value:{tabId:created.id}}
    }
    if (input.operation === 'content') {
      const revision = entry.revision
      if (input.documentRevision !== undefined && input.documentRevision !== revision) throw new Error('browser_page_changed')
      if (entry.privateAutofill && ['text','apply','applyDelta','watchTranslation','restore','credentialFields','credentialRead'].includes(input.command.action)) throw new Error('browser_private_login_waiting_user')
      if (['credentialFields','credentialRead'].includes(input.command.action) && ['human','paused','pausing'].includes(this.phase)) throw new Error('browser_control_paused')
      if (['fill', 'readForm','submitLogin'].includes(input.command.action)) {
        if (this.phase !== 'human' && this.phase !== 'ended') throw new Error('browser_page_not_in_user_control')
        entry.privateAutofill = true
      }
      let value
      try {
        const expression = `(${BROWSER_PAGE_CONTENT_SCRIPT})(${JSON.stringify(input.command)})`
        value = ['text','language','apply','applyDelta','watchTranslation','restore'].includes(input.command.action)
          ? await translationContent(page, entry, expression, input.command.action) : await page.evaluate(expression)
      }
      catch (error) { if (['credentialFields','credentialRead'].includes(input.command.action)) throw new Error(String(error).match(/credential_[a-z_]+/u)?.[0] ?? 'credential_field_read_failed'); if (['fill', 'readForm'].includes(input.command.action)) throw new Error(String(error).match(/browser_[a-z_]+/u)?.[0] ?? 'browser_autofill_failed'); throw error }
      if (page.isClosed() || entry.revision !== revision && input.command.action !== 'submitLogin') throw new Error('browser_page_changed')
      return { ...await this.metadata(), value }
    }
    if (input.operation === 'finishPrivate') {
      const revision = entry.revision
      if (entry.privateAutofill && ((await page.evaluate(`(${BROWSER_PAGE_CONTENT_SCRIPT})({action:'privacy'})`)).populated || isRedactedWebSourceUrl(projectWebSourceUrl(page.url()) ?? ''))) throw new Error('页面仍有已填的登录或付款资料，请先完成网站操作或离开该页面。')
      signal?.throwIfAborted()
      if (page.isClosed() || entry.revision !== revision) throw new Error('browser_page_changed')
      entry.privateAutofill = false
      return this.metadata()
    }
    if (input.operation === 'siteInfo') {
      const rawUrl = page.url(), url = safeUrl(rawUrl), value = { url: url ? url.href : rawUrl, origin: !url || url.origin === 'null' ? null : url.origin, title: await page.title(), security: url?.protocol === 'http:' ? 'insecure' : url?.protocol === 'file:' ? 'local' : 'unknown' }
      if (url?.protocol !== 'https:') return { ...await this.metadata(), value }
      let session
      try {
        session = await page.context().newCDPSession(page)
        session.on('Security.visibleSecurityStateChanged', ({visibleSecurityState: state}) => { value.security = state.securityState === 'secure' ? 'secure' : ['insecure','insecure-broken'].includes(state.securityState) ? 'insecure' : 'unknown'; if (state.certificateSecurityState?.protocol) value.protocol = state.certificateSecurityState.protocol })
        await session.send('Security.enable')
        const cert = await session.send('Network.getCertificate', {origin:url.origin})
        if (cert.tableNames?.[0]) {
          const {X509Certificate} = await import('node:crypto'), certificate = new X509Certificate(Buffer.from(cert.tableNames[0], 'base64'))
          value.certificate = {subject:certificate.subject,issuer:certificate.issuer,validFrom:certificate.validFrom,validTo:certificate.validTo,fingerprint:certificate.fingerprint256}
        }
      } catch { value.error = 'browser_certificate_unavailable' } finally { await session?.detach().catch(()=>{}) }
      return { ...await this.metadata(), value }
    }
    if (input.operation === 'control' || input.operation === 'close') {
      await this.manualTail
      signal?.throwIfAborted()
      if (input.action === 'resume') {
        if (!['paused', 'human'].includes(this.phase)) throw new Error('browser_control_not_paused')
        const revision = entry.revision
        const controlRevision = this.#controlRevision
        if (entry.privateAutofill && ((await page.evaluate(`(${BROWSER_PAGE_CONTENT_SCRIPT})({action:'privacy'})`)).populated || isRedactedWebSourceUrl(projectWebSourceUrl(page.url()) ?? ''))) throw new Error('页面仍有已填的登录或付款资料，请先完成网站操作或离开该页面。')
        signal?.throwIfAborted()
        if (page.isClosed() || entry.revision !== revision) throw new Error('browser_page_changed')
        if (this.#controlRevision !== controlRevision) throw new Error('browser_controller_changed')
        entry.privateAutofill = false
        this.phase = 'waiting'; this.observationRequired = true
        for (const done of [...this.wake]) done()
      } else {
        this.phase = 'pausing'; this.activeAbort?.abort(new Error('browser_handoff_requested'))
        await this.activeCall?.catch(() => {})
        await this.stopPageNavigation(page)
        entry.pointer = undefined
        if (input.operation === 'close') {
          this.selectionRequired = true
          await page.close(); this.phase = 'waiting'
          for (const done of [...this.wake]) done()
        } else {
          this.phase = input.action === 'takeover' ? 'human' : input.action === 'finish' ? 'ended' : 'paused'
          if (input.action === 'finish') {
            this.observationRequired = true
            for (const done of [...this.wake]) done()
          }
        }
      }
    } else if (input.operation === 'input') {
      const action = this.manualTail.then(async () => {
        signal?.throwIfAborted()
        if (this.phase !== 'human') throw new Error('browser_page_not_in_user_control')
        if (input.documentRevision !== entry.revision) throw new Error('browser_page_changed')
        const event = input.input
      if (event.type === 'click') await page.mouse.click(event.x, event.y, { button: event.button, clickCount: event.clickCount })
      else if (event.type === 'move') await page.mouse.move(event.x, event.y)
      else if (event.type === 'scroll') await page.mouse.wheel(event.deltaX, event.deltaY)
      else if (event.type === 'text') await page.keyboard.insertText(event.text)
      else if (event.type === 'key') await page.keyboard.press(event.key)
      else if (event.type === 'navigate') {
        const tab = this.toolContext?.tabs().find(tab => tab.page === page)
        if (!tab) throw new Error('browser_original_page_closed')
        // Preserve the SDK URL policy while binding this user navigation to its
        // own request, independently of any previous model call.
        const previous = tab.navigationTimeoutOptions
        tab.navigationTimeoutOptions = { ...previous, signal }
        try { await this.withNavigationCancellation(page, signal, () => this.workspaceFiles.navigate(tab, event.url, raw => tab.checkUrlAndNavigate(raw))) } finally { tab.navigationTimeoutOptions = previous }
      } else if (event.type === 'back') await this.withNavigationCancellation(page, signal, () => page.goBack({ signal }))
      else if (event.type === 'forward') await this.withNavigationCancellation(page, signal, () => page.goForward({ signal }))
      else if (event.type === 'reload') await this.withNavigationCancellation(page, signal, () => page.reload({ signal }))
      })
      this.manualTail = action.catch(() => {})
      await action
    }
    signal?.throwIfAborted()
    const result = await this.metadata()
    if (input.operation === 'frame') {
      const revision = entry.revision
      const size = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      const bytes = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 0, signal })
      signal?.throwIfAborted()
      if (entry.revision !== revision || page.isClosed()) throw new Error('browser_page_changed')
      result.frame = { dataUrl: 'data:image/jpeg;base64,' + bytes.toString('base64'), capturedAt: Date.now(), width: size.width, height: size.height, documentRevision: revision,
        ...(['running', 'waiting'].includes(this.phase) && entry.pointer ? { pointer: entry.pointer } : {}) }
    }
    return result
  }
}

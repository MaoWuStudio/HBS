// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserControlSession, HbsBrowserPageFrame } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import type { BrowserControllerIdentity, BrowserPresentationReceipt } from '@shared/browser/browserPresentation'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { initialState, useWorkbenchStore } from '@/store'
import { HeadlessBrowserPage } from '../../../plugins/browser/src/HeadlessBrowserPage'
import { useBrowserControlPresence } from './useBrowserControlPresence'
import { browserPageSurface } from './browserPageSurface'
import { closeBrowserPage, showBrowserPage } from './browserPresentationState'
import { prepareBrowserContinuation } from './browserTaskContinuation'
import { browserToolTargets } from './browserToolReferences'
import {
  openBrowserWorkbench,
  openPreferredBrowserLink,
  performBrowserWorkbenchAction,
} from './browserWorkbenchBridge'

const headlessRequest = vi.hoisted(() => vi.fn())
vi.mock('../../../plugins/browser/src/bridge', () => ({ browserClient: { request: headlessRequest } }))
vi.mock('@/features/sessions/sessionWorkspace', () => ({ ensureSessionWorkspace: vi.fn() }))

describe('useBrowserControlPresence', () => {
  let root: Root, container: HTMLDivElement
  let emit: (state: BrowserWorkbenchState) => void
  const select = vi.fn(async () => empty), close = vi.fn(async () => empty), controlPage = vi.fn(async () => empty)
  const acknowledge = vi.fn<(input: { requestId: string; reason: BrowserPresentationReceipt['reason'] }) => Promise<void>>().mockResolvedValue(undefined)
  let sessionNumber = 0
  let mine: string
  const empty: BrowserWorkbenchState = { enabled: true, tabs: [], activeTabId: null, revision: 0, active: false, visible: false, loading: false, zoomFactor: 1, sessionId: null, workspaceId: null, url: null, title: null, canGoBack: false, canGoForward: false, lastError: null, updatedAt: 0 }
  const original = useWorkbenchStore.getState().workbenchPanel
  function Probe() { useBrowserControlPresence(); return null }

  beforeEach(() => {
    mine = `mine-${++sessionNumber}`
    select.mockReset().mockResolvedValue(empty); close.mockClear(); controlPage.mockReset().mockResolvedValue(empty); acknowledge.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      browserWorkbenchGetState: async () => empty,
      onBrowserWorkbenchStateChanged: (listener: typeof emit) => { emit = listener; return () => {} },
      getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
      browserWorkbenchSelectTab: select, browserWorkbenchClose: close, browserWorkbenchControlPage: controlPage, browserWorkbenchPresentationResult: acknowledge,
    } })
    useWorkbenchStore.setState({ currentSessionId: mine, workbenchPanel: { ...original, tabs: [], activeSurface: null, open: false } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState({ workbenchPanel: original })
    vi.unstubAllGlobals()
  })

  const activity = (sessionId = mine, startedAt = 1, revision = 1): BrowserWorkbenchState => ({ ...empty, revision, tabs: [{ id: 'tab', sessionId, workspaceId: null, url: 'https://example.test', title: 'Example', loading: false, zoomFactor: 1, canGoBack: false, canGoForward: false, lastError: null, updatedAt: 1, automation: { action: 'open', status: 'completed', startedAt } }] })
  const target = { engine: 'embedded', tabId: 'tab' } as const
  const surface = browserPageSurface(target)

  it('registers a background browser tab so opening the dock reveals it, without opening the collapsed dock', async () => {
    await act(async () => root.render(<Probe />))
    await act(async () => emit(activity('foreign')))
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual([])
    await act(async () => emit(activity(mine, 1, 2)))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ tabs: [surface], activeSurface: surface, open: false })
    expect(select).not.toHaveBeenCalled()
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(true))
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe(surface)
    await act(async () => { await closeBrowserPage(surface); emit({ ...empty, revision: 3 }) })
    expect(close).toHaveBeenCalledExactlyOnceWith({ tabId: 'tab' })
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual([])
    await act(async () => { expect(await showBrowserPage(target)).toBe('target_unavailable') })
    expect(select).not.toHaveBeenCalled()
  })

  it('adds headless activity without replacing the selected file surface', async () => {
    useWorkbenchStore.setState({ workbenchPanel: { ...original, open: true, tabs: ['files'], activeSurface: 'files' } })
    await act(async () => root.render(<Probe />))
    await act(async () => emit({ ...empty, revision: 1, controlSessions: [{ sessionId: mine, engine: 'headless', connected: true, tabs: [], activity: { action: 'browser_navigate', status: 'running', startedAt: 2 } }] }))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ tabs: ['files', 'browser'], activeSurface: 'files', open: true })
  })

  it('keeps separate resources with the same URL and does not steal a selected file', async () => {
    useWorkbenchStore.setState({ workbenchPanel: { ...original, open: true, tabs: ['files'], activeSurface: 'files' } })
    await act(async () => root.render(<Probe />))
    const state = activity()
    await act(async () => emit({ ...state, tabs: [...state.tabs, { ...state.tabs[0]!, id: 'second' }] }))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ activeSurface: 'files', tabs: ['files', surface, browserPageSurface({ engine: 'embedded', tabId: 'second' })] })
    expect(select).not.toHaveBeenCalled()
  })

  it('defers a model reveal after the user hides the panel, until they explicitly view a page', async () => {
    await act(async () => root.render(<Probe />))
    await act(async () => emit(activity()))
    await act(async () => { await showBrowserPage(target, { follow: true }) })
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    select.mockClear()
    await act(async () => emit({ ...activity(mine, 1, 2), presentations: [{ id: 'reveal-1', sessionId: mine, target, follow: true, presentation: 'reveal' }] }))
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'reveal-1', reason: 'deferred_by_user' })
    expect(select).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(false)
    await act(async () => { expect(await showBrowserPage(target)).toBe('displayed') })
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(true)
  })

  it('acknowledges a model reveal only when the exact native viewport is visible', async () => {
    await act(async () => root.render(<Probe />))
    const request = { id: 'reveal-2', sessionId: mine, target, follow: false, presentation: 'reveal' as const }
    await act(async () => emit({ ...activity(), presentations: [request] }))
    expect(select).toHaveBeenCalledWith({ tabId: 'tab' })
    expect(acknowledge).not.toHaveBeenCalled()
    await act(async () => emit({ ...activity(mine, 1, 2), visible: true, activeTabId: 'tab', presentations: [request] }))
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'reveal-2', reason: 'displayed' })
  })

  it('allows reveal after directly reopening the dock or selecting a headless tab, without handing off control', async () => {
    await act(async () => root.render(<Probe />))
    const headless = { engine: 'headless', sessionId: mine, connectionId: 'connection', tabId: 'headless-tab' } as const
    const state = { ...activity(), controlSessions: [{ sessionId: mine, connectionId: 'connection', engine: 'headless', connected: true, tabs: [{ id: headless.tabId, title: 'Background page', url: 'https://example.test' }], capabilities: { stablePages: true, live: true, input: true, handoff: true }, activity: { action: 'browser_snapshot', status: 'completed', startedAt: 1 } }] } as BrowserWorkbenchState
    await act(async () => emit(state))
    await act(async () => { await showBrowserPage(target); useWorkbenchStore.getState().setWorkbenchPanelOpen(false) })
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface(browserPageSurface(headless)))
    await act(async () => emit({ ...state, revision: 2, presentations: [{ id: 'reveal-after-view', sessionId: mine, target, follow: false, presentation: 'reveal' }] }))
    expect(select).toHaveBeenLastCalledWith({ tabId: 'tab' })
    expect(acknowledge).not.toHaveBeenCalledWith({ requestId: 'reveal-after-view', reason: 'deferred_by_user' })
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, activeSurface: surface })
  })

  it('keeps a selected file in front until a browser page is explicitly viewed again', async () => {
    await act(async () => root.render(<Probe />))
    await act(async () => emit(activity()))
    await act(async () => { await showBrowserPage(target); useWorkbenchStore.getState().openWorkbenchSurface('files') })
    select.mockClear()
    await act(async () => emit({ ...activity(mine, 1, 2), presentations: [{ id: 'reveal-over-file', sessionId: mine, target, follow: false, presentation: 'reveal' }] }))
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'reveal-over-file', reason: 'deferred_by_user' })
    expect(select).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('files')
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface(surface))
    await act(async () => emit({ ...activity(mine, 1, 3), presentations: [{ id: 'reveal-after-file', sessionId: mine, target, follow: false, presentation: 'reveal' }] }))
    expect(select).toHaveBeenCalledWith({ tabId: 'tab' })
  })

  it('does not switch back after the user selects another browser page in an already open panel', async () => {
    await act(async () => root.render(<Probe />))
    const state = activity(), otherTarget = { engine: 'embedded', tabId: 'other' } as const
    const otherSurface = browserPageSurface(otherTarget)
    const pages = { ...state, tabs: [...state.tabs, { ...state.tabs[0]!, id: 'other' }] }
    await act(async () => emit(pages))
    await act(async () => { await showBrowserPage(target, { follow: true }); useWorkbenchStore.getState().openWorkbenchSurface(otherSurface) })
    select.mockClear()
    await act(async () => emit({ ...pages, revision: 2, presentations: [{ id: 'reveal-over-user-page', sessionId: mine, target, follow: true, presentation: 'reveal' }] }))
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'reveal-over-user-page', reason: 'deferred_by_user' })
    expect(select).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe(otherSurface)
  })

  async function requestReveal(visible = false) {
    const request = { id: `pending-${mine}`, sessionId: mine, target, presentation: 'reveal' as const, follow: true }
    await act(async () => emit({ ...activity(), activeTabId: target.tabId, visible, presentations: [request] }))
    return request
  }

  it.each(['hide', 'select-files', 'switch-session'] as const)('settles a pending Host reveal immediately after %s, before native visibility', async action => {
    await act(async () => root.render(<Probe />))
    const request = await requestReveal()
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(true)
    expect(acknowledge).not.toHaveBeenCalled()
    await act(async () => {
      if (action === 'hide') useWorkbenchStore.getState().setWorkbenchPanelOpen(false)
      else if (action === 'select-files') useWorkbenchStore.getState().openWorkbenchSurface('files')
      else useWorkbenchStore.setState({ currentSessionId: 'another-session' })
    })
    const reason = action === 'switch-session' ? 'deferred_background_session' : 'deferred_by_user'
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ requestId: request.id, reason })
    const chosenView = useWorkbenchStore.getState().workbenchPanel
    await act(async () => emit({ ...activity(mine, 1, 2), visible: true, activeTabId: target.tabId, presentations: [request] }))
    expect(acknowledge).toHaveBeenCalledTimes(1)
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: chosenView.open, activeSurface: chosenView.activeSurface })
  })

  it('settles an already visible Host reveal without requiring an extra native event', async () => {
    await act(async () => root.render(<Probe />))
    const request = await requestReveal(true)
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ requestId: request.id, reason: 'displayed' })
  })

  it('keeps a user-selected file when native tab selection completes after the view changed', async () => {
    let finishSelection!: (state: BrowserWorkbenchState) => void
    select.mockImplementationOnce(() => new Promise(resolve => { finishSelection = resolve }))
    await act(async () => root.render(<Probe />))
    const request = await requestReveal()
    expect(select).toHaveBeenCalledWith({ tabId: target.tabId })
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files'))
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ requestId: request.id, reason: 'deferred_by_user' })
    await act(async () => finishSelection(empty))
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('files')
    expect(acknowledge).toHaveBeenCalledTimes(1)
  })

  it('does not acknowledge a visible native page from a different active tab', async () => {
    await act(async () => root.render(<Probe />))
    const request = await requestReveal()
    await act(async () => emit({ ...activity(mine, 1, 2), visible: true, activeTabId: 'other', presentations: [request] }))
    expect(acknowledge).not.toHaveBeenCalled()
    await act(async () => emit({ ...activity(mine, 1, 3), visible: true, activeTabId: target.tabId, presentations: [request] }))
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ requestId: request.id, reason: 'displayed' })
  })

  it('settles a changed view when an in-flight native visibility acknowledgement is rejected', async () => {
    let rejectVisibility!: (error: Error) => void
    acknowledge.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectVisibility = reject }))
    await act(async () => root.render(<Probe />))
    const request = await requestReveal(true)
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    await act(async () => rejectVisibility(new Error('browser_presentation_not_visible')))
    expect(acknowledge.mock.calls).toEqual([
      [{ requestId: request.id, reason: 'displayed' }],
      [{ requestId: request.id, reason: 'deferred_by_user' }],
    ])
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(false)
  })

  it('settles an unread headless frame as deferred when the user closes its view', async () => {
    const headless = { engine: 'headless', sessionId: mine, connectionId: 'connection', tabId: 'headless-tab' } as const
    const request = { id: `headless-${mine}`, sessionId: mine, target: headless, presentation: 'reveal' as const, follow: true }
    await act(async () => root.render(<Probe />))
    await act(async () => emit({ ...empty, revision: 1, presentations: [request], controlSessions: [{
      sessionId: mine, connectionId: 'connection', engine: 'headless', connected: true,
      tabs: [{ id: headless.tabId, title: 'Background page', url: 'https://example.test', active: true }],
      capabilities: { stablePages: true, live: true, input: true, handoff: true },
      activity: { action: 'browser_snapshot', status: 'completed', startedAt: 1 },
    }] }))
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe(browserPageSurface(headless))
    expect(acknowledge).not.toHaveBeenCalled()
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ requestId: request.id, reason: 'deferred_by_user' })
  })

  it('keeps idle companion tabs out of the dock, admits actively controlled ones, and finishes unmanaged tabs without closing them in Chrome/Edge', async () => {
    const unmanagedTarget = { engine: 'companion', profileId: 'p1', tabId: '7' } as const
    const managedTarget = { engine: 'companion', profileId: 'p1', tabId: '9' } as const
    const unmanagedSurface = browserPageSurface(unmanagedTarget)
    const managedSurface = browserPageSurface(managedTarget)
    const baseCompanion = {
      extensionId: 'jojboemgiaciopjhfckcifdkmlbifpac',
      extensionDir: 'E:/ext',
      browserDetected: { chrome: true, edge: false },
      registrations: { chrome: 'registered' as const, edge: 'missing' as const },
    }
    await act(async () => root.render(<Probe />))
    await act(async () => emit({
      ...empty,
      revision: 1,
      companion: {
        ...baseCompanion,
        profiles: [{
          profileId: 'p1',
          profileName: 'Chrome · 1234',
          browser: 'chrome',
          allowNewTabs: true,
          tabs: [{
            target: unmanagedTarget,
            browser: 'chrome',
            profileName: 'Chrome · 1234',
            url: 'https://mail.google.com/',
            title: 'Gmail',
            active: true,
            windowId: 1,
            managed: false,
            documentRevision: 1,
            phase: 'waiting',
          }],
        }],
      },
    }))
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual([])

    const controlledOwner = { sessionId: mine, turnId: 'turn-1', callId: 'call-1', rootSessionId: mine }
    await act(async () => emit({
      ...empty,
      revision: 2,
      companion: {
        ...baseCompanion,
        profiles: [{
          profileId: 'p1',
          profileName: 'Chrome · 1234',
          browser: 'chrome',
          allowNewTabs: true,
          tabs: [
            {
              target: unmanagedTarget,
              browser: 'chrome',
              profileName: 'Chrome · 1234',
              url: 'https://mail.google.com/',
              title: 'Gmail',
              active: true,
              windowId: 1,
              managed: false,
              documentRevision: 1,
              phase: 'running',
              control: { phase: 'running', owner: controlledOwner, revision: 1 },
            },
            {
              target: managedTarget,
              browser: 'chrome',
              profileName: 'Chrome · 1234',
              url: 'https://example.org/',
              title: 'Managed',
              active: false,
              windowId: 1,
              managed: true,
              documentRevision: 1,
              phase: 'running',
              control: { phase: 'running', owner: controlledOwner, revision: 1 },
            },
          ],
        }],
      },
    }))
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual([unmanagedSurface, managedSurface])

    await act(async () => { await closeBrowserPage(unmanagedSurface) })
    expect(controlPage).toHaveBeenCalledWith({ target: unmanagedTarget, action: 'finish' })

    await act(async () => { await closeBrowserPage(managedSurface) })
    expect(controlPage).toHaveBeenCalledWith({ target: managedTarget, action: 'close' })
  })
})

describe('HeadlessBrowserPage', () => {
  it('never displays or accepts input through a previous page image while another target is loading', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const first = { engine: 'headless', sessionId: 'session', connectionId: 'first', tabId: 'page' } as const
    const second = { ...first, connectionId: 'second' }
    const session: HbsBrowserControlSession = { sessionId: 'session', connectionId: 'first', engine: 'headless', connected: true, tabs: [{ id: 'page', title: 'Same URL', url: 'https://example.test', active: true, documentRevision: 1 }], capabilities: { live: true, input: true, handoff: true, stablePages: true }, control: { phase: 'human', revision: 1, owner: { sessionId: 'session', turnId: 'turn', callId: 'call' } }, activity: { action: 'browser_click', status: 'completed', startedAt: 1 } }
    let resolveNext!: (value: HbsBrowserPageFrame) => void
    const pending = new Promise<HbsBrowserPageFrame>(resolve => { resolveNext = resolve })
    const image: HbsBrowserPageFrame = { target: first, dataUrl: 'data:image/png;base64,AAAA', width: 800, height: 600, capturedAt: Date.now(), documentRevision: 1 }
    headlessRequest.mockImplementation((_method, input) => input.target.connectionId === 'first' ? Promise.resolve(image) : pending)
    const element = document.createElement('div'); document.body.append(element)
    const root = createRoot(element)
    try {
      await act(async () => root.render(<HeadlessBrowserPage target={first} session={session} visible />))
      expect(element.querySelector('img')?.getAttribute('src')).toBe(image.dataUrl)
      expect(element.querySelector('textarea')?.disabled).toBe(false)
      await act(async () => root.render(<HeadlessBrowserPage target={second} session={{ ...session, connectionId: 'second' }} visible />))
      expect(element.querySelector('img')).toBeNull()
      expect(element.querySelector('textarea')?.disabled).toBe(true)
      await act(async () => resolveNext({ ...image, target: second, dataUrl: 'data:image/png;base64,BBBB' }))
      expect(element.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,BBBB')
      expect(element.querySelector('textarea')?.disabled).toBe(false)
    } finally {
      await act(async () => root.unmount())
      element.remove()
      headlessRequest.mockReset()
      vi.unstubAllGlobals()
    }
  })
})

describe('browser preferred links', () => {
  const preferences = vi.fn()
  const external = vi.fn()
  const internal = vi.fn()

  beforeEach(() => {
    useWorkbenchStore.setState(initialState)
    preferences.mockReset()
    external.mockReset()
    internal.mockReset()
    vi.stubGlobal('workbench', {
      browserWorkbenchGetPreferences: preferences,
      browserWorkbenchOpenExternalLink: external,
      browserWorkbenchOpen: internal,
    })
  })

  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('opens ordinary links in the configured system browser without opening a panel, while the address bar stays in its tab', async () => {
    preferences.mockResolvedValue({ retainSession: true, openLinksInPanel: false, allowedOrigins: [] })
    await openPreferredBrowserLink({ url: 'https://example.com/' })
    expect(external).toHaveBeenCalledWith({ url: 'https://example.com/' })
    expect(internal).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(false)
    await openBrowserWorkbench({ url: 'https://example.com/address', tabId: 'tab' })
    expect(internal).toHaveBeenCalledWith({ url: 'https://example.com/address', tabId: 'tab' })
  })

  it('opens the browser surface and passes original annotation navigation when panel links are enabled', async () => {
    preferences.mockResolvedValue({ retainSession: true, openLinksInPanel: true, allowedOrigins: [] })
    await openPreferredBrowserLink({ url: 'https://example.com/', annotationId: 'annotation' })
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, activeSurface: 'browser' })
    expect(internal).toHaveBeenCalledWith({ url: 'https://example.com/', annotationId: 'annotation' })
    expect(external).not.toHaveBeenCalled()
  })
})

describe('browser task continuation', () => {
  const send = vi.fn<(request: unknown) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true })
  const owner = { sessionId: 'child', turnId: 'turn', callId: 'call' }
  const target = { engine: 'embedded', tabId: 'page' } as const

  function resumedBrowser(resumedOwner: BrowserControllerIdentity, tabId: string = target.tabId): BrowserWorkbenchState {
    const page = {
      id: tabId,
      sessionId: resumedOwner.sessionId,
      workspaceId: null,
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      zoomFactor: 1,
      canGoBack: false,
      canGoForward: false,
      lastError: null,
      updatedAt: 0,
    }
    return {
      ...page,
      enabled: true,
      active: true,
      visible: true,
      activeTabId: tabId,
      revision: 2,
      tabs: [{ ...page, control: { owner: resumedOwner, phase: 'waiting', revision: 2, observationRequired: true } }],
    }
  }

  afterEach(() => {
    send.mockClear()
    vi.unstubAllGlobals()
  })

  it('does not start another turn when the original turn is still waiting', async () => {
    vi.stubGlobal('workbench', { sendChat: send, chatTurnControl: vi.fn(async () => ({ ok: true, snapshot: { active: true } })) })
    expect(await prepareBrowserContinuation(owner, target)).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('uses normal admission after a completed main turn, only when the caller releases the handoff', async () => {
    vi.stubGlobal('workbench', { sendChat: send, chatTurnControl: vi.fn(async () => ({ ok: true, snapshot: { active: false } })) })
    const resume = await prepareBrowserContinuation(owner, target)
    expect(send).not.toHaveBeenCalled()
    await resume?.(resumedBrowser(owner))
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'child',
      content: expect.stringMatching(/不要重放旧点击.*"tabId":"page"/u),
      backendType: 'native_agent',
      userTurn: { version: 1, messageId: expect.any(String), displayContent: '继续浏览器任务' },
    }))
    expect(send.mock.lastCall?.[0]).not.toHaveProperty('rawUserContent')
  })

  it('rejects a stale continuation when the Host resumed a different page or controller', async () => {
    vi.stubGlobal('workbench', { sendChat: send, chatTurnControl: vi.fn(async () => ({ ok: true, snapshot: { active: false } })) })
    const resume = await prepareBrowserContinuation(owner, target)
    expect(resume).not.toBeNull()
    await expect(resume!(resumedBrowser({ ...owner, turnId: 'other-turn' }))).rejects.toThrow('browser_controller_changed')
    await expect(resume!(resumedBrowser(owner, 'another-page'))).rejects.toThrow('browser_controller_changed')
    expect(send).not.toHaveBeenCalled()
  })

  it('continues the existing child task rather than posting a new main-session request', async () => {
    const agentTask = vi.fn(async (request: { type: string }) => request.type === 'detail' ? { ok: true, detail: { task: { executions: [{ status: 'completed' }] } } } : { ok: true })
    vi.stubGlobal('workbench', { agentTask, sendChat: send })
    const taskOwner = { ...owner, taskId: 'task', rootSessionId: 'root' }
    const resume = await prepareBrowserContinuation(taskOwner, target)
    expect(agentTask).toHaveBeenCalledTimes(1)
    await resume?.(resumedBrowser(taskOwner))
    expect(agentTask).toHaveBeenLastCalledWith({ type: 'continue', sessionId: 'root', taskId: 'task', requestId: expect.any(String) })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('browser tool references', () => {
  it('keeps the returned private-login business target and never substitutes the source tab', () => {
    const target = { engine: 'headless', sessionId: 'session', connectionId: 'connection', tabId: 'business' }
    const call: ToolCall = {
      id: 'login',
      name: 'browser',
      arguments: { action: 'request_login', tabId: 'source' },
      status: 'completed',
      result: JSON.stringify({ ok: true, data: { status: 'returned', authenticated: 'user-confirmed', target } }),
    }
    expect(browserToolTargets(call)).toEqual([target])
    expect(browserToolTargets({ ...call, result: JSON.stringify({ ok: false, data: { target } }) })).toEqual([])
    expect(browserToolTargets({ ...call, status: 'running' })).toEqual([])
  })
})

describe('browser workbench preload fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses a browser-specific error when preload is absent', async () => {
    vi.stubGlobal('workbench', undefined)
    await expect(performBrowserWorkbenchAction({ action: 'click', target: { index: 0 } })).resolves.toMatchObject({
      ok: false,
      executed: false,
      reasonCode: 'browser_automation_authority_unavailable',
    })
  })
})

// SPDX-License-Identifier: MPL-2.0
import { act, useLayoutEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ExtensionAppDocument,
  ExtensionAppState,
  ExtensionsApi,
  ExtensionsSnapshot,
  ExtensionWidgetContribution,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import type { SessionRateLimits } from '@shared/providers/providerRateLimits'

const i18nMock = vi.hoisted(() => ({ locale: 'zh-CN' as 'zh-CN' | 'en-US' }))
vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ locale: i18nMock.locale, t: (key: string) => key }) }))

import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { useWorkspaceGitSummary } from '@/features/diff/useWorkspaceGitSummary'
import { NativeSurfaceVisibilityProvider, useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { ExtensionActions } from './ExtensionActions'
import { ExtensionRegistryProvider, useInstalledExtensions } from './ExtensionRegistry'
import { usePublishComposerObservation } from './extensionTelemetryObservations'
import { useExtensionBrowserViewport } from './useExtensionBrowserViewport'
import { useExtensionHostTelemetry, type ExtensionHostTelemetryContext } from './useExtensionHostTelemetry'

describe('extension registry consumer', () => {
  const installed: InstalledExtension = {
    id: 'install-one', packageId: 'demo', name: 'Demo', version: '1', enabled: true,
    source: 'local', installedAt: '2026-09-07', settings: {}, bundledCapabilities: { skills: false, mcp: false },
    contributes: { apps: [], settings: [], themes: [], actions: [{ id: 'insert', label: '插入提问', placement: 'context-bar', command: { type: 'insert-draft', text: '来自扩展的草稿' } }] },
  }

  let container: HTMLDivElement
  let root: Root
  let publish: (snapshot: ExtensionsSnapshot) => void
  const unsubscribe = vi.fn()
  const list = vi.fn()

  beforeEach(() => {
    i18nMock.locale = 'zh-CN'
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    list.mockReset().mockResolvedValue({ ok: true, value: { extensions: [] } })
    unsubscribe.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      extensionsList: list, onExtensionsChanged: (listener: typeof publish) => { publish = listener; return unsubscribe },
    } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  function Status() { const state = useInstalledExtensions(); return <output>{state.loading ? 'loading' : state.extensions.map((item) => item.name).join(',')}</output> }
  async function mount() { await act(async () => root.render(<MemoryRouter><ExtensionRegistryProvider><Status /><ExtensionActions placement="context-bar" context={{ draftScope: 'main', sessionId: null }} /></ExtensionRegistryProvider></MemoryRouter>)) }

  it('loads a newly installed native action and removes it when disabled', async () => {
    await mount()
    expect(container.querySelector('button')).toBeNull()
    await act(async () => publish({ extensions: [installed] }))
    expect(container.querySelector('button')?.textContent).toContain('插入提问')
    const accept = vi.fn(); const release = receiveComposerInsertions(accept, { scope: 'main', sessionId: null })
    try { await act(async () => container.querySelector<HTMLButtonElement>('button')!.click()); expect(accept).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '来自扩展的草稿' }) }
    finally { release() }
    await act(async () => publish({ extensions: [{ ...installed, enabled: false }] }))
    expect(container.querySelector('button')).toBeNull()
    expect(container.querySelector('output')?.textContent).toBe('Demo')
  })

  it('cannot fall through to main chat from a global or missing target', async () => {
    const accept = vi.fn()
    const release = receiveComposerInsertions(accept)
    try {
      list.mockResolvedValue({ ok: true, value: { extensions: [installed] } })
      await act(async () => root.render(<MemoryRouter><ExtensionRegistryProvider><ExtensionActions placement="context-bar" /></ExtensionRegistryProvider></MemoryRouter>))
      await act(async () => container.querySelector('button')!.click())
      expect(accept).not.toHaveBeenCalled()
    } finally { release() }
  })

  it('opens the single secretary rail entry on its own persistent route', async () => {
    function Location() { return <output>{useLocation().pathname}</output> }
    const before = useWorkbenchStore.getState()
    list.mockResolvedValue({ ok: true, value: { extensions: [{ ...installed, packageId: 'hbs.secretary', iconUrl: 'hbs-extension://pkg/icon.svg', contributes: {
      ...installed.contributes, actions: [], apps: [{ id: 'secretary', title: '秘书', entry: 'ui/secretary.html', placement: 'workspace' }],
      widgets: [{ id: 'secretary', label: '秘书', iconMode: 'mask', placement: 'activity-bar', command: { type: 'open-app', appId: 'secretary' } }],
    } }] } })
    await act(async () => root.render(<MemoryRouter initialEntries={['/settings']}><ExtensionRegistryProvider><ExtensionActions placement="activity-bar" /><Location /></ExtensionRegistryProvider></MemoryRouter>))
    expect(container.querySelectorAll('button')).toHaveLength(1)
    const mask = container.querySelector<HTMLElement>('[data-rail-mask]')!
    for (const theme of ['light', 'dark', 'paper', 'eink']) {
      container.dataset.theme = theme
      expect(mask.style.width).toBe('20px')
      expect(mask.style.height).toBe('20px')
      expect(mask.style.backgroundColor.toLowerCase()).toBe('currentcolor')
      expect(mask.style.mask).toContain('icon.svg')
    }
    for (let i = 0; i < 2; i++) await act(async () => container.querySelector('button')!.click())
    expect(container.querySelector('output')?.textContent).toBe('/apps/install-one/secretary')
    expect(useWorkbenchStore.getState().currentSessionId).toBe(before.currentSessionId)
    expect(useWorkbenchStore.getState().workbenchPanel).toBe(before.workbenchPanel)
  })

  it('combines validated state shortcuts with declared routes and supports pointer and keyboard navigation', async () => {
    const command = { type: 'open-app' as const, appId: 'canvas' }
    list.mockResolvedValue({ ok: true, value: { extensions: [{ ...installed, contributes: {
      ...installed.contributes, apps: [{ id: 'canvas', title: 'Canvas', entry: 'ui/a.html', placement: 'workspace' }],
      widgets: [{ id: 'rail', placement: 'activity-bar', label: 'Canvas', command, quickActions: [{ id: 'first', label: 'First', command }],
        stateBinding: { appId: 'canvas', stateKey: 'count', quickActionsKey: 'links' } }],
    } }] } })
    Object.assign(window.workbench, { extensionsReadAppState: async () => ({ ok: true, value: { state: { links: [
      { id: 'second', label: 'Second', command: { ...command, params: { panel: 'Layers & colors' } } }, { id: 'bad', label: 'Bad', command: { type: 'invalid' } },
    ] } } }) })
    function Location() { const route = useLocation(); return <output>{route.pathname + route.search}</output> }
    await act(async () => root.render(<MemoryRouter><ExtensionRegistryProvider><ExtensionActions placement="activity-bar" /><Location /></ExtensionRegistryProvider></MemoryRouter>))
    const trigger = container.querySelector('button')!
    await act(async () => trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    expect(document.querySelectorAll('[role=menuitem]')).toHaveLength(2)
    const key = (target: Element, value: string) => act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })) })
    await key(trigger, 'ArrowRight')
    expect(document.activeElement?.textContent).toBe('First')
    await key(document.activeElement!, 'ArrowDown')
    expect(document.activeElement?.textContent).toBe('Second')
    await act(async () => (document.activeElement as HTMLButtonElement).click())
    expect(container.querySelector('output')?.textContent).toBe('/apps/install-one/canvas?panel=Layers+%26+colors')
    await key(trigger, 'ArrowRight')
    await key(document.activeElement!, 'Escape')
    expect(document.activeElement).toBe(trigger)
    expect(document.querySelector('[role=menu]')).toBeNull()
  })

  it('does not overwrite an installation event with a late initial snapshot', async () => {
    let complete!: (value: unknown) => void
    list.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    await mount()
    await act(async () => publish({ extensions: [installed] }))
    await act(async () => complete({ ok: true, value: { extensions: [] } }))
    expect(container.querySelector('output')?.textContent).toBe('Demo')
    expect(container.querySelector('button')).not.toBeNull()
  })

  it('renders declarative micro-widgets with zero iframes and live-updates from app state broadcasts', async () => {
    let publishStateChange!: (event: { extensionId: string; appId: string; state: { state: Record<string, string | number | boolean>; updatedAt: string | null } }) => void
    const readAppState = vi.fn().mockResolvedValue({
      ok: true,
      value: { state: { badgeText: '25:00' }, updatedAt: '2026-11-18T00:00:00.000Z' },
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        extensionsList: list,
        extensionsReadAppState: readAppState,
        onExtensionsChanged: (listener: typeof publish) => {
          publish = listener
          return unsubscribe
        },
        onExtensionsAppStateChanged: (listener: typeof publishStateChange) => {
          publishStateChange = listener
          return () => {}
        },
      },
    })

    const withWidget: InstalledExtension = {
      ...installed,
      contributes: {
        apps: [{ id: 'pomodoro', title: '番茄钟', entry: 'ui/index.html', placement: 'surface' }],
        settings: [],
        themes: [],
        actions: [],
        widgets: [
          {
            id: 'timer',
            label: '专注',
            placement: 'context-bar',
            value: '空闲',
            stateBinding: { appId: 'pomodoro', stateKey: 'badgeText' },
            tone: 'accent',
            command: { type: 'open-app', appId: 'pomodoro' },
          },
        ],
      },
    }

    await mount()
    await act(async () => publish({ extensions: [withWidget] }))
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.querySelector('iframe')).toBeNull()
    const widgetBtn = container.querySelector<HTMLElement>('[data-extension-widget="install-one:timer"]')
    expect(widgetBtn).not.toBeNull()
    expect(widgetBtn?.textContent).toContain('专注')
    expect(widgetBtn?.querySelector('[data-extension-widget-value]')?.textContent).toBe('25:00')

    await act(async () => {
      publishStateChange({
        extensionId: 'install-one',
        appId: 'pomodoro',
        state: { state: { badgeText: '14:20' }, updatedAt: '2026-11-18T00:10:00.000Z' },
      })
    })
    expect(widgetBtn?.querySelector('[data-extension-widget-value]')?.textContent).toBe('14:20')
  })

  it('updates native ring, meter and dot together and preserves broadcasts newer than their initial state read', async () => {
    type StateListener = Parameters<NonNullable<ExtensionsApi['onExtensionsAppStateChanged']>>[0]
    const listeners = new Set<StateListener>()
    let finish!: (state: { ok: true; value: ExtensionAppState }) => void
    const initial = new Promise<{ ok: true; value: ExtensionAppState }>(resolve => { finish = resolve })
    Object.assign(window.workbench, {
      extensionsReadAppState: () => initial,
      onExtensionsAppStateChanged: (listener: StateListener) => { listeners.add(listener); return () => listeners.delete(listener) },
    })
    const variants = ['ring', 'meter', 'dot'] as const
    const plugin: InstalledExtension = {
      ...installed,
      contributes: { ...installed.contributes, actions: [], apps: [{ id: 'clock', title: 'Clock', entry: 'clock.html' }],
        widgets: variants.map(variant => ({ id: variant, label: 'Timer', placement: 'context-bar', variant, tone: 'accent',
          stateBinding: { appId: 'clock', stateKey: 'label', progressKey: 'progress', toneKey: 'tone' } })) },
    }
    await mount()
    await act(async () => publish({ extensions: [plugin] }))
    const update = (state: ExtensionAppState['state'], appId = 'clock') => act(async () => {
      listeners.forEach(receive => receive({ extensionId: plugin.id, appId, state: { state, updatedAt: null } }))
    })
    const ring = () => container.querySelector('[data-widget-variant="ring"] circle[stroke-dashoffset]')
    const meter = () => container.querySelector('[data-widget-variant="meter"] rect:nth-child(2)')
    const dot = () => container.querySelector('[data-widget-variant="dot"] circle')
    await update({ label: '25:00', progress: 0.25, tone: 'warning' })
    await act(async () => finish({ ok: true, value: { state: { label: 'stale' }, updatedAt: null } }))
    expect(ring()?.getAttribute('stroke-dashoffset')).toBe('75')
    expect(meter()?.getAttribute('width')).toBe('8')
    expect(dot()?.getAttribute('fill')).toBe('var(--warning)')
    expect([...container.querySelectorAll('[data-extension-widget-value]')].map(node => node.textContent)).toEqual(['25:00', '25:00', '25:00'])
    await update({ progress: 75, tone: 'success' })
    expect(ring()?.getAttribute('stroke-dashoffset')).toBe('25')
    expect(meter()?.getAttribute('width')).toBe('24')
    expect(dot()?.getAttribute('fill')).toBe('var(--success)')
    expect(container.textContent).toContain('75%')
    await update({ progress: -1, tone: 'url(secret)' })
    expect(ring()?.getAttribute('stroke-dashoffset')).toBe('100')
    expect(dot()?.getAttribute('fill')).toBe('var(--accent)')
    await update({ progress: 250 })
    await update({ progress: 0.1 }, 'unrelated-app')
    expect(ring()?.getAttribute('stroke-dashoffset')).toBe('0')
    expect(meter()?.getAttribute('width')).toBe('32')
    await update({ progress: { invalid: true }, tone: 'neutral' })
    expect(ring()).toBeNull()
    expect(meter()).toBeNull()
    expect(dot()?.getAttribute('fill')).toBe('var(--text-secondary)')
    expect(container.querySelector('iframe')).toBeNull()
    await act(async () => publish({ extensions: [{ ...plugin, enabled: false }] }))
    expect(listeners.size).toBe(0)
  })

  it('reactively projects extension names and actions when the UI locale switches to en-US', async () => {
    const bilingual: InstalledExtension = {
      ...installed,
      name: '浏览器控制',
      i18n: {
        'en-US': {
          displayName: 'Browser Control',
          'actions.insert.label': 'Insert Prompt',
        },
      },
    }
    await mount()
    await act(async () => publish({ extensions: [bilingual] }))
    expect(container.querySelector('output')?.textContent).toBe('浏览器控制')
    expect(container.querySelector('button')?.textContent).toContain('插入提问')

    i18nMock.locale = 'en-US'
    await mount()
    expect(container.querySelector('output')?.textContent).toBe('Browser Control')
    expect(container.querySelector('button')?.textContent).toContain('Insert Prompt')
  })

  it('sanitizes malformed extension i18n catalogs without crashing and preserves surrogate-pair emojis in activity-bar widgets', async () => {
    const dirtyI18nExtension = {
      ...installed,
      id: 'dirty-i18n',
      name: '稳健插件',
      i18n: {
        'zh-CN': null,
        'en-US': { displayName: 12345, validKey: 'ok' },
      } as unknown as InstalledExtension['i18n'],
      contributes: {
        apps: [],
        settings: [],
        themes: [],
        actions: [],
        widgets: [
          {
            id: 'emoji-badge',
            label: '状态',
            placement: 'activity-bar' as const,
            value: '🔥🚀✨🌟🎉🎯',
          },
        ],
      },
    } satisfies InstalledExtension

    await act(async () =>
      root.render(
        <MemoryRouter>
          <ExtensionRegistryProvider>
            <Status />
            <ExtensionActions placement="activity-bar" />
          </ExtensionRegistryProvider>
        </MemoryRouter>,
      ),
    )
    await act(async () => publish({ extensions: [dirtyI18nExtension] }))
    expect(container.querySelector('output')?.textContent).toBe('稳健插件')
    const badgeValue = container.querySelector('[data-extension-widget-value]')?.textContent ?? ''
    expect(badgeValue).toBe('🔥🚀✨🌟🎉🎯')
    expect(badgeValue).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
  })
})

describe('native browser with adjacent chat overlays', () => {
  const browserDocument: ExtensionAppDocument = {
    extensionId: 'browser', appId: 'browser', title: 'Browser', url: 'hbs-extension://browser/app', srcDoc: '',
    capabilities: { browserV1: 'read-write' },
  }
  const request = vi.fn().mockResolvedValue({ ok: true, value: null })
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  let browserX = 600
  let frameWidth = 400
  let viewportX = 0
  let container: HTMLDivElement
  let root: Root
  let translatePopup: (request: unknown) => unknown
  let translateFrame: (value: unknown) => unknown
  let setBrowserOverlay: (next: boolean, options?: { focusFrame?: boolean; restoreFocus?: boolean }) => void

  function Browser() {
    const frame = useRef<HTMLIFrameElement>(null)
    const viewport = useExtensionBrowserViewport(browserDocument, frame)
    translatePopup = viewport.translateRequest
    translateFrame = viewport.translateResponse
    setBrowserOverlay = viewport.setOverlay
    const translate = useRef(viewport.translateRequest)
    translate.current = viewport.translateRequest
    useLayoutEffect(() => {
      Object.defineProperties(frame.current!, { clientWidth: { value: frameWidth }, clientHeight: { value: 500 } })
      request({ request: translate.current({ method: 'setBounds', input: { bounds: { x: viewportX, y: 40, width: 400, height: 460 } } }) })
    }, [])
    return <iframe ref={frame} data-browser-frame data-native-visible={String(viewport.visible)} />
  }

  function Overlays({ open, modal }: { open: boolean; modal: boolean }) {
    const popup = useRef<HTMLDivElement>(null)
    useNativeSurfaceOverlay(open, () => [popup.current])
    useNativeSurfaceOverlay(modal)
    return open ? <div ref={popup} data-chat-popup /> : null
  }

  function Harness({ open = false, modal = false, visible = true }: { open?: boolean; modal?: boolean; visible?: boolean }) {
    return <NativeSurfaceVisibilityProvider visible={visible}><Overlays open={open} modal={modal} /><Browser /></NativeSurfaceVisibilityProvider>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    Object.defineProperty(window, 'workbench', { configurable: true, value: { extensionsWorkbenchRequest: request } })
    request.mockClear(); frames.clear(); browserX = 600; frameWidth = 400; viewportX = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-browser-frame')) return new DOMRect(browserX, 100, frameWidth, 500)
      if (this.hasAttribute('data-chat-popup')) return new DOMRect(200, 300, 340, 240)
      return new DOMRect()
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount()); container.remove()
    vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  async function nextFrame() {
    await act(async () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(0) })
  }
  async function render(props: Parameters<typeof Harness>[0] = {}) {
    await act(async () => root.render(<Harness {...props} />))
    await nextFrame(); await nextFrame()
  }
  const nativeVisible = () => container.querySelector('[data-browser-frame]')?.getAttribute('data-native-visible')
  const sentBounds = () => request.mock.calls.map(([input]) => input.request.input.bounds)

  it('maps and hides the side panel independently without overwriting the page viewport', async () => {
    await render()
    expect(translatePopup({ method: 'extensions', input: { action: 'side-panel-bounds', id: 'panel', bounds: { x: 250, y: 76, width: 150, height: 424 } } })).toEqual({ method: 'extensions', input: { action: 'side-panel-bounds', id: 'panel', bounds: { x: 850, y: 176, width: 150, height: 424 } } })
    browserX = 500; request.mockClear(); await nextFrame(); await nextFrame()
    expect(request.mock.calls.map(([call]) => call.request)).toContainEqual({ method: 'setBounds', input: { bounds: { x: 500, y: 140, width: 400, height: 460 } } })
    expect(request.mock.calls.map(([call]) => call.request)).toContainEqual({ method: 'extensions', input: { action: 'side-panel-bounds', id: 'panel', bounds: { x: 750, y: 176, width: 150, height: 424 } } })
    await render({ modal: true })
    expect(request.mock.calls.map(([call]) => call.request)).toContainEqual({ method: 'extensions', input: { action: 'side-panel-bounds', id: 'panel', bounds: null } })
    expect(translateFrame({ sidePanelFrame: { dataUrl: 'panel-pixels', presentation: { x: 750, y: 176, width: 150, height: 424 } } })).toEqual({ sidePanelFrame: { dataUrl: 'panel-pixels', presentation: { x: 250, y: 76, width: 150, height: 424 } } })
  })

  it('maps physical frame placement back into a fractional, scaled browser iframe', async () => {
    browserX = 600.5
    await render()
    frameWidth = 500
    expect(translateFrame({ dataUrl: 'pixels', presentation: { x: 625.5, y: 150, width: 250, height: 100 } })).toEqual({ dataUrl: 'pixels', presentation: { x: 20, y: 50, width: 200, height: 100 } })
    expect(translateFrame(null)).toBeNull()
  })

  it('translates extension popup anchors without replacing the native page rectangle', async () => {
    await render()
    expect(translatePopup({ method: 'extensions', input: { action: 'activate', id: 'extension', anchor: { x: 200, y: 10, width: 26, height: 26 } } })).toEqual({ method: 'extensions', input: { action: 'activate', id: 'extension', anchor: { x: 800, y: 110, width: 26, height: 26 } } })
    request.mockClear(); browserX = 500; window.dispatchEvent(new Event('resize'))
    await nextFrame(); await nextFrame()
    expect(sentBounds()).toContainEqual({ x: 500, y: 140, width: 400, height: 460 })
  })

  it('keeps the live page visible when an adjacent popup opens and closes', async () => {
    await render()
    expect(sentBounds()).toContainEqual({ x: 600, y: 140, width: 400, height: 460 })
    request.mockClear()
    await render({ open: true })
    expect(nativeVisible()).toBe('true')
    await render()
    expect(nativeVisible()).toBe('true')
    expect(sentBounds()).not.toContain(null)
  })

  it('yields on overlap and restores the page when a floating browser moves away', async () => {
    await render({ open: true })
    request.mockClear()
    browserX = 320
    await nextFrame(); await nextFrame()
    expect(nativeVisible()).toBe('false')
    expect(sentBounds()).toContain(null)
    request.mockClear()
    browserX = 600
    await nextFrame(); await nextFrame()
    expect(nativeVisible()).toBe('true')
    expect(sentBounds()).toContainEqual({ x: 600, y: 140, width: 400, height: 460 })
  })

  it('does not confuse the browser app container with its smaller native page viewport', async () => {
    browserX = 300; frameWidth = 700; viewportX = 300
    await render()
    expect(sentBounds()).toContainEqual({ x: 600, y: 140, width: 400, height: 460 })
    request.mockClear()
    await render({ open: true })
    expect(nativeVisible()).toBe('true')
    expect(sentBounds()).not.toContain(null)
  })

  it('keeps modal and parent visibility blockers until they are released', async () => {
    await render({ open: true, modal: true })
    expect(nativeVisible()).toBe('false')
    await render({ modal: true })
    expect(nativeVisible()).toBe('false')
    await render({ visible: false })
    expect(nativeVisible()).toBe('false')
    await render({ open: true })
    expect(nativeVisible()).toBe('true')
  })

  it('tracks CSS layout transitions and reparented ancestors until the final viewport rect settles', async () => {
    await render()
    const dock = document.createElement('div')
    dock.className = 'hbs-workbench-dock-motion'
    document.body.append(dock)
    dock.append(container)
    request.mockClear()

    try {
      browserX = 900
      dock.dispatchEvent(new Event('transitionstart', { bubbles: true }))
      await nextFrame()
      expect(sentBounds()).toContainEqual({ x: 900, y: 140, width: 124, height: 460 })

      browserX = 600
      await nextFrame()
      expect(sentBounds()).toContainEqual({ x: 600, y: 140, width: 400, height: 460 })
      dock.dispatchEvent(new Event('transitionend', { bubbles: true }))
      await nextFrame()
    } finally {
      document.body.append(container)
      dock.remove()
    }
  })

  it('re-verifies final bounds when a concurrent translateRequest races an in-flight setBounds sync', async () => {
    let resolveInFlight!: () => void
    await render()
    request.mockClear()
    request.mockImplementationOnce(() => new Promise(resolve => { resolveInFlight = () => resolve({ ok: true, value: null }) }))

    browserX = 850
    window.dispatchEvent(new Event('resize'))
    await nextFrame()
    expect(sentBounds()).toEqual([{ x: 850, y: 140, width: 174, height: 460 }])

    browserX = 600
    translatePopup({ method: 'setBounds', input: { bounds: { x: 0, y: 40, width: 400, height: 460 } } })
    await act(async () => { resolveInFlight(); await Promise.resolve() })
    await nextFrame()
    expect(sentBounds()).toContainEqual({ x: 600, y: 140, width: 400, height: 460 })
  })

  it('focuses the browser iframe on autofill overlay hide and passes focus:true when restoring native focus', async () => {
    await render()
    const frameEl = container.querySelector<HTMLIFrameElement>('[data-browser-frame]')!
    const focusSpy = vi.spyOn(frameEl, 'focus')
    request.mockClear()

    await act(async () => { setBrowserOverlay(true, { focusFrame: true }) })
    await nextFrame()
    await act(async () => { await Promise.resolve() })
    expect(sentBounds()).toContain(null)
    expect(focusSpy).toHaveBeenCalled()

    request.mockClear()
    await act(async () => { setBrowserOverlay(false, { restoreFocus: true }) })
    await nextFrame()
    expect(request.mock.calls.map(([call]) => call.request)).toContainEqual({
      method: 'setBounds',
      input: { bounds: { x: 600, y: 140, width: 400, height: 460 }, focus: true },
    })
  })
})

describe('useExtensionHostTelemetry', () => {
  let root: Root, container: HTMLDivElement
  const workspace = 'F:/private-workspace'
  const rates = vi.fn<() => Promise<SessionRateLimits>>()
  const count = vi.fn<() => Promise<number>>()
  const git = vi.fn()
  const release = vi.fn()
  let rateUpdated: (id: string) => void, connectionUpdated: (id?: string) => void
  const host = {
    getWorkspaceGitSummary: git, readSessionRateLimits: rates, readConnectedMcpServerCount: count,
    onSessionRateLimitsChanged: (listen: typeof rateUpdated) => { rateUpdated = listen; return release },
    onConnectedMcpServersChanged: (listen: typeof connectionUpdated) => { connectionUpdated = listen; return release },
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', host)
    container = document.createElement('div')
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  function Composer({ ratio = 0.42, scope = 'main' }: { ratio?: number; scope?: 'main' | 'side' }) {
    usePublishComposerObservation({ sessionId: 's', workspacePath: workspace, draftScope: scope, visible: true,
      contextRatio: ratio, provider: 'p', model: 'model', endpointFingerprint: 'endpoint', credentialId: 'id' })
    return null
  }
  function Widget({ binding, context = { sessionId: 's' } }: { binding: NonNullable<ExtensionWidgetContribution['hostBinding']>; context?: ExtensionHostTelemetryContext }) {
    const { value, publicValue, progress, tone } = useExtensionHostTelemetry(binding, context)
    return <output data-tone={tone} data-progress={progress} data-public={publicValue}>{value}</output>
  }
  function widgets() { return Array.from(container.querySelectorAll('output'), el => el.value) }

  it('projects the originating column and updates context usage without reading another data source', async () => {
    const render = (ratio: number) => root.render(<><Composer ratio={ratio} /><Composer scope="side" ratio={0.8} />
      <Widget binding="session.context-usage" /><Widget binding="session.context-usage" context={{ sessionId: 's', draftScope: 'side' }} />
      <Widget binding="session.context-usage" context={{ sessionId: null }} /></>)
    await act(async () => { render(0.42) })
    expect(widgets()).toEqual(['42%', '80%', '—'])
    await act(async () => { render(1.1) })
    expect(widgets()).toEqual(['100%', '80%', '—'])
    expect(container.querySelector('output')?.dataset.tone).toBe('warning')
    expect(git).not.toHaveBeenCalled()
    expect(rates).not.toHaveBeenCalled()
    expect(count).not.toHaveBeenCalled()
  })

  it('matches the session rate observation to the current channel/credential and shows the tightest remaining bucket', async () => {
    const chat = { provider: 'p', model: 'model', source: 'http' as const, endpointFingerprint: 'endpoint', observedAt: 1,
      credentialId: 'id', buckets: [{ metric: 'RPM' as const, remaining: 3, limit: 10 }, { metric: 'TPM' as const, remaining: 800, limit: 1000 }] }
    rates.mockResolvedValue({ chat })
    await act(async () => { root.render(<><Composer /><Widget binding="session.rate-limit" /></>) })
    expect(widgets()).toEqual(['30%'])
    expect(rates).toHaveBeenCalledWith('s')
    rates.mockResolvedValue({ chat: { ...chat, credentialId: 'previous' } })
    await act(async () => { rateUpdated('s') })
    expect(widgets()).toEqual(['—'])
    rates.mockResolvedValue({ chat: { ...chat, httpStatus: 429, buckets: [] } })
    await act(async () => { rateUpdated('s') })
    expect(widgets()).toEqual(['429'])
    expect(container.innerHTML).not.toContain('endpoint')
  })

  it('uses the existing Git summary and exposes only the change count to an isolated frame', async () => {
    function GitOwner() { useWorkspaceGitSummary(workspace, null, true); return null }
    git.mockResolvedValue({ workspacePath: workspace, branch: 'private/feature', files: [{ path: 'sensitive.txt' }] })
    const render = (owner: boolean) => root.render(<>{owner && <GitOwner />}<Composer /><Widget binding="workspace.git-status" />
      <Widget binding="workspace.git-status" context={{ sessionId: 's', workspacePath: 'F:/other' }} /></>)
    await act(async () => { render(true) })
    expect(widgets()).toEqual(['private/feature · 1', '—'])
    expect(container.querySelector('output')?.dataset.public).toBe('1')
    expect(container.innerHTML).not.toContain('sensitive.txt')
    expect(git).toHaveBeenCalledTimes(1)
    await act(async () => { render(false) })
    expect(widgets()).toEqual(['—', '—'])
    expect(git).toHaveBeenCalledTimes(1)
  })

  it('reads only the MCP count, follows connection changes and discards stale responses across sessions', async () => {
    let stale: (value: number) => void = () => {}
    count.mockResolvedValueOnce(2).mockImplementationOnce(() => new Promise(resolve => { stale = resolve })).mockResolvedValueOnce(0)
    const render = (sessionId: string | null) => root.render(<Widget binding="mcp.connected-count" context={{ sessionId, workspacePath: workspace }} />)
    await act(async () => { render('s') })
    expect(widgets()).toEqual(['2'])
    await act(async () => { connectionUpdated('other') })
    expect(count).toHaveBeenCalledTimes(1)
    await act(async () => { connectionUpdated('s') })
    await act(async () => { render('other') })
    await act(async () => { stale(9) })
    expect(widgets()).toEqual(['0'])
    await act(async () => { render(null) })
    expect(widgets()).toEqual(['—'])
    expect(count).toHaveBeenCalledTimes(3)
  })
})

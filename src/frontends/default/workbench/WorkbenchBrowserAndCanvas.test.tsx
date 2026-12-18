// SPDX-License-Identifier: MPL-2.0
import { act, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserEvent, HbsBrowserExtensionsRequest, HbsBrowserExtensionsState, HbsBrowserLibraryRequest, HbsBrowserLibraryState } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserReviewState } from '@shared/browser/browserReview'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import { ARTIFACT_DELIVERY_RESULT_TYPE } from '@shared/chat/chatArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'
import { resetWorkspaceImagePreviewCacheForTests } from '@/features/chat/attachments/workspaceImagePreviewCache'
import { receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import * as canvasState from '@/features/image-canvas/imageCanvasState'
import { getImageCanvasState, resetImageCanvasStateForTests, setImageCanvasViewMode } from '@/features/image-canvas/imageCanvasState'
import { computeEraseStrokesBounds } from '@/features/image-canvas/imageEraseMaskOverlay'
import { initialState, useWorkbenchStore } from '@/store'
import { BrowserEnvironmentProvider } from '../../../../plugins/browser/src/environment'
import { BrowserExtensionsMenu } from '../../../../plugins/browser/src/BrowserExtensionsMenu'
import { BrowserToolbarMenus } from '../../../../plugins/browser/src/BrowserToolbarMenus'
import { useWorkbenchBrowserController } from '../../../../plugins/browser/src/useWorkbenchBrowserController'
import { useWorkbenchBrowserReview } from '../../../../plugins/browser/src/useWorkbenchBrowserReview'
import { BROWSER_MENU_REGION } from '../../../../plugins/browser/src/WorkbenchBrowserSurface'
import { WorkbenchSurfaceTemplate, type WorkbenchSurfaceTemplateValues } from '../../../../plugins/browser/src/WorkbenchSurfaceTemplate'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from './WorkbenchFileActions'
import { WorkbenchImageCanvasSurface } from './WorkbenchImageCanvasSurface'

const browserApiMock = vi.hoisted(() => ({
  inactive: false,
  setBounds: vi.fn(async () => undefined),
}))

const browserBridgeMock = vi.hoisted(() => ({
  request: vi.fn(),
  attachReference: vi.fn(async () => null),
  appRequest: vi.fn(async () => null),
  listeners: new Set<(event: HbsBrowserEvent | { type: 'review'; value: BrowserReviewState }) => void>(),
}))

const canvasMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  captureAttachment: vi.fn(),
}))

vi.mock('../../../../plugins/browser/src/browserApi', () => ({
  setBrowserWorkbenchBounds: browserApiMock.setBounds,
  getBrowserWorkbenchState: async () =>
    browserApiMock.inactive
      ? { active: false, activeTabId: null, url: null, enabled: true, revision: 1, tabs: [] }
      : { active: true, activeTabId: 'tab', url: 'https://example.test', enabled: true, revision: 1, tabs: [{ id: 'tab' }] },
  onBrowserWorkbenchStateChanged: () => () => undefined,
}))

vi.mock('../../../../plugins/browser/src/bridge', () => ({
  attachReference: browserBridgeMock.attachReference,
  appRequest: browserBridgeMock.appRequest,
  browserClient: {
    request: browserBridgeMock.request,
    subscribe: (listener: (event: HbsBrowserEvent | { type: 'review'; value: BrowserReviewState }) => void) => {
      browserBridgeMock.listeners.add(listener)
      return () => browserBridgeMock.listeners.delete(listener)
    },
  },
}))

vi.mock('@/features/chat/composer/PrototypeComposer', () => ({
  PrototypeComposer: ({ sessionId }: { sessionId?: string | null }) => (
    <div data-testid="mock-pip-composer" data-session-id={sessionId ?? ''} />
  ),
}))

vi.mock('@/frontends/default/chat/PrototypeMessageStream', () => ({
  PrototypeMessageStream: ({ sessionId }: { sessionId?: string | null }) => (
    <div data-testid="mock-pip-messages" data-session-id={sessionId ?? ''} />
  ),
}))

describe('useWorkbenchBrowserController', () => {
  const observers = new Set<ResizeObserverMock>()
  class ResizeObserverMock implements ResizeObserver {
    private targets = new Set<Element>()
    constructor(private callback: ResizeObserverCallback) { observers.add(this) }
    observe(target: Element) { this.targets.add(target) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
    resize(target: Element) { if (this.targets.has(target)) this.callback([], this) }
  }

  function Browser({ visible, layoutKey }: { visible: boolean; layoutKey: string }) {
    const controller = useWorkbenchBrowserController({ visible, layoutKey })
    return <div ref={controller.viewport} data-browser-viewport />
  }

  function Harness({ visible = true, placement = 'docked', width = 420, parked = false }: { visible?: boolean; placement?: 'docked' | 'floating'; width?: number; parked?: boolean }) {
    const [host] = useState(() => document.createElement('div'))
    const dock = useRef<HTMLDivElement>(null)
    const floating = useRef<HTMLDivElement>(null)
    const parking = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
      ;(parked ? parking : placement === 'docked' ? dock : floating).current?.appendChild(host)
      return () => host.remove()
    }, [host, parked, placement])
    return (
      <>
        <div ref={dock} className="hbs-workbench-dock-motion" />
        <div ref={floating} data-floating />
        <div ref={parking} hidden data-workbench-parking />
        {createPortal(<Browser visible={visible} layoutKey={`${placement}:${width}`} />, host)}
      </>
    )
  }

  let root: Root
  let container: HTMLDivElement
  let viewportX: number

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    browserApiMock.inactive = false
    observers.clear()
    browserApiMock.setBounds.mockClear()
    viewportX = 1240
    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-browser-viewport') && !this.closest('[data-workbench-parking]')
        ? new DOMRect(viewportX, 100, 420, 500)
        : new DOMRect()
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function resize(target: Element) {
    await act(async () => { for (const observer of observers) observer.resize(target) })
  }

  it('keeps address drafts independent across session and workspace changes at the same browser revision', async () => {
    browserApiMock.inactive = true
    let model: ReturnType<typeof useWorkbenchBrowserController>
    function Draft() { model = useWorkbenchBrowserController({ visible: false, layoutKey: '' }); return <output>{model.address}</output> }
    const show = (sessionId: string, workspaceId: string) =>
      act(async () => root.render(<BrowserEnvironmentProvider value={{ sessionId, workspaceId, nativeVisible: false, language: 'zh-CN', workspacePath: null, fileIconMode: 'color' }}><Draft /></BrowserEnvironmentProvider>))
    await show('s1', 'w1')
    await act(async () => model.updateAddress('draft.example'))
    await show('s2', 'w1')
    expect(container.textContent).toBe('')
    await show('s1', 'w2')
    expect(container.textContent).toBe('')
    await show('s1', 'w1')
    expect(container.textContent).toBe('draft.example')
  })

  it('starts observing the dock when lazy content moves out of parking without a layout-key change', async () => {
    await act(async () => root.render(<Harness parked />))
    const viewport = container.querySelector('[data-browser-viewport]')!
    const dock = container.querySelector('.hbs-workbench-dock-motion')!
    await act(async () => root.render(<Harness />))
    expect(container.querySelector('[data-browser-viewport]')).toBe(viewport)
    await resize(viewport)
    browserApiMock.setBounds.mockClear()
    viewportX = 820
    await resize(dock)
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith({ x: 820, y: 100, width: 420, height: 500 })
  })

  it('tracks a fixed-size viewport when only the surrounding dock width animates', async () => {
    await act(async () => root.render(<Harness />))
    const dock = container.querySelector('.hbs-workbench-dock-motion')!
    browserApiMock.setBounds.mockClear()
    viewportX = 1080
    await resize(dock)
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith({ x: 1080, y: 100, width: 420, height: 500 })
    viewportX = 820
    await resize(dock)
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith({ x: 820, y: 100, width: 420, height: 500 })
    expect(browserApiMock.setBounds.mock.calls).not.toContainEqual([null])
  })

  it('rebinds after reparenting and never hides the native view just to resize or change placement', async () => {
    await act(async () => root.render(<Harness />))
    const dock = container.querySelector('.hbs-workbench-dock-motion')!
    const viewport = container.querySelector('[data-browser-viewport]')!
    browserApiMock.setBounds.mockClear()
    await act(async () => root.render(<Harness width={460} />))
    expect(browserApiMock.setBounds.mock.calls).not.toContainEqual([null])
    await act(async () => root.render(<Harness placement="floating" />))
    expect(container.querySelector('[data-browser-viewport]')).toBe(viewport)
    expect(browserApiMock.setBounds.mock.calls).not.toContainEqual([null])
    browserApiMock.setBounds.mockClear()
    await resize(dock)
    expect(browserApiMock.setBounds).not.toHaveBeenCalled()
    await act(async () => root.render(<Harness />))
    browserApiMock.setBounds.mockClear()
    viewportX = 900
    await resize(dock)
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith({ x: 900, y: 100, width: 420, height: 500 })
  })

  it('hides immediately on close and disconnects the dock observer until reopened', async () => {
    await act(async () => root.render(<Harness />))
    const dock = container.querySelector('.hbs-workbench-dock-motion')!
    browserApiMock.setBounds.mockClear()
    await act(async () => root.render(<Harness visible={false} />))
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith(null)
    browserApiMock.setBounds.mockClear()
    await resize(dock)
    expect(browserApiMock.setBounds).not.toHaveBeenCalled()
    await act(async () => root.render(<Harness />))
    browserApiMock.setBounds.mockClear()
    viewportX = 880
    await resize(dock)
    expect(browserApiMock.setBounds).toHaveBeenLastCalledWith({ x: 880, y: 100, width: 420, height: 500 })
  })
})

describe('BrowserExtensionsMenu', () => {
  let root: Root, container: HTMLDivElement, state: HbsBrowserExtensionsState
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const textButton = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!
  const click = (element: HTMLElement) => act(async () => element.click())

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    browserBridgeMock.listeners.clear()
    state = { extensions: [{ id: 'a'.repeat(32), name: 'Tampermonkey', version: '5.5.1', enabled: true, pinned: false, allowFileAccess: false, allowUserScripts: false, requestsUserScripts: true, options: true, source: 'Chrome · Default', permissions: ['storage', 'userScripts'], sites: ['<all_urls>'] }] }
    browserBridgeMock.request.mockReset().mockImplementation(async (_method: string, input: HbsBrowserExtensionsRequest) => {
      if (input.action === 'configure') Object.assign(state.extensions.find((item) => item.id === input.id)!, Object.fromEntries(Object.entries(input).filter(([key]) => !['action', 'id'].includes(key))))
      if (input.action === 'remove') state.extensions = state.extensions.filter((item) => item.id !== input.id)
      if (input.action === 'discover') state.candidates = [{ id: 'candidate', name: 'uBlock Origin Lite', version: '1.0', source: 'Edge · Default', installed: false }]
      return structuredClone(state)
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<BrowserExtensionsMenu visible closeSignal={false} onOpen={() => {}} />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    expect(browserBridgeMock.listeners.size).toBe(0)
    vi.unstubAllGlobals()
  })

  async function manage() { await click(button('扩展')); await click(textButton('管理扩展')) }

  it('opens an extension from the toolbar and pins it without visiting settings', async () => {
    await click(button('扩展'))
    expect(container.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('扩展')
    await click(button('Tampermonkey · 固定到工具栏'))
    expect(button('Tampermonkey')).toBeTruthy()
    await click(button('Tampermonkey'))
    expect(browserBridgeMock.request).toHaveBeenLastCalledWith('extensions', expect.objectContaining({ action: 'activate', id: 'a'.repeat(32), anchor: expect.any(Object) }))
    expect(container.querySelector('[role=dialog]')).toBeNull()
  })

  it('keeps file and script permissions explicit and uses accessible enable switches', async () => {
    await manage(); await click(button('Tampermonkey · 扩展详情'))
    expect(button('Tampermonkey · 允许用户脚本').getAttribute('aria-checked')).toBe('false')
    await click(button('Tampermonkey · 允许用户脚本'))
    expect(browserBridgeMock.request).toHaveBeenLastCalledWith('extensions', { action: 'configure', id: 'a'.repeat(32), allowUserScripts: true })
    await click(button('Tampermonkey · 启用扩展'))
    expect(button('Tampermonkey · 启用扩展').getAttribute('aria-checked')).toBe('false')
  })

  it('discovers installed browser packages and installs only selected candidates', async () => {
    await manage(); await click(button('添加扩展')); await click(textButton('从 Edge / Chrome 导入'))
    expect(container.textContent).toContain('Edge · Default')
    expect(textButton('安装选中的扩展').disabled).toBe(true)
    await click(container.querySelector<HTMLInputElement>('.hbs-extension-import-row input')!)
    await click(textButton('安装选中的扩展'))
    expect(browserBridgeMock.request).toHaveBeenLastCalledWith('extensions', { action: 'install', candidateIds: ['candidate'] })
  })

  it('requires an explicit choice before removing data and can cancel removal', async () => {
    await manage(); await click(button('Tampermonkey · 扩展详情')); await click(textButton('移除'))
    expect(container.textContent).toContain('无法恢复')
    expect(container.querySelector<HTMLInputElement>('.hbs-extension-remove input')!.checked).toBe(false)
    await click(textButton('取消'))
    expect(browserBridgeMock.request.mock.calls.some(([, input]) => input.action === 'remove')).toBe(false)
    await click(textButton('移除')); await click(container.querySelector<HTMLInputElement>('.hbs-extension-remove input')!); await click(container.querySelector<HTMLButtonElement>('.hbs-extension-remove footer button:last-child')!)
    expect(browserBridgeMock.request).toHaveBeenLastCalledWith('extensions', { action: 'remove', id: 'a'.repeat(32), clearData: true })
    expect(container.textContent).toContain('尚未安装扩展')
  })

  it('dismisses with Escape and restores focus to the extension button', async () => {
    await click(button('扩展'))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('[role=dialog]')).toBeNull(); expect(document.activeElement).toBe(button('扩展'))
  })
})

describe('BrowserToolbarMenus library (history & downloads)', () => {
  let root: Root, container: HTMLDivElement, library: HbsBrowserLibraryState
  const settings = vi.fn()
  const download = (id: string, state: 'completed' | 'in_progress' = 'completed') => ({
    id, state, safeFileName: `${id}.zip`, originalFileName: `${id}.zip`, mimeType: 'application/zip', fileType: '.zip',
    sourceUrl: 'https://example.com/download', sourceDomain: 'example.com', createdAtMs: Date.now(),
    totalBytes: 100, receivedBytes: state === 'completed' ? 100 : 25, canResume: state === 'in_progress',
  })
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const dialog = (label: string) => container.querySelector<HTMLElement>(`[role=dialog][aria-label="${label}"]`)!
  async function search(label: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    library = { downloads: [], history: [{ id: 'visit', title: 'Example page', url: 'https://example.com/page', visitedAt: Date.now(), sessionId: null, workspaceId: null }], downloadDirectory: 'F:/Downloads' }
    settings.mockReset(); browserBridgeMock.listeners.clear()
    browserBridgeMock.request.mockReset().mockImplementation(async (method: string, input: HbsBrowserLibraryRequest) => {
      if (method === 'extensions') return { extensions: [] }
      if (method === 'createTab') return { activeTabId: 'new-tab' }
      if (method === 'open') return {}
      if (input.action === 'clear-history') library.history = []
      if (input.action === 'download') {
        const row = library.downloads.find((r) => r.id === input.id)!
        if (input.operation === 'pause') row.paused = true
        if (input.operation === 'resume') row.paused = false
        if (input.operation === 'cancel') { row.state = 'cancelled'; row.canResume = false }
        if (input.operation === 'remove') library.downloads = library.downloads.filter((r) => r.id !== input.id)
      }
      return structuredClone(library)
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<BrowserToolbarMenus values={{}} mode="browse" disabled={false} busy={false} close={() => {}} extra={null} openSettings={settings} visible />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    expect(browserBridgeMock.listeners.size).toBe(0)
    container.remove()
    vi.unstubAllGlobals()
  })

  it('shows the DevTools command only when the embedded surface supplies a development action', async () => {
    const open = vi.fn()
    const render = (onOpenDevTools?: () => void) => act(async () => {
      root.render(<BrowserToolbarMenus values={{moreOpen:true}} mode="browse" disabled={false} busy={false} close={() => {}} extra={null} openSettings={settings} visible onOpenDevTools={onOpenDevTools} />)
    })
    await render()
    expect(container.textContent).not.toContain('Chrome DevTools')
    await render(open)
    const entry = [...container.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find(button => button.textContent?.includes('Chrome DevTools'))
    expect(entry).toBeTruthy()
    await act(async () => entry!.click())
    expect(open).toHaveBeenCalledOnce()
  })

  const update = () => act(async () => { browserBridgeMock.listeners.forEach((listener) => listener({ type: 'library' })) })

  it('opens searchable history at its toolbar icon and reopens a result without visiting settings', async () => {
    await act(async () => button('历史记录').click())
    expect(dialog('历史记录').textContent).toContain('今天')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('搜索浏览历史')
    await search('搜索浏览历史', 'missing')
    expect(dialog('历史记录').textContent).toContain('没有匹配的记录')
    await search('搜索浏览历史', 'example.com')
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-browser-history-link')!.click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('createTab', { url: 'https://example.com/page' })
    expect(dialog('历史记录')).toBeNull()
    expect(settings).not.toHaveBeenCalled()
  })

  it('shows the consequence before clearing history and leaves records when cancelled', async () => {
    await act(async () => button('历史记录').click())
    await act(async () => button('清空浏览历史').click())
    expect(dialog('历史记录').querySelector('[role=alertdialog]')?.textContent).toContain('此操作无法撤销')
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '取消')!.click())
    expect(browserBridgeMock.request).not.toHaveBeenCalledWith('library', { action: 'clear-history' })
    expect(container.textContent).toContain('Example page')
    await act(async () => button('清空浏览历史').click())
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '清空记录')!.click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'clear-history' })
    expect(dialog('历史记录').textContent).toContain('暂无浏览历史')
  })

  it('updates the toolbar progress while closed, and controls an active download from its row', async () => {
    library.downloads = [download('active', 'in_progress')]
    await update()
    expect(button('下载').querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('25')
    library.downloads[0].receivedBytes = 50
    await update()
    expect(button('下载').querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50')
    await act(async () => button('下载').click())
    expect(dialog('下载').textContent).not.toContain('%')
    expect(dialog('下载').querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50')
    await act(async () => button('暂停下载 active.zip').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'download', id: 'active', operation: 'pause' })
    expect(button('继续下载 active.zip')).toBeTruthy()
    await act(async () => button('继续下载 active.zip').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'download', id: 'active', operation: 'resume' })
    await act(async () => button('取消下载 active.zip').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'download', id: 'active', operation: 'cancel' })
    expect(container.querySelector('[role=progressbar]')).toBeNull()
  })

  it('keeps completed rows free of percentage progress and delegates file actions to Host', async () => {
    library.downloads = Array.from({ length: 8 }, (_, index) => download(`archive-${index}`))
    await update()
    await act(async () => button('下载').click())
    expect(dialog('下载').querySelectorAll('.hbs-browser-download-row')).toHaveLength(8)
    expect(container.querySelector('[role=progressbar]')).toBeNull()
    expect(dialog('下载').textContent).not.toContain('%')
    await search('搜索下载记录', 'archive-7')
    expect(dialog('下载').querySelectorAll('.hbs-browser-download-row')).toHaveLength(1)
    await act(async () => button('打开文件 archive-7.zip').click())
    await act(async () => button('所在文件夹 archive-7.zip').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'download', id: 'archive-7', operation: 'open' })
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'download', id: 'archive-7', operation: 'show' })
    expect(button('移除记录 archive-7.zip').title).toContain('保留文件')
    await act(async () => button('移除记录 archive-7.zip').click())
    expect(dialog('下载').textContent).toContain('没有匹配的记录')
    await act(async () => button('打开下载文件夹').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'open-directory' })
    await act(async () => button('下载设置').click())
    expect(settings).toHaveBeenCalledOnce()
  })

  it('shows indeterminate activity when the native response has no total size, then retires it on completion', async () => {
    library.downloads = [{ ...download('unknown', 'in_progress'), totalBytes: null }]
    await update()
    expect(button('下载').querySelector('[role=progressbar]')?.hasAttribute('aria-valuenow')).toBe(false)
    library.downloads = [download('unknown')]
    await update()
    expect(button('下载').querySelector('[role=progressbar]')).toBeNull()
    await act(async () => button('历史记录').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.activeElement).toBe(button('历史记录'))
    expect(dialog('历史记录')).toBeNull()
  })

  it('reopens a local history entry through the existing Host file permission check', async () => {
    library.history[0].url = 'file:///F:/documents/report.html'
    await update()
    await act(async () => button('历史记录').click())
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-browser-history-link')!.click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('createTab', {})
    expect(browserBridgeMock.request).toHaveBeenCalledWith('open', { tabId: 'new-tab', url: 'file:///F:/documents/report.html' })
  })

  it('skips history payload while closed and progressively renders large histories while searching all rows', async () => {
    browserBridgeMock.request.mockClear()
    await update()
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'list', includeHistory: false })

    library.history = Array.from({ length: 150 }, (_, index) => ({
      id: `visit-${index}`, title: index === 145 ? 'Deep Archive Match' : `Page ${index}`,
      url: `https://example.com/${index}`, visitedAt: Date.now() - index * 1000, sessionId: null, workspaceId: null,
    }))
    browserBridgeMock.request.mockClear()
    await act(async () => button('历史记录').click())
    expect(browserBridgeMock.request).toHaveBeenCalledWith('library', { action: 'list' })
    expect(dialog('历史记录').querySelectorAll('.hbs-browser-history-row')).toHaveLength(120)
    expect(dialog('历史记录').textContent).toContain('显示更多（还有 30 条）')

    await search('搜索浏览历史', 'Deep Archive Match')
    expect(dialog('历史记录').querySelectorAll('.hbs-browser-history-row')).toHaveLength(1)
    expect(dialog('历史记录').textContent).toContain('Deep Archive Match')
  })
})

describe('WorkbenchBrowserSurface menus, address bar, and review locale', () => {
  let root: Root
  let container: HTMLDivElement

  function render(values: Partial<WorkbenchSurfaceTemplateValues>) {
    return act(async () => root.render(
      <I18nProvider>
        <div data-browser-surface="1">
          <WorkbenchSurfaceTemplate
            values={{ isWeb: true, webWide: true, ...values } as WorkbenchSurfaceTemplateValues}
            slots={{ BrowserTools: <BrowserToolbarMenus values={values} mode="browse" disabled={false} busy={false} close={() => {}} extra={null} openSettings={() => {}} visible /> }}
          />
        </div>
      </I18nProvider>,
    ))
  }
  const inRegion = (node: Element | null | undefined) => Boolean(node?.closest(BROWSER_MENU_REGION))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    browserBridgeMock.listeners.clear()
    browserBridgeMock.attachReference.mockReset().mockResolvedValue(null)
    browserBridgeMock.request.mockReset().mockImplementation(async (method: string) =>
      method === 'extensions' ? { extensions: [] } : { downloads: [], history: [], downloadDirectory: 'Downloads' },
    )
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {} } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('shows the launch menu only when preview services are available', async () => {
    const run = vi.fn()
    await render({ webIsEmpty: true, moreOpen: true, devServers: [] })
    expect(container.textContent).not.toContain('启动开发服务器')

    const values = { webIsEmpty: true, devServers: [{ name: '前端预览', run }] }
    await render(values)
    expect(container.textContent).toContain('输入网址开始浏览')
    expect(container.textContent).not.toContain('前端预览')
    expect(container.textContent).not.toContain('启动开发服务器后自动在此预览')

    await render({ ...values, moreOpen: true, subIsDev: true })
    expect(container.textContent).toContain('启动开发服务器')
    const script = [...container.querySelectorAll<HTMLButtonElement>('[data-web-pop="more"] [role="menuitem"]')].find((b) => b.textContent === '前端预览')!
    expect(script).toBeDefined()
    await act(async () => script.click())
    expect(run).toHaveBeenCalledOnce()
  })

  it('places the default browser action last and disables it without a navigable page', async () => {
    const open = vi.fn()
    await render({ canOpenDefaultBrowser: true, openDefaultBrowser: open })
    const btn = container.querySelector<HTMLButtonElement>('[aria-label="用默认浏览器打开"]')!
    expect(btn.parentElement?.lastElementChild).toBe(btn)
    await act(async () => btn.click())
    expect(open).toHaveBeenCalledOnce()
    await render({ canOpenDefaultBrowser: false, openDefaultBrowser: open })
    expect(btn.disabled).toBe(true)
    await act(async () => btn.click())
    expect(open).toHaveBeenCalledOnce()
  })

  it('syncs back/forward disabled states and exposes a narrow-toolbar forward fallback in the more menu', async () => {
    const back = vi.fn()
    const forward = vi.fn()
    await render({ webBack: back, webForward: forward, webBackDisabled: true, webForwardDisabled: false, webWide: true })
    const backBtn = container.querySelector<HTMLButtonElement>('[aria-label="后退"]')!
    const forwardBtn = container.querySelector<HTMLButtonElement>('[aria-label="前进"]')!
    expect(backBtn.disabled).toBe(true)
    expect(forwardBtn.disabled).toBe(false)
    expect(forwardBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    await act(async () => forwardBtn.click())
    expect(forward).toHaveBeenCalledOnce()

    await render({ webBack: back, webForward: forward, webBackDisabled: false, webForwardDisabled: false, webWide: false, moreOpen: true })
    expect(container.querySelector('[data-browser-surface="1"] > div button[aria-label="前进"]')).toBeNull()
    const narrowForward = [...container.querySelectorAll<HTMLButtonElement>('[data-web-pop="more"] [role="menuitem"]')].find((b) => b.textContent === '前进')!
    expect(narrowForward).toBeDefined()
    expect(narrowForward.disabled).toBe(false)
    await act(async () => narrowForward.click())
    expect(forward).toHaveBeenCalledTimes(2)
  })

  it('covers the toggle and its popover only while a menu is open', async () => {
    await render({ webHasPage: true, moreOpen: true, vpOpen: true, vpName: '自适应', vps: [{ name: '桌面 1280' }, { name: '手机 375×812' }] })
    const region = container.querySelectorAll(BROWSER_MENU_REGION)
    expect(region).toHaveLength(1)
    const item = [...container.querySelectorAll('button')].find((b) => b.textContent === '桌面 1280')
    expect(inRegion(item)).toBe(true)
    expect(inRegion(region[0]!.querySelector('button'))).toBe(true)
    const page = container.querySelector('[data-browser-viewport]')
    expect(page).not.toBeNull()
    expect(inRegion(page)).toBe(false)

    await render({ vpOpen: false, vpName: '自适应' })
    expect(container.querySelectorAll(BROWSER_MENU_REGION)).toHaveLength(0)
  })

  it('opens page modes only on click and supports keyboard selection', async () => {
    const inspect = vi.fn()
    await render({ mInspect: { click: inspect } })
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="网页操作"]')!
    await act(async () => toggle.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => toggle.click())
    const inspectButton = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((b) => b.textContent === '检查')!
    expect(inspectButton).toBeTruthy()
    expect([...container.querySelectorAll('[data-web-pop="actions"] [role^="menuitem"]')].map((b) => b.textContent)).toEqual(['浏览', '检查', '批注'])
    await act(async () => inspectButton.click())
    expect(inspect).toHaveBeenCalledOnce()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('浏览')
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('检查')
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('selects the entire URL on the first click and allows normal caret placement on subsequent clicks', async () => {
    const url = 'https://www.reddit.com/'
    await render({ webAddr: url, webAddressInput: () => {} })
    const input = container.querySelector<HTMLInputElement>('[aria-label="网址"]')!
    expect(input.getAttribute('spellcheck')).toBe('false')
    expect(input.getAttribute('autocorrect')).toBe('off')
    expect(input.getAttribute('autocapitalize')).toBe('none')

    await act(async () => {
      input.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
      input.focus()
      input.setSelectionRange(22, 22)
      const release = new MouseEvent('mouseup', { button: 0, bubbles: true, cancelable: true })
      input.dispatchEvent(release)
      expect(release.defaultPrevented).toBe(true)
    })
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(url.length)

    await act(async () => {
      input.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
      input.setSelectionRange(12, 12)
      const secondRelease = new MouseEvent('mouseup', { button: 0, bubbles: true, cancelable: true })
      input.dispatchEvent(secondRelease)
      expect(secondRelease.defaultPrevented).toBe(false)
    })
    expect(input.selectionStart).toBe(12)
    expect(input.selectionEnd).toBe(12)

    await act(async () => { input.scrollLeft = 48; input.blur() })
    expect(input.scrollLeft).toBe(0)
    await act(async () => {
      input.focus()
      input.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
      const refocusRelease = new MouseEvent('mouseup', { button: 0, bubbles: true, cancelable: true })
      input.dispatchEvent(refocusRelease)
      expect(refocusRelease.defaultPrevented).toBe(true)
    })
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(url.length)
  })

  it('preserves dragged substring selections and selects all when clicking address bar padding', async () => {
    const url = 'https://www.reddit.com/'
    await render({ webAddr: url, webAddressInput: () => {} })
    const input = container.querySelector<HTMLInputElement>('[aria-label="网址"]')!
    const bar = container.querySelector<HTMLDivElement>('[data-browser-address]')!

    await act(async () => {
      input.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
      input.focus()
      input.setSelectionRange(8, 22)
      const dragRelease = new MouseEvent('mouseup', { button: 0, bubbles: true, cancelable: true })
      input.dispatchEvent(dragRelease)
      expect(dragRelease.defaultPrevented).toBe(false)
    })
    expect(input.selectionStart).toBe(8)
    expect(input.selectionEnd).toBe(22)

    await act(async () => { input.blur() })
    await act(async () => {
      const barPress = new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true })
      bar.dispatchEvent(barPress)
      expect(barPress.defaultPrevented).toBe(true)
    })
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(url.length)
  })

  it('translates the browser capture notice without resubscribing or inserting the original quote again', async () => {
    const emptyReview: BrowserReviewState = { tabId: 'tab-a', revision: 0, mode: 'browse', capture: null, annotations: [], selectedAnnotationId: null, error: null }
    const browser: BrowserWorkbenchState = { enabled: true, tabs: [], activeTabId: 'tab-a', revision: 0, active: true, loading: false, visible: true, zoomFactor: 1, sessionId: null, workspaceId: null, url: 'https://example.test', title: '用户页面', canGoBack: false, canGoForward: false, lastError: null, updatedAt: 1 }
    browserBridgeMock.request.mockImplementation(async (method: string) => (method === 'getReview' ? emptyReview : null))
    function LocaleControl() {
      const { setLocalePreference } = useI18n()
      return <button onClick={() => void setLocalePreference('en-US')}>English</button>
    }
    function ReviewSubject() {
      const review = useWorkbenchBrowserReview(browser, true, true)
      return <output>{review.notice}</output>
    }
    function ReviewHarness() {
      const { locale } = useI18n()
      return <BrowserEnvironmentProvider value={{ language: locale, sessionId: null, workspaceId: null, workspacePath: null, nativeVisible: true, fileIconMode: 'color' }}><ReviewSubject /></BrowserEnvironmentProvider>
    }

    await act(async () => root.render(<I18nProvider><LocaleControl /><ReviewHarness /></I18nProvider>))
    const reviewEvent: BrowserReviewState = { ...emptyReview, revision: 1, capture: { id: 'capture-a', tabId: 'tab-a', source: { kind: 'web', url: 'https://example.test', title: '用户页面' }, kind: 'selection', text: '用户原文\r\n  保留缩进', purpose: 'reference' } }
    await act(async () => { browserBridgeMock.listeners.forEach((listener) => listener({ type: 'review', value: reviewEvent })) })
    expect(container.querySelector('output')?.textContent).toBe('已加入会话上下文')
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'English')!.click())
    expect(container.querySelector('output')?.textContent).toBe('Added to the conversation context')
    expect(browserBridgeMock.attachReference).toHaveBeenCalledExactlyOnceWith({ tabId: 'tab-a', captureId: 'capture-a' })
    expect(browserBridgeMock.request.mock.calls.filter(([m]) => m === 'getReview')).toHaveLength(1)
  })
})

describe('WorkbenchImageCanvasSurface', () => {
  const sessionId = 'session-canvas-1'
  const workspacePath = 'E:/CanvasWorkspace'
  let container: HTMLDivElement
  let root: Root

  const makeImageCall = (id: string, fileName: string, title: string) => ({
    id, name: GENERATE_IMAGE_TOOL_NAME, status: 'completed' as const,
    arguments: { aspectRatio: '3:4', title, prompt: `Generate ${title}` },
    result: JSON.stringify({
      ok: true, toolName: GENERATE_IMAGE_TOOL_NAME,
      data: {
        type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1,
        artifact: { id: `art-${id}`, kind: 'image', path: `${workspacePath}/generated-images/${fileName}`, name: title, workspacePath, byteLength: 32_768 },
      },
    }),
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    resetImageCanvasStateForTests()
    canvasMocks.readFile.mockReset().mockImplementation(async (_folder: string, relativePath: string) => ({
      previewUrl: `data:image/png;base64,AA==#${relativePath}`, mimeType: 'image/png',
    }))
    canvasMocks.captureAttachment.mockReset().mockImplementation(async (source: { relativePath: string }) => ({
      type: 'image', name: source.relativePath.split('/').pop() ?? 'img.png', mimeType: 'image/png', content: 'AA==', source,
    }))
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      setLocalePreference: async () => {},
      readWorkspaceFile: canvasMocks.readFile,
      captureChatFileAttachment: canvasMocks.captureAttachment,
    })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: sessionId,
      sessions: [{ id: sessionId, title: '生成三角色六张图片', workspacePath } as never],
      workspaces: [{ id: 'ws-1', name: 'CanvasWorkspace', path: workspacePath, kind: 'main', branch: 'main' }],
      sessionWorktrees: {},
      messages: [
        { id: 'u-1', role: 'user', content: '生成三张图', timestamp: 1_764_000_000_000 },
        {
          id: 'a-1', role: 'assistant', content: '已完成', timestamp: 1_764_000_010_000, isComplete: true,
          toolCalls: [
            makeImageCall('call-1', '01-su.png', '苏婉凝·竹庭倚栏'),
            makeImageCall('call-2', '02-shen.png', '沈霜华·书阁捧卷'),
            makeImageCall('call-3', '03-gu.png', '顾清寒·云山佩剑'),
          ],
        },
      ],
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetWorkspaceImagePreviewCacheForTests()
    resetImageCanvasStateForTests()
    useWorkbenchStore.setState({ ...initialState })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderSurface(node: ReactNode) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <PrototypeUiProvider>
            <WorkbenchFileActionsProvider>{node}</WorkbenchFileActionsProvider>
          </PrototypeUiProvider>
        </I18nProvider>,
      )
    })
  }

  async function click(element: Element | null) {
    expect(element).not.toBeNull()
    await act(async () => { (element as HTMLElement).click() })
    await act(async () => { await Promise.resolve() })
  }

  it('does no image collection while parked and reads the latest messages immediately on reveal', async () => {
    const collect = vi.spyOn(canvasState, 'collectSessionImageBatches')
    const surface = (visible: boolean) => <WorkbenchImageCanvasSurface visible={visible} expanded={false} sessionId={sessionId} workspaceRoot={workspacePath} />
    await renderSurface(surface(false))
    await act(async () => useWorkbenchStore.setState({ messages: [...useWorkbenchStore.getState().messages] }))
    expect(collect).not.toHaveBeenCalled()
    await renderSurface(surface(true))
    expect(collect.mock.lastCall?.[0].messages).toBe(useWorkbenchStore.getState().messages)
    await renderSurface(surface(false))
    collect.mockClear()
    await act(async () => useWorkbenchStore.setState({ messages: [] }))
    expect(collect).not.toHaveBeenCalled()
    await renderSurface(surface(true))
    expect(collect.mock.lastCall?.[0].messages).toBe(useWorkbenchStore.getState().messages)
  })

  it('reads each visible preview once across staggered responses and bounds original decodes on a 138-card overview', async () => {
    type ObserveCards = (entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) => void
    const callbacks: ObserveCards[] = []
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: ObserveCards) { callbacks.push(callback) }
      observe() {}
      disconnect() {}
    })
    const cards = () => Array.from(container.querySelectorAll<HTMLElement>('[data-hbs-canvas-card]'))
    const present = async (visibleCards: HTMLElement[]) => {
      const entries = cards().map((target) => ({ target, isIntersecting: visibleCards.includes(target) }))
      await act(async () => callbacks.at(-1)!(entries))
    }
    const pending: Array<() => void> = []
    canvasMocks.readFile.mockImplementation(() => new Promise((resolve) => {
      pending.push(() => resolve({ previewUrl: 'hbs-media://preview/11111111-1111-4111-8111-111111111111' }))
    }))
    useWorkbenchStore.setState({ messages: [{
      role: 'assistant', id: 'board', content: '', timestamp: 1, isComplete: true,
      toolCalls: Array.from({ length: 138 }, (_, i) => makeImageCall(`call-${i}`, `image-${i}.png`, `image ${i}`)),
    }] })
    await renderSurface(<WorkbenchImageCanvasSurface visible expanded={false} sessionId={sessionId} workspaceRoot={workspacePath} />)
    expect(cards()).toHaveLength(138)
    await present(cards())
    expect(canvasMocks.readFile).toHaveBeenCalledTimes(12)
    for (const done of pending.splice(0)) {
      await act(async () => done())
      expect(canvasMocks.readFile).toHaveBeenCalledTimes(12)
    }
    expect(container.querySelectorAll('.hbs-img-canvas-card img')).toHaveLength(12)
    await present([cards()[30]!])
    expect(canvasMocks.readFile).toHaveBeenCalledTimes(13)
    await act(async () => pending[0]!())
    expect(cards()[30]!.querySelector('img')).not.toBeNull()
    expect(container.querySelectorAll('.hbs-img-canvas-card img')).toHaveLength(1)
  })

  it('aggregates session images on the 2D board and syncs single & multi-select items to the composer draft', async () => {
    const insertions: ComposerInsertion[] = []
    const release = receiveComposerInsertions((ins) => insertions.push(ins), { scope: 'main', sessionId })
    try {
      await renderSurface(<WorkbenchImageCanvasSurface visible expanded={false} sessionId={sessionId} workspaceRoot={workspacePath} />)
      const cards = container.querySelectorAll<HTMLButtonElement>('[data-hbs-canvas-card]')
      expect(cards).toHaveLength(3)

      await click(cards[0]!)
      expect(getImageCanvasState().selectedKeys).toHaveLength(1)
      expect(insertions.at(-1)).toEqual(expect.objectContaining({
        kind: 'canvas-selection',
        attachments: [expect.objectContaining({ name: '01-su.png' })],
      }))

      const multiBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('多选')) ?? null
      await click(multiBtn)
      expect(multiBtn?.getAttribute('aria-pressed')).toBe('true')

      await click(cards[2]!)
      expect(getImageCanvasState().selectedKeys).toHaveLength(2)
      expect(container.querySelectorAll('.hbs-img-canvas-card__check')).toHaveLength(2)
      expect(insertions.at(-1)).toEqual(expect.objectContaining({
        kind: 'canvas-selection',
        attachments: [expect.objectContaining({ name: '01-su.png' }), expect.objectContaining({ name: '03-gu.png' })],
      }))
    } finally {
      release()
    }
  })

  it('switches into Focus View with backdrop toggles, remove-background & AI resize actions, and renders 3-state PiP mini-chat when expanded', async () => {
    const insertions: ComposerInsertion[] = []
    const release = receiveComposerInsertions((ins) => insertions.push(ins), { scope: 'main', sessionId })
    const dummyComposerOptions = { onCommand: vi.fn(), onOpenPermissions: vi.fn(), onOpenLedger: vi.fn(), onOpenSource: vi.fn() }
    try {
      await act(async () => { setImageCanvasViewMode('focus') })
      await renderSurface(<WorkbenchImageCanvasSurface visible expanded sessionId={sessionId} workspaceRoot={workspacePath} composerOptions={dummyComposerOptions} />)

      const darkBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '深') ?? null
      await click(darkBtn)
      expect(container.querySelector('.hbs-img-canvas-focus--dark')).not.toBeNull()

      const removeBgBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '移除背景') ?? null
      await click(removeBgBtn)
      expect(insertions).toContainEqual(expect.objectContaining({ kind: 'quote', quote: expect.objectContaining({ text: '移除背景 · 透明通道 (PNG)' }) }))

      const resizeTrigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '调整大小') ?? null
      await click(resizeTrigger)
      const ratio16x9 = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('16:9')) ?? null
      await click(ratio16x9)
      expect(insertions).toContainEqual(expect.objectContaining({ kind: 'quote', quote: expect.objectContaining({ text: '调整画幅 · 16:9' }) }))

      expect(container.querySelector('[data-hbs-canvas-pip="compact"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="mock-pip-composer"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="mock-pip-messages"]')).toBeNull()

      await click(container.querySelector<HTMLButtonElement>('.hbs-img-canvas-pip__title-btn'))
      expect(container.querySelector('[data-hbs-canvas-pip="expanded"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="mock-pip-messages"]')).not.toBeNull()

      await click(container.querySelector<HTMLButtonElement>('.hbs-img-canvas-pip__min-btn'))
      expect(container.querySelector('[data-hbs-canvas-pip="minimized"]')).not.toBeNull()

      await click(container.querySelector<HTMLButtonElement>('.hbs-img-canvas-pip-orb'))
      expect(container.querySelector('[data-hbs-canvas-pip="compact"]')).not.toBeNull()
    } finally {
      release()
    }
  })

  it('keeps pin comment popovers stage-local without scrolling docked canvas panes and preserves interactive pin badges after save', async () => {
    class MockImage {
      naturalWidth = 800; naturalHeight = 1200; complete = true
      onload: (() => void) | null = null; onerror: (() => void) | null = null
      set src(_val: string) { setTimeout(() => this.onload?.(), 0) }
    }
    vi.stubGlobal('Image', MockImage)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    const canvasCtx = new Proxy({}, {
      get: (_target, key) => key === 'measureText' ? () => ({ width: 10 }) : key === 'getImageData' ? () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }) : () => undefined,
      set: () => true,
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => canvasCtx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/png;base64,QUJD')
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 860 })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect(this: HTMLElement) {
      if (this.classList?.contains('hbs-img-canvas-focus')) return { left: 600, top: 60, right: 1240, bottom: 860, width: 640, height: 800, x: 600, y: 60, toJSON: () => ({}) } as DOMRect
      if (this.classList?.contains('hbs-media-lightbox__canvas-wrap') || this.classList?.contains('hbs-media-lightbox__canvas')) {
        return { left: 760, top: 160, right: 1080, bottom: 640, width: 320, height: 480, x: 760, y: 160, toJSON: () => ({}) } as DOMRect
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')

    await act(async () => { setImageCanvasViewMode('focus') })
    await renderSurface(<WorkbenchImageCanvasSurface visible expanded={false} sessionId={sessionId} workspaceRoot={workspacePath} />)

    const addCommentBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('添加评论')) ?? null
    await click(addCommentBtn)

    let stageCanvas: HTMLCanvasElement | null = null
    for (let i = 0; i < 40; i += 1) {
      stageCanvas = container.querySelector<HTMLCanvasElement>('canvas.hbs-media-lightbox__canvas')
      if (stageCanvas) break
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    }
    expect(stageCanvas).not.toBeNull()

    await act(async () => {
      stageCanvas!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 996, clientY: 515 }))
      document.dispatchEvent(new MouseEvent('mouseup', { clientX: 996, clientY: 515 }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })

    const pinPopover = container.querySelector<HTMLElement>('[data-screen-label="图片钉评论"]')
    expect(pinPopover).not.toBeNull()
    expect(pinPopover!.style.position).toBe('absolute')
    const popLeft = Number.parseInt(pinPopover!.style.left, 10)
    const popWidth = Number.parseInt(pinPopover!.style.width, 10)
    expect(popLeft).toBeGreaterThanOrEqual(12)
    expect(popLeft + popWidth).toBeLessThanOrEqual(640 - 12)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })

    const pinInput = pinPopover!.querySelector<HTMLInputElement>('input[aria-label="添加批注"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pinInput, '袖口细节调整')
      pinInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { pinInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="保存"]'))

    const focusPinBtn = container.querySelector<HTMLButtonElement>('.hbs-img-canvas-focus__frame button.hbs-stage-pin[data-pin-number="1"]')
    expect(focusPinBtn).not.toBeNull()
    expect(focusPinBtn?.getAttribute('aria-label')).toContain('袖口细节调整')
  })

  it('computes accurate nine-grid spatial anchor bounds for brush erase strokes', () => {
    const summary = computeEraseStrokesBounds([{ points: [[800, 900], [920, 960]], radius: 20 }], 1000, 1000)
    expect(summary).not.toBeNull()
    expect(summary?.regionLabel).toBe('右下')
    expect(summary?.anchorText).toBe('擦除选区 · 右下 · x 78%–94%, y 88%–98%')
  })

  it('never calls scrollIntoView on board card clicks or arrow navigation, and pans locally when keyboard target is off-viewport', async () => {
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    try {
      await renderSurface(<WorkbenchImageCanvasSurface visible expanded={false} sessionId={sessionId} workspaceRoot={workspacePath} />)
      const viewport = container.querySelector<HTMLDivElement>('.hbs-img-canvas-board')!
      const plane = container.querySelector<HTMLDivElement>('.hbs-img-canvas-board__plane')!
      const cards = [...container.querySelectorAll<HTMLButtonElement>('[data-hbs-canvas-card]')]
      expect(cards).toHaveLength(3)

      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400)
      cards[0]!.getBoundingClientRect = () => new DOMRect(40, 80, 160, 200)
      cards[1]!.getBoundingClientRect = () => new DOMRect(420, 80, 160, 200)
      cards[2]!.getBoundingClientRect = () => new DOMRect(620, 80, 160, 200)

      const cardMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { cards[0]!.dispatchEvent(cardMouseDown); cards[0]!.click() })
      expect(cardMouseDown.defaultPrevented).toBe(true)

      await act(async () => { cards[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(cards[1])
      expect(plane.style.transform).toContain('translate3d(-204px, 0px, 0)')
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })
})

// SPDX-License-Identifier: MPL-2.0
import { act, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { usePrototypeWorkbench } from './usePrototypeWorkbench'
import { useWorkbenchPanelSession } from './useWorkbenchPanelSession'
import { WorkbenchFileActionsProvider } from './WorkbenchFileActions'
import { fitWorkbenchFloatingBounds, fitWorkbenchLayout } from './workbenchLayout'
import { readWorkbenchWidthIntents, resolveDefaultWorkbenchDockWidth, writeWorkbenchWidthIntent } from './workbenchLayoutPreferences'

const lifetime = vi.hoisted(() => ({ mounted: 0, unmounted: 0 }))
const visibility = vi.hoisted(() => ({ files: vi.fn(), diff: vi.fn() }))
const diffModel = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
const filesModel = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
const taskModel = vi.hoisted(() => ({ tasks: [] as RuntimeTaskCenterTask[], onToggle: vi.fn(), onRemove: vi.fn() }))

vi.mock('./WorkbenchSessionSurface', () => ({
  WorkbenchSessionSurface: ({ visible }: { visible: boolean }) => {
    useEffect(() => { lifetime.mounted += 1; return () => { lifetime.unmounted += 1 } }, [])
    return <textarea aria-label="侧边会话草稿" data-visible={String(visible)} defaultValue="" />
  },
}))
vi.mock('./useWorkbenchFilesModel', () => ({
  useWorkbenchFilesModel: (options: unknown) => {
    visibility.files(options)
    return {
      controller: { activeWorkspace: null, handleBeforeWorkspaceChange: vi.fn().mockResolvedValue(true), handleConnectWorkspace: vi.fn().mockResolvedValue(undefined) },
      values: filesModel.values, treeValues: () => ({}), office: { data: null }, annotations: {},
      workspacePath: '', markdownContent: '', treeContextMenu: vi.fn(), captureSelection: vi.fn(), startNewFile: vi.fn(),
    }
  },
}))
vi.mock('./WorkbenchFileOverlays', () => ({ WorkbenchFileOverlays: () => null }))
vi.mock('./useWorkbenchGitModel', () => ({
  useWorkbenchGitModel: (options: unknown) => {
    visibility.diff(options)
    return { appContext: {}, values: diffModel.values, review: { snapshot: { files: [] }, error: null, notice: null }, diffCount: 2, filePickerOpen: false, fileMenu: null, openGitPopover: vi.fn(), gitPopover: null }
  },
}))
vi.mock('@/features/chat/turn-control/useChatRuntimeTaskController', () => ({
  useChatRuntimeTaskController: () => ({
    runtimeTaskCenterPanelTasks: taskModel.tasks, runtimeTaskCenterOutputStateByTaskKey: {},
    handleRuntimeTaskCenterToggleTask: taskModel.onToggle, loadRuntimeTaskCenterOutput: vi.fn(),
    cancelProviderNeutralTask: vi.fn(), clearProviderNeutralTaskHistory: vi.fn(), removeProviderNeutralTaskHistory: taskModel.onRemove,
  }),
}))
vi.mock('@/features/extensions/PackagedWorkbenchSurface', async () => {
  const { WorkbenchPanelDiffRow } = await import('../../../../plugins/diff/src/templates/CompactDiffTemplate')
  const { DiffEnvironmentProvider } = await import('../../../../plugins/diff/src/environment')
  return {
    PackagedWorkbenchSurface: ({ moduleId, visible }: { moduleId: string; visible: boolean }) => (
      <div data-packaged-module={moduleId} data-visible={String(visible)}>
        {moduleId === 'diff' && (
          <DiffEnvironmentProvider value={{ context: {}, language: 'zh-CN', theme: 'light', fileIconMode: 'color', action: async () => {}, client: { request: async () => { throw new Error('No Git call in layout fixture') } } }}>
            <WorkbenchPanelDiffRow values={diffModel.values} />
          </DiffEnvironmentProvider>
        )}
      </div>
    ),
  }
})

describe('usePrototypeWorkbench placement and lifetime', () => {
  let root: Root
  let container: HTMLDivElement
  const composerOptions = { onCommand: vi.fn(), onOpenPermissions: vi.fn(), onOpenLedger: vi.fn(), onOpenSource: vi.fn() }

  function Harness() {
    const navigate = useNavigate()
    const location = useLocation()
    const [sidebarWidth, setSidebarWidth] = useState(252)
    const workbench = usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, onQuickOpen: vi.fn(), composerOptions })
    return (
      <>
        <button type="button" onClick={workbench.floatPanel}>浮动</button>
        <button type="button" onClick={workbench.returnToPanel}>收回</button>
        <button type="button" onClick={workbench.goChat}>Chat 键</button>
        <button type="button" onClick={workbench.taskActivity?.onOpen}>任务入口</button>
        <button type="button" onClick={() => navigate('/settings')}>设置页</button>
        <button type="button" onClick={() => navigate('/diff')}>变更页</button>
        <output data-path>{location.pathname}</output>
        <output data-visible-session>{workbench.visibleSessionId}</output>
        {workbench.sidebar}{workbench.dock}{workbench.expanded}{workbench.floating}
      </>
    )
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.clear()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('workbench', { ...window.workbench, getLocalePreference: async () => 'zh-CN' })
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
    lifetime.mounted = 0; lifetime.unmounted = 0
    visibility.files.mockClear(); visibility.diff.mockClear(); diffModel.values = {}; filesModel.values = {}
    taskModel.tasks = []; taskModel.onToggle.mockClear(); taskModel.onRemove.mockClear()
    useWorkbenchStore.setState(initialState)
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<MemoryRouter><I18nProvider><NativeSurfaceVisibilityProvider visible><PrototypeUiProvider><WorkbenchFileActionsProvider><Harness /></WorkbenchFileActionsProvider></PrototypeUiProvider></NativeSurfaceVisibilityProvider></I18nProvider></MemoryRouter>))
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  async function click(label: string) {
    const element = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.getAttribute('aria-label') === label || button.textContent === label)
    expect(element, label).toBeDefined()
    await act(async () => { element!.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    await act(async () => vi.dynamicImportSettled())
  }
  const exits = () => [...container.querySelectorAll('button')].filter((button) => button.getAttribute('aria-label') === '收回工作面板')
  const rowButtons = (label: string) => [...(container.querySelector(`[data-screen-label="${label}"]`)?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label') ?? b.textContent)
  const codeRowStyle = () => {
    const row = container.querySelector<HTMLElement>('[data-code-num]')?.firstElementChild as HTMLElement | null
    const gutter = row?.firstElementChild as HTMLElement | null
    const code = row?.lastElementChild?.lastElementChild as HTMLElement | null
    return [row?.style.minHeight, row?.style.minWidth, gutter?.style.width, gutter?.style.paddingRight, gutter?.style.fontSize, gutter?.style.lineHeight, gutter?.style.position,
      code?.style.fontSize, code?.style.lineHeight, code?.style.whiteSpace, code?.style.paddingLeft, code?.style.paddingRight]
  }
  const headerRows = () => {
    const bar = container.querySelector<HTMLElement>('[data-screen-label="面板 tab 栏"]')
    const row = container.querySelector<HTMLElement>('[data-screen-label="工作面 文件行"], [data-screen-label="工作面 变更行"]')
    return [bar?.style.height, row?.style.height]
  }
  async function openSession() {
    await act(async () => { useWorkbenchStore.getState().openWorkbenchSurface('session'); await new Promise((resolve) => setTimeout(resolve, 0)) })
    await act(async () => vi.dynamicImportSettled())
  }
  const conversations = () => [
    { id: 'main-1', title: '主会话', createdAt: 1, updatedAt: 2, messageCount: 1 },
    { id: 'side-1', title: '侧边会话', createdAt: 1, updatedAt: 3, messageCount: 1, parentSessionId: 'main-1' },
  ]
  const settle = async () => {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
      expect(useWorkbenchStore.getState().toasts.length + (useWorkbenchStore.getState().workbenchPanel.tabs.includes('session') ? 0 : 1)).toBeGreaterThan(0)
    })
  }

  it.each(['设置页', '变更页'])('keeps the docked help tab mounted beside %s and expands the selected article', async (page) => {
    const path = 'zh-CN/参考/斜杠命令.md'
    Object.assign(window.workbench, { readManual: async () => ({ path, title: '斜杠命令', content: '# 斜杠命令' }) })
    await openSession()
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('help', { path, placement: 'docked' }))
    await act(async () => { await vi.dynamicImportSettled() })
    await click(page)
    const dock = container.querySelector('.hbs-workbench-dock-motion')
    expect(dock?.querySelector('article h1')?.textContent).toBe('斜杠命令')
    expect(dock?.getAttribute('data-dock-side')).toBe('right')
    await act(async () => dock?.querySelector<HTMLButtonElement>('[aria-label="展开全页阅读"]')?.click())
    expect(container.querySelector('[data-path]')?.textContent).toBe('/help')
  })

  it('finalizes a lazily created side conversation only on its first send without changing the main session', async () => {
    const createSession = vi.fn(async () => ({
      id: 'lazy-side', title: '新对话', provisional: true, provisionalOwnerToken: 'side-owner',
      createdAt: 1, updatedAt: 1, metadata: null,
    }))
    const finalizeSessionDraft = vi.fn(async () => ({
      sessionId: 'lazy-side', title: '第一次提问', updatedAt: 2, metadata: null,
    }))
    Object.assign(window.workbench, { createSession, finalizeSessionDraft })
    let panel!: ReturnType<typeof useWorkbenchPanelSession>
    function Probe() { panel = useWorkbenchPanelSession(); return null }
    await act(async () => root.render(<I18nProvider><Probe /></I18nProvider>))
    const ready = vi.fn()
    await act(async () => {
      expect(await panel.prepareSessionBeforeSend?.({ content: '第一次提问', now: 1, onSessionReady: ready })).toBe('lazy-side')
    })
    expect(ready).toHaveBeenCalledExactlyOnceWith('lazy-side')
    expect(createSession).toHaveBeenCalledOnce()
    expect(finalizeSessionDraft).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'lazy-side', provisionalOwnerToken: 'side-owner', title: '第一次提问', taskDescription: '第一次提问',
    })
    expect(panel.prepareSessionBeforeSend).toBeUndefined()
    expect(await panel.ensureSession()).toBe('lazy-side')
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
  })

  it('opens AI command tasks beside the conversation from the activity entry', async () => {
    await click('变更页')
    await click('任务入口')
    expect(container.querySelector('[data-path]')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, placement: 'docked', activeSurface: 'tasks' })
    expect(container.querySelector('[data-screen-label="任务面"]')?.textContent).toContain('没有正在运行的任务')
  })

  it('keeps the session owner attached and names the real main conversation in the floating side-session row', async () => {
    await act(async () => useWorkbenchStore.setState({
      sessions: [
        { id: 'main', title: '主会话', createdAt: 1, updatedAt: 1, messageCount: 1 },
        { id: 'side', title: '旁支', createdAt: 2, updatedAt: 2, messageCount: 0, parentSessionId: 'main' },
        { id: 'other', title: '另一条顶层会话', createdAt: 3, updatedAt: 3, messageCount: 1 },
      ],
    }))
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelSession('side'))
    const host = container.querySelector<HTMLElement>('[data-workbench-persistent-surface="session"]')!
    expect(host.dataset.hbsLinkSession).toBe('side')
    await openSession()
    await click('浮动')
    expect(container.querySelector('[data-workbench-persistent-surface="session"]')).toBe(host)
    expect(host.dataset.hbsLinkSession).toBe('side')
    const floating = () => container.querySelector('[data-screen-label="悬浮会话窗口"]')!.textContent
    expect(floating()).toContain('侧边会话 · 跟随「主会话」')
    expect(floating()).not.toContain('重构 ContextBar 组件')
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelSession('other'))
    expect(floating()).toContain('侧边会话')
    expect(floating()).not.toContain('跟随')
  })

  it('routes history removal through the same task model in docked, floating and expanded placements', async () => {
    const task: RuntimeTaskCenterTask = { key: 'provider_neutral_command:saved', taskId: 'saved', source: 'provider_neutral_command', status: 'orphaned_unconfirmed', section: 'attention', authority: 'recovered', displayLabel: 'Saved task', canCancel: false, canReadOutput: true, canMoveToBackground: false, canRemoveHistory: true }
    taskModel.tasks = [task]
    await click('任务入口')
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-task-section-toggle')!.click())
    await click('移除记录 · Saved task')
    await click('浮动')
    await click('移除记录 · Saved task')
    await click('放大为全页')
    await click('移除记录 · Saved task')
    expect(taskModel.onRemove).toHaveBeenCalledTimes(3)
    expect(taskModel.onRemove.mock.calls.every(([tasks]) => tasks.length === 1 && tasks[0] === task)).toBe(true)
    expect(taskModel.onToggle).not.toHaveBeenCalled()
  })

  it('keeps Tasks available without Terminal and preserves the same card, output state and scroll across all placements', async () => {
    taskModel.tasks = [{ key: 'provider_neutral_command:watch', taskId: 'watch', source: 'provider_neutral_command', status: 'backgrounded', section: 'active', authority: 'live', displayLabel: 'Watch tests', canCancel: true, canReadOutput: true, canMoveToBackground: false }]
    await act(async () => useWorkbenchStore.setState({ builtinModules: { ...initialState.builtinModules, modules: { ...initialState.builtinModules.modules, terminal: false } } }))
    await click('任务入口')
    const surface = container.querySelector<HTMLElement>('[data-screen-label="任务面"]')!
    const card = surface.querySelector('[data-task-key]')!
    await click('展开任务 · Watch tests')
    surface.scrollTop = 70
    const output = surface.querySelector<HTMLElement>('.hbs-task-output')!
    output.scrollTop = 120
    const appendChild = Node.prototype.appendChild
    const move = vi.spyOn(Node.prototype, 'appendChild').mockImplementation(function <T extends Node>(this: Node, node: T): T {
      if (node instanceof HTMLElement && node.contains(surface)) {
        for (const child of node.querySelectorAll<HTMLElement>('[data-workbench-scroll]')) child.scrollTop = 0
      }
      return appendChild.call(this, node) as T
    })
    let toggleCalls = taskModel.onToggle.mock.calls.length
    const verify = () => {
      expect(container.querySelector('[data-screen-label="任务面"]')).toBe(surface)
      expect(surface.querySelector('[data-task-key]')).toBe(card)
      expect(surface.querySelector('[aria-label="收起任务 · Watch tests"]')?.getAttribute('aria-expanded')).toBe('true')
      expect(surface.scrollTop).toBe(70)
      expect(surface.querySelector('.hbs-task-output')).toBe(output)
      expect(output.scrollTop).toBe(120)
      expect(taskModel.onToggle).toHaveBeenCalledTimes(toggleCalls)
    }
    const taskHost = surface.closest<HTMLElement>('[data-workbench-persistent-surface]')!
    const placement = taskHost.parentElement
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files'))
    expect(taskHost.parentElement).toBe(placement)
    expect(taskHost.inert).toBe(true)
    expect(taskHost.getAttribute('aria-hidden')).toBe('true')
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('tasks'))
    expect(taskHost.parentElement).toBe(placement)
    expect(taskHost.inert).toBe(false)
    expect(taskHost.hasAttribute('aria-hidden')).toBe(false)
    toggleCalls = taskModel.onToggle.mock.calls.length
    verify()
    await click('浮动'); verify()
    await click('放大为全页'); verify()
    expect(surface.dataset.expanded).toBe('true')
    await click('收回'); verify()
    expect(surface.dataset.expanded).toBe('false')
    expect(move).toHaveBeenCalled()
  })

  it('only observes panel Git summaries while panel badges or full-page surfaces can use them', async () => {
    const expectSummary = (summaryVisible: boolean) => {
      expect(visibility.diff).toHaveBeenLastCalledWith(expect.objectContaining({ summaryVisible }))
    }
    expectSummary(false)
    await click('变更页')
    expectSummary(true)
    await click('Chat 键')
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(true)
    expectSummary(true)
    await click('设置页')
    expectSummary(false)
    await click('Chat 键')
    expectSummary(true)
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    expectSummary(false)
  })

  it.each(['diff', 'files'] as const)('pauses full %s work while its floating panel is minimized and resumes on restore', async (surface) => {
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface(surface))
    await click('浮动')
    expect(visibility[surface]).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }))
    if (surface === 'diff') expect(container.querySelector('[data-screen-label="悬浮会话窗口"]')?.textContent).toContain('2')
    await click('最小化')
    expect(visibility.files).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }))
    expect(visibility.diff).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false, summaryVisible: true }))
    await click('浮动')
    expect(visibility[surface]).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }))
  })

  it('keeps a single exit on full-page Diff and handles rail Chat button across expanded, route, and closed states', async () => {
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('diff', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    expect(exits()).toHaveLength(1)
    await click('收回工作面板')
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('docked')

    diffModel.values = { diffShowWork: true }
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('diff', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    expect(exits()).toHaveLength(1)
    await click('Chat 键')
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('docked')
    expect(exits()).toHaveLength(0)

    await click('变更页')
    expect(container.querySelector('[data-path]')?.textContent).toBe('/diff')
    await click('Chat 键')
    expect(container.querySelector('[data-path]')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, placement: 'docked', activeSurface: 'diff' })

    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    await click('设置页')
    await click('Chat 键')
    expect(container.querySelector('[data-path]')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(false)
  })

  it('opens a New Tab directly from +, guards against stacking blank tabs, and replaces New Tab in-place on shortcut launch', async () => {
    await openSession()
    await click('新建标签页')

    const initialTabs = [...useWorkbenchStore.getState().workbenchPanel.tabs]
    expect(initialTabs).toHaveLength(2)
    expect(initialTabs[1]).toMatch(/^new-tab:/u)
    const omniInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索文件或输入网址…"]')
    expect(omniInput).not.toBeNull()
    expect(document.activeElement).toBe(omniInput)

    omniInput!.blur()
    await click('新建标签页')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual(initialTabs)
    expect(document.activeElement).toBe(omniInput)

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(omniInput, 'README')
      omniInput!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('新建标签页')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toHaveLength(3)

    const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
    const diffCard = [...container.querySelectorAll<HTMLButtonElement>(`[data-workbench-new-tab="${activeNewTab}"] .hbs-new-tab-card`)]
      .find((card) => card.textContent?.includes('审阅变更'))!
    expect(diffCard.textContent).toContain('2')
    expect(diffCard.dataset.hbsTooltip).toBe('审阅变更')
    expect(diffCard.hasAttribute('title')).toBe(false)

    await act(async () => { diffCard.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    await act(async () => vi.dynamicImportSettled())
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('diff')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs.at(-1)).toBe('diff')
  })

  it('supports overflow launching, shortcut customization, and dismissal on New Tab ⋯ without exposing internal companion surfaces', async () => {
    await openSession()
    await click('新建标签页')

    const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
    const cardLabels = () => [...container.querySelectorAll<HTMLButtonElement>(`[data-workbench-new-tab="${activeNewTab}"] .hbs-new-tab-card`)]
      .map((card) => card.querySelector('.hbs-new-tab-card-label')?.textContent)
    expect(cardLabels()).toEqual(['终端', '审阅变更', '文件', '侧边会话'])

    await click('更多工作面与快捷设置')
    const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('.hbs-new-tab-menu [role="menuitem"]')]
    const labels = menuItems().map((item) => item.textContent)
    expect(labels.some((text) => text?.includes('上下文账本'))).toBe(true)
    expect(labels.some((text) => text?.includes('任务'))).toBe(true)
    expect(labels.some((text) => text?.includes('浏览器活动'))).toBe(false)
    expect(labels.some((text) => text?.includes('桌面活动'))).toBe(false)

    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('.hbs-new-tab-menu')).toBeNull()

    await click('更多工作面与快捷设置')
    await click('自定义快捷项')
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.hbs-new-tab-menu [role="menuitemcheckbox"]')].find((i) => i.textContent?.includes('侧边会话'))!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.hbs-new-tab-menu [role="menuitemcheckbox"]')].find((i) => i.textContent?.includes('上下文账本'))!.click() })
    expect(cardLabels()).toEqual(['终端', '审阅变更', '文件', '上下文账本'])

    await click('恢复默认')
    expect(cardLabels()).toEqual(['终端', '审阅变更', '文件', '侧边会话'])

    await act(async () => { menuItems().find((i) => i.textContent?.includes('上下文账本'))!.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(useWorkbenchStore.getState().ledgerDialog.open).toBe(true)
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual(['session'])
  })

  it('creates an independent second browser tab from New Tab Omni-Bar even when one browser tab already exists', async () => {
    const { acceptBrowserPageState } = await import('@/features/browser/browserPageState')
    const { browserPageSurface } = await import('@/features/browser/browserPageSurface')
    const tab1Surface = browserPageSurface({ engine: 'embedded', tabId: 'tab-1' })
    const tab2Surface = browserPageSurface({ engine: 'embedded', tabId: 'tab-2' })
    let nextTabIndex = 1, revision = 10
    const browserTabs = [{ id: 'tab-1', loading: false, zoomFactor: 1, sessionId: null, workspaceId: null, url: 'https://example.com/one' as string | null, title: 'Page One', canGoBack: false, canGoForward: false, lastError: null, updatedAt: 1 }]
    const snapshot = () => ({
      enabled: true, tabs: [...browserTabs], activeTabId: browserTabs.at(-1)?.id ?? null, revision: ++revision,
      active: true, loading: false, visible: true, zoomFactor: 1, sessionId: null, workspaceId: null,
      url: browserTabs.at(-1)?.url ?? null, title: browserTabs.at(-1)?.title ?? null,
      canGoBack: false, canGoForward: false, lastError: null, updatedAt: revision,
    })
    const createTab = vi.fn(async (input?: { url?: string }) => {
      nextTabIndex += 1
      browserTabs.push({ id: `tab-${nextTabIndex}`, loading: false, zoomFactor: 1, sessionId: null, workspaceId: null, url: input?.url ?? null, title: `Page ${nextTabIndex}`, canGoBack: false, canGoForward: false, lastError: null, updatedAt: nextTabIndex })
      return snapshot()
    })
    vi.stubGlobal('workbench', { ...window.workbench, browserWorkbenchCreateTab: createTab })

    await act(async () => { acceptBrowserPageState(snapshot()); useWorkbenchStore.getState().openWorkbenchSurface(tab1Surface) })
    await click('新建标签页')
    const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
    const omniInput = container.querySelector<HTMLInputElement>(`[data-workbench-new-tab="${activeNewTab}"] input[aria-label="搜索文件或输入网址…"]`)!
    await act(async () => {
      omniInput.focus()
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(omniInput, 'https://example.com/two')
      omniInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { omniInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await new Promise((r) => setTimeout(r, 0)) })

    expect(createTab).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/two' }))
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual([tab1Surface, tab2Surface])
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe(tab2Surface)
  })

  it.each([
    { entry: 'address', request: { url: 'https://platform.example.com/' } },
    { entry: 'history', request: { url: 'https://www.platform.example.com/docs' } },
    { entry: 'search', request: { query: 'search terms' } },
  ])('renders history favicons and immediately selects the new browser tab for $entry', async ({ entry, request }) => {
    const { browserPageSurface } = await import('@/features/browser/browserPageSurface')
    const brandIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    let finishSlowOpen!: (state: unknown) => void
    const createTab = vi.fn(async () => ({
      enabled: true, tabs: [{ id: 'hist-tab-1', loading: true, zoomFactor: 1, sessionId: null, workspaceId: null, url: null, title: null, canGoBack: false, canGoForward: false, lastError: null, updatedAt: 1 }],
      activeTabId: 'hist-tab-1', revision: 99, active: true, loading: true, visible: true, zoomFactor: 1, sessionId: null, workspaceId: null, url: null, title: null, canGoBack: false, canGoForward: false, lastError: null, updatedAt: 99,
    }))
    const browserOpen = vi.fn(() => new Promise((resolve) => { finishSlowOpen = resolve }))
    const libraryRequest = vi.fn(async () => ({
      downloads: [], downloadDirectory: '',
      history: [
        { id: 'h-1', url: 'https://www.platform.example.com/docs', title: 'Example Platform', faviconUrl: brandIcon, visitedAt: 20, sessionId: null, workspaceId: null },
        { id: 'h-2', url: 'http://127.0.0.1:5683/', title: '本地预览页', visitedAt: 10, sessionId: null, workspaceId: null },
      ],
    }))
    vi.stubGlobal('workbench', { ...window.workbench, browserWorkbenchCreateTab: createTab, browserWorkbenchOpen: browserOpen, browserWorkbenchSearch: browserOpen, browserWorkbenchLibraryRequest: libraryRequest })

    await openSession()
    await click('新建标签页')
    const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
    const shell = () => container.querySelector<HTMLElement>(`[data-workbench-new-tab="${activeNewTab}"] .hbs-new-tab-omni-shell`)!
    const box = () => container.querySelector<HTMLElement>(`[data-workbench-new-tab="${activeNewTab}"] .hbs-new-tab-omni-box`)!
    const omniInput = container.querySelector<HTMLInputElement>(`[data-workbench-new-tab="${activeNewTab}"] input[aria-label="搜索文件或输入网址…"]`)!
    expect(document.activeElement).toBe(omniInput)
    expect(shell().dataset.expanded).toBeUndefined()

    await act(async () => { box().dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(shell().dataset.expanded).toBe('true')
    const options = () => [...shell().querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options()).toHaveLength(2)
    expect(options()[0]?.querySelector<HTMLImageElement>('img.hbs-new-tab-omni-favicon')?.getAttribute('src')).toBe(brandIcon)

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(omniInput, 'platform.example.com')
      omniInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(options()[0]?.querySelector<HTMLImageElement>('img.hbs-new-tab-omni-favicon')?.getAttribute('src')).toBe(brandIcon)

    if (entry === 'search') await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(omniInput, 'search terms')
      omniInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      if (entry === 'history') options().find((o) => o.textContent?.includes('Example Platform'))!.click()
      else omniInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(createTab).toHaveBeenCalledTimes(1)
    expect(browserOpen).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'hist-tab-1', ...request }))
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe(browserPageSurface({ engine: 'embedded', tabId: 'hist-tab-1' }))

    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('session'))
    await act(async () => {
      finishSlowOpen({
        enabled: true, tabs: [{ id: 'hist-tab-1', loading: false, zoomFactor: 1, sessionId: null, workspaceId: null, url: 'https://platform.example.com/', title: 'Platform', canGoBack: false, canGoForward: false, lastError: null, updatedAt: 100 }],
        activeTabId: 'hist-tab-1', revision: 100, active: true, loading: false, visible: true, zoomFactor: 1, sessionId: null, workspaceId: null, url: 'https://platform.example.com/', title: 'Platform', canGoBack: false, canGoForward: false, lastError: null, updatedAt: 100,
      })
    })
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('session')
  })

  it('opens parallel terminal tabs and applies graded close confirmation (direct close when idle, confirm when busy)', async () => {
    const { acceptTerminalWorkbenchState } = await import('@/features/terminal/terminalSessionState')
    let rev = 1
    let sessions: Array<{ id: string; title: string; shell: string; cwd: string; createdAt: number; outputBytes: number; exitCode: number | null; error: string | null; status: 'running' | 'exited'; canClose: boolean; inputState?: 'idle' | 'busy' }> = []
    const terminalCreate = vi.fn(async () => {
      const index = sessions.length + 1, id = `term-${index}`
      sessions = [...sessions, { id, title: `PowerShell ${index}`, shell: 'pwsh.exe', cwd: 'F:/project', createdAt: index, outputBytes: 0, exitCode: null, error: null, status: 'running', canClose: true, inputState: index === 2 ? 'busy' : 'idle' }]
      return { enabled: true, revision: ++rev, selectedId: id, sessions }
    })
    const terminalRemove = vi.fn(async (id: string) => {
      sessions = sessions.filter((item) => item.id !== id)
      return { enabled: true, revision: ++rev, selectedId: sessions.at(-1)?.id, sessions }
    })
    vi.stubGlobal('workbench', { ...window.workbench, terminalWorkbenchCreate: terminalCreate, terminalWorkbenchRemove: terminalRemove, terminalWorkbenchSelect: vi.fn(async (id: string) => ({ enabled: true, revision: ++rev, selectedId: id, sessions })) })

    await openSession()
    const clickTerminalCard = async () => {
      await click('新建标签页')
      const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
      const card = [...container.querySelectorAll<HTMLButtonElement>(`[data-workbench-new-tab="${activeNewTab}"] .hbs-new-tab-card`)].find((n) => n.textContent?.includes('终端'))!
      await act(async () => { card.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
    await clickTerminalCard()
    await clickTerminalCard()
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual(['session', 'terminal-session:term-1', 'terminal-session:term-2'])

    const closeButtons = () => [...container.querySelectorAll<HTMLButtonElement>('[data-screen-label="面板 tab 栏"] button[aria-label="关闭终端"]')]
    expect(closeButtons()).toHaveLength(2)
    await act(async () => { closeButtons()[0]!.click(); await new Promise((r) => setTimeout(r, 0)) })
    expect(terminalRemove).toHaveBeenCalledWith('term-1')
    expect(document.body.textContent).not.toContain('关闭正在运行的终端？')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual(['session', 'terminal-session:term-2'])

    await act(async () => { closeButtons()[0]!.click(); await new Promise((r) => setTimeout(r, 0)) })
    expect(document.body.textContent).toContain('关闭正在运行的终端？')
    await act(async () => { document.querySelector<HTMLElement>('.hbs-confirmation-1')!.click(); await new Promise((r) => setTimeout(r, 0)) })
    expect(terminalRemove).not.toHaveBeenCalledWith('term-2')

    await act(async () => { closeButtons()[0]!.click(); await new Promise((r) => setTimeout(r, 0)) })
    await click('终止并关闭')
    expect(terminalRemove).toHaveBeenCalledWith('term-2')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toEqual(['session'])
    await act(async () => acceptTerminalWorkbenchState({ enabled: true, revision: ++rev, sessions: [] }))
  })

  it('keeps the dock, draft, and visible-session tracking consistent across close, float, minimize, narrow viewport, resize, and tab reopen', async () => {
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelSession('side-session'))
    await openSession()
    const dock = container.querySelector<HTMLElement>('.hbs-workbench-dock-motion')!
    const draft = container.querySelector<HTMLTextAreaElement>('[aria-label="侧边会话草稿"]')!
    draft.value = '保持草稿'
    expect(container.querySelector('[data-visible-session]')?.textContent).toBe('side-session')

    // Close & reopen dock without remount
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    expect(container.querySelector('.hbs-workbench-dock-motion')).toBe(dock)
    expect(dock.hasAttribute('inert')).toBe(true)
    expect(dock.dataset.closed).toBe('true')
    expect(draft.dataset.visible).toBe('false')
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(true))
    expect(container.querySelector('[aria-label="侧边会话草稿"]')).toBe(draft)
    expect(draft.value).toBe('保持草稿')
    expect(lifetime).toEqual({ mounted: 1, unmounted: 0 })

    // Float -> minimize -> restore -> settings hides visibleSessionId
    await click('浮动')
    expect(container.querySelector('[data-screen-label="悬浮会话窗口"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="侧边会话草稿"]')).toBe(draft)
    await click('最小化')
    expect(container.querySelector('[data-visible-session]')?.textContent).toBe('')
    await click('浮动')
    expect(container.querySelector('[data-visible-session]')?.textContent).toBe('side-session')
    await click('设置页')
    expect(container.querySelector('[data-visible-session]')?.textContent).toBe('')
    expect(draft.dataset.visible).toBe('false')
    await click('Chat 键')
    await click('重新停靠')

    // Narrow viewport auto-floats and restores without remounting
    await act(async () => { Object.defineProperty(window, 'innerWidth', { value: 700, configurable: true }); window.dispatchEvent(new Event('resize')) })
    await act(async () => vi.dynamicImportSettled())
    const floating = container.querySelector<HTMLElement>('[data-screen-label="悬浮会话窗口"]')!
    expect(Number.parseFloat(floating.style.left) + Number.parseFloat(floating.style.width)).toBeLessThanOrEqual(692)
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('docked')
    expect(container.querySelector('[aria-label="侧边会话草稿"]')).toBe(draft)

    // Wide resize drag beyond old percentage limit and down to 240px
    await act(async () => { Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true }); useWorkbenchStore.setState({ sidebarCollapsed: true }); window.dispatchEvent(new Event('resize')) })
    const handle = container.querySelector<HTMLElement>('[data-hbs-resize-handle="dock"]')!
    await act(async () => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 1100 })) })
    await act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 0 })); window.dispatchEvent(new MouseEvent('mouseup')) })
    expect(useWorkbenchStore.getState().workbenchPanel.dockWidth).toBe(1313)
    await act(async () => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 287 })) })
    await act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1599 })); window.dispatchEvent(new MouseEvent('mouseup')) })
    expect(useWorkbenchStore.getState().workbenchPanel.dockWidth).toBe(240)

    // Close tab & reopen preserves draft
    await click('关闭（不会销毁对象）')
    expect(useWorkbenchStore.getState().workbenchPanel.open).toBe(true)
    expect(container.querySelector('[data-screen-label="面板空态 工作面启动器"]')).not.toBeNull()
    await openSession()
    expect(container.querySelector('[aria-label="侧边会话草稿"]')).toBe(draft)
    expect(draft.value).toBe('保持草稿')
    expect(lifetime).toEqual({ mounted: 1, unmounted: 0 })
  })

  it('keeps Files expanded while a capture selects the side conversation for the return destination', async () => {
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files', { placement: 'expanded' }))
    await openSession()
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ activeSurface: 'session', expandedSurface: 'files', placement: 'expanded' })
    expect(container.querySelector('[data-screen-label="工作面 文件行"]')).not.toBeNull()
    expect(container.querySelector('[data-workbench-persistent-surface="files"]')?.closest('.hbs-zoom-motion')).not.toBeNull()
    expect(container.querySelector('[data-surface="knowledge-sidebar"]')).toBeNull()
    const draft = container.querySelector<HTMLTextAreaElement>('[aria-label="侧边会话草稿"]')!
    draft.value = 'Files 选区引用待发送'
    expect(draft.dataset.visible).toBe('false')
    expect(draft.closest('[data-workbench-parking]')).not.toBeNull()
    await click('收回')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ activeSurface: 'session', placement: 'docked' })
    expect(draft.closest('[data-workbench-parking]')).toBeNull()
    expect(draft.dataset.visible).toBe('true')
    expect(draft.value).toBe('Files 选区引用待发送')
  })

  it('keeps header rows, file/diff controls, and code-line DOM & scroll offsets identical across docked, expanded, and floating placements', async () => {
    // Empty file row stays mounted across docked and expanded
    filesModel.values = { isFileEmpty: true, fileToolsOn: false, crumbs: [{ name: 'F:/Workspace', full: 'F:/Workspace', sep: false }] }
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files'))
    await act(async () => vi.dynamicImportSettled())
    expect(headerRows()).toEqual(['44px', '32px'])
    const idleRow = rowButtons('工作面 文件行')
    expect(idleRow).toEqual(['文件树', 'F:/Workspace', '快速打开（Ctrl+P）'])
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    expect(headerRows()).toEqual(['44px', '32px'])
    expect(rowButtons('工作面 文件行')).toEqual(idleRow)

    // Populated file row + code body geometry, DOM identity, and scroll preservation
    filesModel.values = {
      crumbs: [{ name: 'a.md', sep: false }], fileToolsOn: true, isMarkdownFile: true, isMdRender: true, mdToggleLabel: '切到源码',
      pfHasDiff: true, pfWide: true, pfDiffLabel: '变更 +1 −0', pfAdd: '+1', pfDel: '−0', fileAnnoCtaOn: true,
      fileAnnoCtaLabel: '发送文件批注到会话', fileAnnoCtaText: '1 条批注', fileCopyOn: true, fileCtxOn: true,
      pfBodyOn: true, isCodeState: true, metaIndent: '52px', gutterWidth: '42px', gutterPad: '8px', codeIndentPad: '8px',
      codeRowMin: 'max-content', codeWhite: 'pre', codeBreak: 'normal', gutterStick: 'sticky', gutterBg: 'var(--surface-1)',
      codeLines: [{ num: 1, code: true, numColor: 'var(--text-faint)', tokens: [{ c: 'var(--text-primary)', s: 'const a = 1' }] }],
    }
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('files', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    const expandedRow = rowButtons('工作面 文件行')
    expect(expandedRow).toEqual(['文件树', 'a.md', '切到源码', '变更 +1 −0', '发送文件批注到会话', '快速打开（Ctrl+P）', '加入会话上下文', '复制内容', '使用系统默认应用打开', '更多'])
    const expandedCodeStyle = codeRowStyle()
    const preview = container.querySelector<HTMLElement>('[data-workbench-file-preview]')!
    preview.scrollTop = 220; preview.scrollLeft = 70
    const fileRow = container.querySelector('[data-code-num]')
    const append = HTMLElement.prototype.appendChild
    vi.spyOn(HTMLElement.prototype, 'appendChild').mockImplementation(function <T extends Node>(this: HTMLElement, node: T): T {
      const result = append.call(this, node) as T
      if (node instanceof HTMLElement && node.dataset.workbenchPersistentSurface === 'files') {
        for (const viewport of node.querySelectorAll<HTMLElement>('[data-workbench-scroll]')) { viewport.scrollTop = 0; viewport.scrollLeft = 0 }
      }
      return result
    })

    await click('收回工作面板')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'docked', activeSurface: 'files' })
    expect(headerRows()).toEqual(['44px', '32px'])
    expect(rowButtons('工作面 文件行')).toEqual(expandedRow)
    expect(container.querySelector('[data-code-num]')).toBe(fileRow)
    expect(container.querySelector('[data-workbench-file-preview]')).toBe(preview)
    expect([preview.scrollTop, preview.scrollLeft]).toEqual([220, 70])
    expect(codeRowStyle()).toEqual(expandedCodeStyle)

    await click('浮动')
    expect(container.querySelector('[data-code-num]')).toBe(fileRow)
    expect([preview.scrollTop, preview.scrollLeft]).toEqual([220, 70])
    await click('重新停靠')

    // Diff row parity across expanded and docked
    diffModel.values = { diffShowWork: true, diffHasSelection: true, showDiffMore: true, panelDiffName: 'a.ts', panelDiffPos: '1/2', hunkPos: '1/3' }
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('diff', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    const expandedDiffRow = rowButtons('工作面 变更行')
    expect(expandedDiffRow).toEqual(['切换文件', '上一处变更', '下一处变更', '丢弃', '采纳', '更多'])
    await click('收回工作面板')
    expect(rowButtons('工作面 变更行')).toEqual(expandedDiffRow)
  })

  it('gives a route-opened full page the tab bar and swaps expanded surfaces back cleanly without stuck layout-swap flags', async () => {
    await click('变更页')
    await act(async () => vi.dynamicImportSettled())
    expect(container.querySelector('[data-screen-label="面板 tab 栏"]')?.textContent).toContain('变更')
    expect(headerRows()).toEqual(['44px', '32px'])
    expect(exits()).toHaveLength(1)
    await click('收回工作面板')
    expect(container.querySelector('[data-path]')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, placement: 'docked', activeSurface: 'diff' })

    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('terminal', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    expect(container.querySelector('.hbs-zoom-motion')).not.toBeNull()
    await click('收回')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'docked', activeSurface: 'terminal' })
    expect(container.querySelector('.hbs-zoom-motion')).toBeNull()
    await vi.waitFor(() => expect(document.body.dataset.hbsLayoutSwap).toBeUndefined())
  })

  it('expands side conversation in place, supports expanded tab switching/closing, and hands off to main area only when switch succeeds', async () => {
    await act(async () => useWorkbenchStore.setState({ sessions: conversations(), currentSessionId: 'main-1', messagesBySession: { 'side-1': [] } }))
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelSession('side-1'))
    await openSession()
    await click('放大为全页')
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'expanded', activeSurface: 'session' })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main-1')
    expect(container.querySelector('[data-screen-label="面板 tab 栏"]')?.textContent).toContain('侧边会话')
    expect(container.querySelector('[aria-label="放大为全页"]')).toBeNull()
    expect(container.querySelector('[data-hbs-resize-handle="dock"]')).toBeNull()

    // Background tab does not hijack expanded surface; clicking tab switches expanded surface; closing falls back
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('terminal', { placement: 'expanded' }))
    await act(async () => vi.dynamicImportSettled())
    const tabs = () => [...container.querySelectorAll<HTMLElement>('[data-screen-label="面板 tab 栏"] [data-tab-active]')]
    const press = async (el: HTMLElement | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el!.click(); await new Promise((r) => setTimeout(r, 0)) }); await act(async () => vi.dynamicImportSettled()) }
    expect(tabs().map((t) => t.dataset.tabActive)).toEqual(['0', '1'])
    expect(tabs().map((t) => t.querySelector('.hbs-workbench-tab-trigger')?.getAttribute('aria-current'))).toEqual([null, 'true'])
    expect(container.querySelectorAll('[data-screen-label="面板 tab 栏"] button button')).toHaveLength(0)
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('session'))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'expanded', expandedSurface: 'terminal', activeSurface: 'session' })
    await press(tabs()[0])
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'expanded', expandedSurface: 'session', activeSurface: 'session' })
    await press(tabs()[0].querySelector<HTMLButtonElement>('button[aria-label="关闭（不会销毁对象）"]'))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'expanded', expandedSurface: 'terminal', tabs: ['terminal'] })
    await press(tabs()[0].querySelector<HTMLButtonElement>('button[aria-label="关闭（不会销毁对象）"]'))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ placement: 'docked', tabs: [] })

    // Float -> open in main succeeds when messages cached
    await openSession()
    await click('浮动')
    await click('在主区打开')
    await settle()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('side-1')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).not.toContain('session')
    expect(useWorkbenchStore.getState().toasts).toHaveLength(0)

    // When target session messages are unavailable, side conversation stays in panel with toast
    await act(async () => useWorkbenchStore.setState({ sessions: conversations(), currentSessionId: 'main-1', messagesBySession: {} }))
    await act(async () => useWorkbenchStore.getState().setWorkbenchPanelSession('side-1'))
    await openSession()
    await click('浮动')
    await click('在主区打开')
    await settle()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main-1')
    expect(useWorkbenchStore.getState().workbenchPanel.tabs).toContain('session')
    expect(useWorkbenchStore.getState().toasts).toHaveLength(1)
  })

  it('excludes recovered post-restart history from New Tab running tasks while localizing live fallback command labels', async () => {
    taskModel.tasks = [
      { key: 'provider_neutral_command:saved-1', taskId: 'saved-1', source: 'provider_neutral_command', status: 'orphaned_unconfirmed', section: 'attention', authority: 'recovered', displayLabel: 'Command', historicalResult: { status: 'completed', createdAt: '2026-11-20T11:00:00Z', updatedAt: '2026-11-20T11:00:41Z', exitCode: 0 }, canCancel: false, canReadOutput: true, canMoveToBackground: false, canRemoveHistory: true },
      { key: 'provider_neutral_command:done-1', taskId: 'done-1', source: 'provider_neutral_command', status: 'completed', section: 'finished', authority: 'durable_or_live', displayLabel: 'Command', exitCode: 0, canCancel: false, canReadOutput: true, canMoveToBackground: false, canRemoveHistory: true },
    ]
    await openSession()
    await click('新建标签页')
    const activeNewTab = useWorkbenchStore.getState().workbenchPanel.activeSurface
    const newTabRoot = () => container.querySelector<HTMLElement>(`[data-workbench-new-tab="${activeNewTab}"]`)!
    expect(newTabRoot().querySelector('[aria-label="运行中的任务"]')).toBeNull()

    taskModel.tasks = [
      ...taskModel.tasks,
      { key: 'provider_neutral_command:live-1', taskId: 'live-1', source: 'provider_neutral_command', status: 'running', section: 'active', authority: 'live', displayLabel: 'Command', canCancel: true, canReadOutput: true, canMoveToBackground: true },
      { key: 'legacy_runtime_command:blocked-1', taskId: 'blocked-1', source: 'legacy_runtime_command', status: 'blocked', section: 'attention', authority: 'live', displayLabel: 'git command', canCancel: true, canReadOutput: true, canMoveToBackground: false },
    ]
    await act(async () => useWorkbenchStore.setState({ connectionStatus: 'connected' }))
    const runningSection = newTabRoot().querySelector<HTMLElement>('[aria-label="运行中的任务"]')!
    expect(runningSection.querySelector('.hbs-new-tab-count-pill')?.textContent).toBe('2')
    const rows = [...runningSection.querySelectorAll<HTMLButtonElement>('.hbs-new-tab-task-row')]
    expect(rows.map((r) => [r.querySelector('.hbs-new-tab-task-label')?.textContent, r.querySelector('.hbs-new-tab-task-status')?.textContent])).toEqual([['命令任务', '运行中'], ['git command', '需要处理']])

    await act(async () => { rows[0]!.click(); await new Promise((r) => setTimeout(r, 0)) })
    await act(async () => vi.dynamicImportSettled())
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('tasks')
  })
})

describe('workbenchLayoutPreferences', () => {
  beforeEach(() => localStorage.clear())

  it('allows the dock to take all space except usable conversation and navigation columns', () => {
    const wide = fitWorkbenchLayout({ winW: 1600, sbW: 292, dockW: 1500, collapsed: true, docked: true, prefer: 'dock' })
    expect(wide.dockW).toBe(1313)
    const sidebar = fitWorkbenchLayout({ winW: 1280, sbW: 292, dockW: 1500, collapsed: false, docked: true, prefer: 'dock' })
    expect(1280 - 57 - sidebar.sbW - sidebar.dockW).toBe(240)
    expect(sidebar.sbW).toBeGreaterThanOrEqual(200)
    const narrow = fitWorkbenchLayout({ winW: 1280, sbW: 292, dockW: 180, collapsed: false, docked: true, prefer: 'dock' })
    expect(narrow.dockW).toBe(240)
    expect(fitWorkbenchFloatingBounds({ x: 1100, y: 50, width: 240, height: 400 }, 1280, 900)).toEqual({ x: 1032, y: 50, width: 240, height: 400 })
  })

  it('does not persist defaults or temporary squeezing and restores the requested widths', () => {
    expect(readWorkbenchWidthIntents()).toEqual({}); expect(localStorage.length).toBe(0)
    writeWorkbenchWidthIntent('sidebar', 380); writeWorkbenchWidthIntent('dock', 520)
    const intended = readWorkbenchWidthIntents()
    const small = fitWorkbenchLayout({ winW: 900, sbW: intended.sidebar!, dockW: intended.dock!, collapsed: false, docked: true, prefer: null })
    expect(small.sbW).toBeLessThan(380)
    expect(readWorkbenchWidthIntents()).toEqual({ sidebar: 380, dock: 520 })
    expect(fitWorkbenchLayout({ winW: 1600, sbW: intended.sidebar!, dockW: intended.dock!, collapsed: false, docked: true, prefer: null })).toEqual({ sbW: 380, dockW: 520 })
    writeWorkbenchWidthIntent('sidebar')
    expect(readWorkbenchWidthIntents()).toEqual({ dock: 520 })
  })

  it('preserves newer fields, refuses to overwrite unsupported versions, and uses wider default dock width for browser surfaces', () => {
    localStorage.setItem('hbs.workbench.width-intents.v1', JSON.stringify({ schemaVersion: 1, dock: 500, future: 'kept' }))
    expect(writeWorkbenchWidthIntent('sidebar', 340)).toBe(true)
    expect(JSON.parse(localStorage.getItem('hbs.workbench.width-intents.v1')!)).toMatchObject({ future: 'kept', dock: 500, sidebar: 340 })
    const future = JSON.stringify({ schemaVersion: 2, dock: 510, future: true })
    localStorage.setItem('hbs.workbench.width-intents.v1', future)
    expect(writeWorkbenchWidthIntent('dock', 420)).toBe(false)
    expect(localStorage.getItem('hbs.workbench.width-intents.v1')).toBe(future)

    expect(resolveDefaultWorkbenchDockWidth('browser')).toBe(560)
    expect(resolveDefaultWorkbenchDockWidth('browser-page:embedded:tab-1')).toBe(560)
    expect(resolveDefaultWorkbenchDockWidth('files')).toBe(420)
    expect(resolveDefaultWorkbenchDockWidth('tasks')).toBe(420)
    expect(resolveDefaultWorkbenchDockWidth(undefined)).toBe(420)
    expect(resolveDefaultWorkbenchDockWidth(null)).toBe(420)
  })
})

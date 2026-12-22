// SPDX-License-Identifier: MPL-2.0
import { act, type PropsWithChildren } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { WorkbenchCommandsProvider } from '@/features/commands/workbenchCommands'
import { initialState, useWorkbenchStore } from '@/store'
import { ThemeProvider } from '@/theme/ThemeProvider'
import PrototypeApp from './PrototypeApp'
import { ProjectMemoryDocument } from './shell/ProjectMemoryDocument'
import { readWorkbenchWidthIntents, writeWorkbenchWidthIntent } from './workbench/workbenchLayoutPreferences'

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsAppWindowActions: () => ({ minimize: vi.fn(), toggleMaximized: vi.fn(), requestClose: vi.fn() }),
  useHbsSessionActions: () => ({ activate: vi.fn(), beginDraft: vi.fn() }),
  useHbsConversationActions: () => ({ send: vi.fn() }),
}))
const mockChatProps = vi.hoisted(() => ({ latest: null as { visible?: boolean; assistant?: { app: { id: string; title: string } } | null } | null }))
const mockExtensions = vi.hoisted(() => ({ value: [] as Array<{ id: string; packageId?: string; enabled: boolean; contributes: { actions?: unknown[]; apps: Array<{ id: string; title: string; placement?: string; hostSurface?: 'chat'; sessionProfile?: string }>; settings: never[]; themes?: never[] } }> }))
const mockCollectionsMode = vi.hoisted(() => ({ renderMemoryModal: false }))
const pageLoads = vi.hoisted(() => ({ plugins: vi.fn(), settings: vi.fn() }))

vi.mock('./plugins/PrototypePluginsPage', () => {
  pageLoads.plugins()
  return { PrototypePluginsPage: () => <main data-plugins-page /> }
})
vi.mock('./settings/PrototypeSettingsPage', () => {
  pageLoads.settings()
  return { PrototypeSettingsPage: () => <main data-settings-page /> }
})

vi.mock('@/features/workspace/useWorktreeRegistryBridge', () => ({ useWorktreeRegistryBridge: () => undefined }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({ useInstalledExtensions: () => ({ extensions: mockExtensions.value }), extensionAppPath: (extId: string, appId: string) => `/apps/${extId}/${appId}` }))
vi.mock('@/features/extensions/ExtensionActions', () => ({ ExtensionActions: () => null, useActivityBarExtensionEntries: () => [] }))
vi.mock('@/features/notifications/WorkbenchNotifications', () => ({ WorkbenchNotifications: () => null }))
vi.mock('./chat/PrototypeInterruptions', () => ({ PrototypeApprovalFallback: () => null }))
vi.mock('./chat/PrototypeChat', () => ({ PrototypeChat: (props: { visible?: boolean; assistant?: { app: { id: string; title: string } } | null }) => { mockChatProps.latest = props; return null } }))
vi.mock('./shell/usePrototypeNavigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('./shell/usePrototypeNavigation')>(), PrototypeNavigationSync: () => null,
}))
vi.mock('./shell/WorkspaceCollections', () => ({
  WorkspaceCollectionsProvider: ({ children }: PropsWithChildren) => mockCollectionsMode.renderMemoryModal
    ? <ProjectMemoryDocument status={{ workspaceId: 'base', workspacePath: 'F:/base', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready' }} onClose={() => {}} />
    : children,
  useWorkspaceCollections: () => ({ entries: [], open: vi.fn() }),
}))
vi.mock('./shell/usePrototypeSessionMenu', () => ({ usePrototypeSessionMenu: () => ({ overlay: null, open: vi.fn(), openWorkspace: vi.fn(), hover: vi.fn(), hoverWorkspace: vi.fn(), hoverLeave: vi.fn(), rename: null, setRename: vi.fn(), startRename: vi.fn(), updateRename: vi.fn(), cancelRename: vi.fn(), commitRename: vi.fn() }) }))
vi.mock('./workbench/usePrototypeWorkbench', () => ({ usePrototypeWorkbench: () => ({ expandedKind: null, dock: null, floating: null, expanded: null, sidebar: null }) }))

describe('PrototypeApp shell interactions and provider nesting', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('innerWidth', 1280)
    mockCollectionsMode.renderMemoryModal = false
    useWorkbenchStore.setState({ ...initialState, sidebarCollapsePreference: false, sidebarCollapsed: false })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    window.location.hash = ''
    container.remove()
    mockExtensions.value = []
    mockChatProps.latest = null
    mockCollectionsMode.renderMemoryModal = false
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('opens Tasks with Ctrl+Alt+K even when the terminal module is disabled', async () => {
    useWorkbenchStore.setState({ builtinModules: { ...initialState.builtinModules, modules: { ...initialState.builtinModules.modules, terminal: false } } })
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true, bubbles: true })))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, activeSurface: 'tasks', tabs: ['tasks'] })
  })

  it('prepares only the requested page on hover or keyboard focus without navigating or mounting it', async () => {
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    await act(async () => vi.dynamicImportSettled())
    const rail = container.querySelector('[data-screen-label="功能轨"]')!
    const plugins = rail.querySelector<HTMLButtonElement>('button[aria-label="插件"]')!
    const settings = rail.querySelector<HTMLButtonElement>('button[aria-label="设置"]')!
    const route = window.location.hash
    expect(pageLoads.plugins).not.toHaveBeenCalled()
    await act(async () => {
      plugins.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      await vi.dynamicImportSettled()
    })
    expect(pageLoads.plugins).toHaveBeenCalledOnce()
    expect(pageLoads.settings).not.toHaveBeenCalled()
    await act(async () => { settings.focus(); await vi.dynamicImportSettled() })
    expect(pageLoads.settings).toHaveBeenCalledOnce()
    expect(window.location.hash).toBe(route)
    expect(container.querySelector('[data-plugins-page], [data-settings-page]')).toBeNull()
    await act(async () => plugins.click())
    expect(container.querySelector('[data-plugins-page]')).not.toBeNull()
    expect(pageLoads.plugins).toHaveBeenCalledOnce()
  })

  it('isolates the main chat shell from background session title updates', async () => {
    useWorkbenchStore.setState({ sessions: [{ id: 'background', title: 'A', createdAt: 1, updatedAt: 1, messageCount: 0 }] })
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    const chatProps = mockChatProps.latest
    expect(chatProps?.visible).toBe(true)
    await act(async () => useWorkbenchStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, title: 'B' })) })))
    expect(mockChatProps.latest).toBe(chatProps)
    expect(container.querySelector('[data-sess-id="background"]')?.textContent).toContain('B')
  })

  it('records an explicit terminal open intent without creating new intents during panel toggles or ordinary tab selection', async () => {
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true })))
    const first = useWorkbenchStore.getState().workbenchPanel.terminalOpenRequest
    expect(first).toMatchObject({ sessionId: null, workspacePath: null })
    expect(first?.id).toBeTruthy()
    await act(async () => {
      const state = useWorkbenchStore.getState()
      state.setWorkbenchPanelOpen(false)
      state.setWorkbenchPanelOpen(true)
      state.openWorkbenchSurface('terminal', { placement: 'expanded' })
    })
    expect(useWorkbenchStore.getState().workbenchPanel.terminalOpenRequest).toEqual(first)
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true })))
    expect(useWorkbenchStore.getState().workbenchPanel.terminalOpenRequest?.id).not.toBe(first?.id)
  })

  it('restores width intentions after temporary window squeezing and a remount', async () => {
    writeWorkbenchWidthIntent('sidebar', 380)
    writeWorkbenchWidthIntent('dock', 520)
    Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true })
    useWorkbenchStore.setState({ workbenchPanel: { ...initialState.workbenchPanel, open: true } })
    const app = <ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>
    await act(async () => root.render(app))
    const sidebar = () => container.querySelector<HTMLElement>('[data-surface="chat-sidebar"]')!
    expect(sidebar().style.width).toBe('380px')
    await act(async () => { Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true }); window.dispatchEvent(new Event('resize')) })
    expect(parseFloat(sidebar().style.width)).toBeLessThan(380)
    expect(readWorkbenchWidthIntents()).toEqual({ sidebar: 380, dock: 520 })
    await act(async () => { Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true }); window.dispatchEvent(new Event('resize')) })
    expect(sidebar().style.width).toBe('380px')
    expect(useWorkbenchStore.getState().workbenchPanel.dockWidth).toBe(520)
    await act(async () => root.render(null))
    await act(async () => root.render(app))
    expect(sidebar().style.width).toBe('380px')
    await act(async () => sidebar().nextElementSibling!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(sidebar().style.width).toBe('292px')
    expect(readWorkbenchWidthIntents()).toEqual({ dock: 520 })
  })

  it('ends source sidebar resizing on window blur and requires a new drag after focus returns', async () => {
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    const sidebar = container.querySelector<HTMLElement>('[data-surface="chat-sidebar"]')!
    const seam = sidebar.nextElementSibling as HTMLElement
    expect(seam.style.cursor).toBe('col-resize')
    expect(sidebar.style.width).toBe('292px')
    await act(async () => seam.dispatchEvent(new MouseEvent('mousedown', { clientX: 300, button: 0, buttons: 1, bubbles: true })))
    expect(document.body.dataset.hbsPanelResizing).toBe('sidebar')
    await act(async () => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 340, buttons: 1 })))
    expect(sidebar.style.width).toBe('332px')
    await act(async () => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 420, buttons: 0 })) })
    expect(document.body.dataset.hbsPanelResizing).toBeUndefined()
    expect(sidebar.style.width).toBe('332px')
    await act(async () => seam.dispatchEvent(new MouseEvent('mousedown', { clientX: 340, button: 0, buttons: 1, bubbles: true })))
    await act(async () => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 370, buttons: 1 })))
    expect(sidebar.style.width).toBe('362px')
    await act(async () => { window.dispatchEvent(new MouseEvent('mouseup')); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 450, buttons: 0 })) })
    expect(sidebar.style.width).toBe('362px')
  })

  it('keeps the collapsed sidebar mounted and inactive, and peeks without adding layout width', async () => {
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    const sidebar = container.querySelector<HTMLElement>('[data-surface="chat-sidebar"]')!
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="收起侧栏"]')!
    await act(async () => toggle.click())
    expect(container.querySelector('[data-surface="chat-sidebar"]')).toBe(sidebar)
    expect(sidebar.style.display).toBe('block')
    expect(sidebar.style.width).toBe('0px')
    expect(sidebar.hasAttribute('inert')).toBe(true)
    expect(toggle.getAttribute('aria-label')).toBe('展开侧栏')
    await act(async () => toggle.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    expect(sidebar.style.width).toBe('0px')
    expect(sidebar.hasAttribute('inert')).toBe(false)
    expect((sidebar.firstElementChild as HTMLElement).style.position).toBe('fixed')
    await act(async () => toggle.click())
    expect(sidebar.style.width).toBe('292px')
    expect(sidebar.hasAttribute('inert')).toBe(false)
    expect((sidebar.firstElementChild as HTMLElement).style.position).toBe('relative')
    await act(async () => toggle.click())
    expect(sidebar.style.width).toBe('0px')
    expect(sidebar.hasAttribute('inert')).toBe(true)
  })

  it('mounts a hostSurface: chat assistant route onto the native PrototypeChat surface without a titlebar hamburger menu', async () => {
    window.location.hash = '#/apps/ext.clause/assistant'
    mockExtensions.value = [
      { id: 'hbs.browser-control', enabled: true, contributes: { actions: [], apps: [{ id: 'browser-control', title: '浏览器活动', placement: 'surface' }], settings: [], themes: [] } },
      {
        id: 'ext.clause',
        packageId: 'template.native-assistant',
        enabled: true,
        contributes: {
          actions: [],
          apps: [{
            id: 'assistant',
            title: '条款审阅助手',
            placement: 'workspace',
            hostSurface: 'chat',
            sessionProfile: 'reviewer',
          }],
          settings: [],
          themes: [],
        },
      },
    ]
    await act(async () => root.render(<ThemeProvider><WorkbenchCommandsProvider><PrototypeApp /></WorkbenchCommandsProvider></ThemeProvider>))
    expect(container.querySelector('[aria-label="菜单"]')).toBeNull()
    expect(mockChatProps.latest).toMatchObject({
      visible: true,
      assistant: { app: { id: 'assistant', title: '条款审阅助手' } },
    })
    const chatRailBtn = container.querySelector<HTMLButtonElement>('[aria-label="Chat"]')
    expect(chatRailBtn?.getAttribute('aria-current')).toBeNull()
  })

  it('renders file references in a memory modal with production application providers through repeated source switches', async () => {
    mockCollectionsMode.renderMemoryModal = true
    const content = '# 项目记忆\n\n## MCP\n\n- 结论：保留 `docs/design.md`。\n- [查看说明](../../docs/design.md)\n\n```text\n# literal\n```'
    vi.stubGlobal('workbench', {
      readWorkspaceFile: vi.fn().mockResolvedValue({ content, isText: true, readMode: 'full', lastModifiedAt: 1 }),
      probeWorkspaceFile: vi.fn().mockResolvedValue({ exists: false }),
    })
    await act(async () => root.render(<PrototypeApp />))
    for (let index = 0; index < 3; index += 1) {
      expect(container.querySelector('h1')?.textContent).toBe('项目记忆')
      expect(container.textContent).toContain('# literal')
      expect(container.textContent).toContain('查看说明')
      const toggle = container.querySelector<HTMLButtonElement>('.project-memory-mode-toggle')!
      await act(async () => toggle.click())
      expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(content)
      await act(async () => toggle.click())
    }
  })
})

// SPDX-License-Identifier: MPL-2.0

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BUILTIN_MODULES, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import { initialState, useWorkbenchStore } from '@/store'
import { BuiltinModuleRegistryProvider } from './BuiltinModuleRegistry'
import { PrototypePluginsPage } from '@/frontends/default/plugins/PrototypePluginsPage'
import { usePrototypeWorkbench } from '@/frontends/default/workbench/usePrototypeWorkbench'
import { PrototypeQuickOpen } from '@/frontends/default/shell/PrototypeQuickOpen'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { I18nProvider } from '@/i18n/I18nProvider'

vi.mock('./ExtensionRegistry', () => ({ useInstalledExtensions: () => {
  const modules = useWorkbenchStore(state => state.builtinModules.modules)
  return { extensions: (['browser', 'terminal', 'diff'] as const).map(id => ({
    id: `installed-${id}`, packageId: `hbs.${id}`, name: id === 'browser' ? '浏览器' : id === 'terminal' ? '终端' : 'Diff', version: '1', installedAt: '', source: 'local',
    enabled: modules[id], contributes: { apps: [{ id, title: id, entry: 'ui/index.html' }], actions: [], settings: [], themes: [] }, bundledCapabilities: { skills: false, mcp: false },
  })), loading: false, error: null, refresh: async () => {} }
}, extensionAppPath: () => '/apps' }))
vi.mock('@/theme/ThemeProvider', () => ({
  useTheme: () => ({ extensionTheme: null, setExtensionTheme: async () => {}, customizationSafeMode: false }),
  useThemeOptional: () => ({ extensionTheme: null, setExtensionTheme: async () => {}, customizationSafeMode: false }),
}))
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsSessions: () => ({ items: [] }), useHbsSessionActions: () => ({}) }))
vi.mock('@/features/agent/prototypeAgentResources', () => ({ usePrototypeAgentResources: () => ({ profile: null, profiles: [] }) }))
vi.mock('@/features/agent/prototypeAgentPersona', () => ({ usePrototypeAgentPersona: () => ({ blocks: [] }) }))
vi.mock('@/features/agent/prototypeAgentSkills', () => ({ usePrototypeAgentSkills: () => ({ blocks: [] }) }))
vi.mock('@/features/agent/prototypeAgentModels', () => ({ usePrototypeAgentModels: () => ({ blocks: [] }) }))
vi.mock('@/features/agent/prototypeAgentRuntime', () => ({ usePrototypeAgentRuntime: () => ({ memory: [], perms: [], hooks: [], sub: [], routing: [] }) }))
vi.mock('@/features/agent/prototypeAgentOverview', () => ({ usePrototypeAgentOverview: () => ({ blocks: [] }) }))
vi.mock('@/frontends/default/shell/WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ entries: [] }) }))
vi.mock('@/frontends/default/workbench/WorkbenchSessionSurface', () => ({ WorkbenchSessionSurface: () => <textarea aria-label="保留会话草稿" defaultValue="draft" /> }))
vi.mock('./PackagedWorkbenchSurface', () => ({ PackagedWorkbenchSurface: ({ visible, moduleId }: { visible: boolean; moduleId: string }) => <div data-browser-visible={moduleId === 'browser' ? String(visible) : undefined}>Installed page</div> }))
vi.mock('@/frontends/default/workbench/useWorkbenchFilesModel', () => ({ useWorkbenchFilesModel: () => ({ controller: { activeWorkspace: null, handleBeforeWorkspaceChange: vi.fn().mockResolvedValue(true), handleConnectWorkspace: vi.fn().mockResolvedValue(undefined) }, values: {}, treeValues: () => ({}), office: { data: null }, annotations: {}, workspacePath: '', markdownContent: '', treeContextMenu: vi.fn(), captureSelection: vi.fn(), startNewFile: vi.fn() }) }))
vi.mock('@/frontends/default/workbench/WorkbenchFileOverlays', () => ({ WorkbenchFileOverlays: () => null }))
vi.mock('@/frontends/default/workbench/useWorkbenchGitModel', () => ({ useWorkbenchGitModel: () => ({ values: {}, appContext: {}, gitFiles: [], review: { snapshot: { files: [] }, error: null, notice: null }, diffCount: 0, filePickerOpen: false, fileMenu: null, openGitPopover: vi.fn(), gitPopover: null }) }))
vi.mock('@/features/chat/turn-control/useChatRuntimeTaskController', () => ({ useChatRuntimeTaskController: () => ({ runtimeTaskCenterPanelTasks: [], runtimeTaskCenterOutputStateByTaskKey: {}, handleRuntimeTaskCenterToggleTask: vi.fn(), loadRuntimeTaskCenterOutput: vi.fn(), cancelProviderNeutralTask: vi.fn(), clearProviderNeutralTaskHistory: vi.fn() }) }))

function Harness() {
  const [search, setSearch] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(252)
  const workbench = usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, onQuickOpen: vi.fn(), composerOptions: { onCommand: vi.fn(), onOpenPermissions: vi.fn(), onOpenLedger: vi.fn(), onOpenSource: vi.fn() } })
  return <><PrototypePluginsPage />{workbench.dock}{workbench.floating}<button onClick={() => setSearch(true)}>打开统一搜索</button>{search && <PrototypeQuickOpen mode="search" onClose={() => setSearch(false)} />}</>
}

describe('builtin module Host projection and consumers', () => {
  let root: Root
  let container: HTMLDivElement
  let snapshot: BuiltinModulesSnapshot
  let publish: (value: BuiltinModulesSnapshot) => void
  const unsubscribe = vi.fn()
  const read = vi.fn()
  const write = vi.fn()
  async function mount() {
    await act(async () => root.render(<MemoryRouter initialEntries={['/?tab=installed']}><I18nProvider><BuiltinModuleRegistryProvider><PrototypeUiProvider><WorkbenchFileActionsProvider><Harness /></WorkbenchFileActionsProvider></PrototypeUiProvider></BuiltinModuleRegistryProvider></I18nProvider></MemoryRouter>))
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: null })
    useWorkbenchStore.getState().openWorkbenchSurface('session')
    snapshot = DEFAULT_BUILTIN_MODULES
    read.mockReset().mockImplementation(async () => ({ ok: true, value: snapshot }))
    write.mockReset().mockImplementation(async ({ extensionId, enabled }) => {
      const moduleId = extensionId.replace('installed-', '')
      snapshot = { modules: { ...snapshot.modules, [moduleId]: enabled } }
      publish(snapshot)
      return { ok: true, value: { id: extensionId, enabled } }
    })
    unsubscribe.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      configureService: async () => ({ status: 'completed', connections: [] }), onServiceConnectionsChanged: () => () => {}, onExtensionsChanged: () => () => {},
      builtinModulesRead: read, extensionsSetEnabled: write,
      onBuiltinModulesChanged: (listener: typeof publish) => { publish = listener; return unsubscribe },
      getAppVersion: async () => '2.3.4',
      getLocalePreference: async () => 'zh-CN', getRuntimeToolCatalog: async () => ({ entries: [] }),
    } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  it('disables the real module through Host, hides its entry, and preserves existing tabs and drafts for re-enable', async () => {
    await mount()
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('browser'))
    const browserPage = container.querySelector('[data-browser-visible]')!
    const draft = container.querySelector<HTMLTextAreaElement>('textarea')!
    draft.value = 'unsaved conversation text'
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label*="浏览器"]')!
    await act(async () => toggle.click())
    expect(write).toHaveBeenCalledWith({ extensionId: 'installed-browser', enabled: false })
    expect(useWorkbenchStore.getState().builtinModules.modules.browser).toBe(false)
    expect(container.querySelector('[data-screen-label="面板 tab 栏"] [title="浏览器"]')).toBeNull()
    expect(browserPage.getAttribute('data-browser-visible')).toBe('false')
    const preserved = useWorkbenchStore.getState().workbenchPanel
    await act(async () => useWorkbenchStore.getState().openWorkbenchSurface('browser'))
    expect(useWorkbenchStore.getState().workbenchPanel).toBe(preserved)
    expect(preserved.tabs).toContain('browser')
    await act(async () => toggle.click())
    expect(container.querySelector('[data-browser-visible]')).toBe(browserPage)
    expect(browserPage.getAttribute('data-browser-visible')).toBe('true')
    expect(container.querySelector('textarea')).toBe(draft)
    expect(draft.value).toBe('unsaved conversation text')
  })

  it('does not let an older initial read overwrite a module-change event, and filters unified search', async () => {
    let finish!: (value: unknown) => void
    read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await mount()
    await act(async () => publish({ modules: { browser: false, diff: true, terminal: true } }))
    await act(async () => finish({ ok: true, value: DEFAULT_BUILTIN_MODULES }))
    expect(useWorkbenchStore.getState().builtinModules.modules.browser).toBe(false)
    await act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === '打开统一搜索')!.click())
    // 「全部」每类只露五条；命令那一类要点 chip 才全列出来。
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="快速打开器"] button')].find((button) => button.textContent === '命令')!.click())
    expect(document.querySelector('[data-screen-label="快速打开器"]')?.textContent).not.toContain('浏览器')
    expect(document.querySelector('[data-screen-label="快速打开器"]')?.textContent).toContain('终端')
  })

  it('retains the enabled state and displays a failed durable write', async () => {
    write.mockResolvedValue({ ok: false, error: { code: 'unavailable', message: '设置未写入，原有状态已保留' } })
    await mount()
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label*="浏览器"]')!
    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).toContain('原有状态已保留')
    expect(useWorkbenchStore.getState().builtinModules.modules.browser).toBe(true)
  })

  it('keeps a newer Host event when an earlier setting acknowledgement arrives later', async () => {
    let finish!: (value: unknown) => void
    write.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await mount()
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label*="浏览器"]')!
    await act(async () => toggle.click())
    await act(async () => publish({ modules: { browser: false, diff: false, terminal: true } }))
    await act(async () => finish({ ok: true, value: { modules: { browser: false, diff: true, terminal: true } } }))
    expect(useWorkbenchStore.getState().builtinModules.modules).toEqual({ browser: false, diff: false, terminal: true })
  })
})

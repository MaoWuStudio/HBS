// SPDX-License-Identifier: MPL-2.0
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLUGIN_MARKETPLACE_CATALOG } from '@shared/extensions/pluginMarketplaceCatalog'
import browserCatalog from '@shared/browser/browser-extension-catalog.json'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { RetainedPackageSummary } from '@shared/contracts/skillManagement'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { parseSmartPluginSourceInput } from '@/features/configuration/ExtensionSourceDialog'
import { I18nProvider } from '@/i18n/I18nProvider'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { PrototypePluginsPage } from './PrototypePluginsPage'

const storeState = vi.hoisted(() => ({
  currentSessionId: 'session-live' as string | null,
  toasts: [] as unknown[],
  addToast: vi.fn(),
  dismissToast: vi.fn(),
}))
const extensionsState = vi.hoisted(() => ({
  extensions: [] as InstalledExtension[],
  retained: [] as RetainedPackageSummary[],
  unavailableInstallations: 0,
  loading: false,
  error: null as string | null,
  refresh: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/store', () => ({
  useWorkbenchStore: Object.assign(
    (selector: (state: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState },
  ),
}))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => {} }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({
  useInstalledExtensions: () => extensionsState,
  extensionAppPath: (extensionId: string, appId: string) => `/apps/${extensionId}/${appId}`,
}))

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>
}

function makeExtension(overrides: Partial<InstalledExtension> & Pick<InstalledExtension, 'id' | 'packageId' | 'name'>): InstalledExtension {
  return {
    version: '1.0.0',
    installedAt: '2026-12-01T00:00:00.000Z',
    source: 'local',
    enabled: true,
    bundledCapabilities: { mcp: false, skills: false },
    settings: {},
    contributes: { apps: [], settings: [], actions: [], themes: [] },
    ...overrides,
  }
}

function makeInstallResult(opts: {
  id: string
  packageId: string
  name: string
  version?: string
  skills?: number
  mcp?: boolean
  mcpServerId?: string
}) {
  return {
    ok: true as const,
    value: {
      status: 'completed' as const,
      saved: true,
      installation: {
        installationId: opts.id,
        packageId: opts.packageId,
        name: opts.name,
        version: opts.version ?? '1.0.0',
        enabled: true,
        components: { skills: opts.skills ?? 0, mcp: opts.mcp ?? false, apps: 0, themes: 0 },
        diagnostics: [],
      },
      verification: {
        installed: true,
        enabled: true,
        integrity: 'verified',
        fileCount: 4,
        skills: opts.skills ? [{ id: `extension:${opts.packageId}:default`, enabled: true }] : [],
        mcpServers: opts.mcpServerId ? [{ id: opts.mcpServerId, enabled: true }] : [],
        inventory: { skills: 'complete', mcpServers: 'complete', mcpAvailability: 'unknown' },
        execution: 'not_tested',
      },
    },
  }
}

function makeMcpConn(opts: {
  serverId: string
  name: string
  url: string
  source?: 'profile' | 'plugin'
  installationId?: string
  authState?: 'none' | 'needs_auth' | 'authenticated'
  configuration?: Record<string, unknown>
  tools?: Array<{ key: string; name: string; description?: string }>
}) {
  return {
    serverId: opts.serverId,
    name: opts.name,
    transport: 'http',
    url: opts.url,
    enabled: true,
    removable: opts.source !== 'plugin',
    editable: opts.source !== 'plugin',
    source: opts.source ?? 'profile',
    ...(opts.installationId ? { installationId: opts.installationId } : {}),
    configuration: opts.configuration ?? { type: 'none' },
    authentication: {
      serverId: opts.serverId,
      state: opts.authState ?? 'none',
      ...(opts.authState === 'needs_auth' ? { error: 'mcp_authentication_required' } : {}),
    },
    ...(opts.tools ? { tools: opts.tools } : {}),
  }
}

describe('PrototypePluginsPage', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.setItem('hbs.locale', 'zh-CN')
    storeState.currentSessionId = 'session-live'
    extensionsState.extensions = []
    extensionsState.retained = []
    extensionsState.unavailableInstallations = 0
    extensionsState.error = null
    extensionsState.refresh.mockClear()

    if (typeof HTMLDialogElement !== 'undefined') {
      HTMLDialogElement.prototype.showModal = function showModalPolyfill() { this.setAttribute('open', '') }
      HTMLDialogElement.prototype.close = function closePolyfill() { this.removeAttribute('open'); this.dispatchEvent(new Event('close')) }
    }

    Object.assign(window, {
      workbench: {
        getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
        setLocalePreference: vi.fn().mockResolvedValue(undefined),
        onLocaleChanged: vi.fn(() => () => {}),
        configureService: vi.fn().mockResolvedValue({ status: 'completed', connections: [] }),
        onServiceConnectionsChanged: vi.fn(() => () => {}),
        onExtensionsChanged: vi.fn(() => () => {}),
        loadAgentProfiles: vi.fn().mockResolvedValue(normalizeAgentProfiles([{ id: 'default', name: '全局默认', defaultForChat: true }])),
        saveAgentProfiles: vi.fn(async (profiles) => profiles),
        extensionsList: vi.fn(async () => ({ ok: true, value: { extensions: extensionsState.extensions, retained: extensionsState.retained } })),
        extensionsInstallFromSource: vi.fn(),
        extensionsInstallCatalogMcp: vi.fn(),
        extensionsUpdateFromSource: vi.fn(),
        extensionsInstallFromPicker: vi.fn().mockResolvedValue({ ok: true, value: { status: 'cancelled' } }),
        extensionsUpdateFromPicker: vi.fn(),
        extensionsAssociateSourceFromPicker: vi.fn(),
        extensionsOpenSourceDirectory: vi.fn(),
        extensionsSetEnabled: vi.fn(),
        extensionsUpdateSetting: vi.fn(),
        extensionsUninstall: vi.fn(),
        extensionsClearData: vi.fn(),
        getHeadlessBrowserSetup: vi.fn().mockResolvedValue(null),
        saveHeadlessBrowserSetup: vi.fn(),
      },
    })

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const renderPage = async (initialEntry = '/plugins', findActive = false) => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[initialEntry]}>
          <I18nProvider>
            <PrototypeUiProvider>
              <LocationProbe />
              <Routes>
                <Route path="/plugins" element={<PrototypePluginsPage findActive={findActive} />} />
                <Route path="*" element={<div data-testid="other-route" />} />
              </Routes>
            </PrototypeUiProvider>
          </I18nProvider>
        </MemoryRouter>,
      )
    })
  }

  const click = async (element: Element | null | undefined) => {
    expect(element).not.toBeNull()
    await act(async () => { ;(element as HTMLElement).click() })
  }

  it('renders three compact marketplace filters without install scope in the subbar and filters by capability, status, and updatedAt', async () => {
    const baseEntries = PLUGIN_MARKETPLACE_CATALOG.slice(0, 4)
    const themeEntry = {
      ...baseEntries[0],
      id: 'demo-theme',
      name: 'Demo Theme',
      capabilities: ['主题'] as const,
      authMode: 'none' as const,
      featured: false,
      packageIds: ['demo-theme'],
    }
    const skillEntry = PLUGIN_MARKETPLACE_CATALOG.find(item => item.id === 'modern-web-guidance')!
    const oauthMcpEntry = PLUGIN_MARKETPLACE_CATALOG.find(item => item.id === 'context7')!
    const freeMcpEntry = PLUGIN_MARKETPLACE_CATALOG.find(item => item.id === 'exa')!
    const catalog = [
      { ...oauthMcpEntry, updatedAt: '2026-10-01T00:00:00Z' },
      { ...skillEntry, updatedAt: '2026-12-20T00:00:00Z' },
      { ...freeMcpEntry, updatedAt: '2026-11-15T00:00:00Z' },
      themeEntry,
    ]
    extensionsState.extensions = [makeExtension({ id: 'ext-skill', packageId: skillEntry.packageIds[0], name: skillEntry.name, bundledCapabilities: { skills: true, mcp: false } })]
    Object.assign(window.workbench, { extensionsMarketplaceRead: vi.fn(async () => ({ ok: true, value: { entries: catalog } })) })

    await renderPage()
    const subbar = container.querySelector('nav.hbs-plugins-subbar')!
    const directChildren = [...subbar.children]
    expect(directChildren).toHaveLength(2)
    expect(directChildren[0].classList.contains('hbs-plugins-seg')).toBe(true)
    expect(directChildren[1].classList.contains('hbs-discovery-controls')).toBe(true)
    expect(subbar.querySelector('select[aria-label="安装范围"]')).toBeNull()

    const controls = directChildren[1]
    const viewSelect = controls.querySelector<HTMLSelectElement>('select[aria-label="市场筛选"]')!
    const typeSelect = controls.querySelector<HTMLSelectElement>('select[aria-label="类型筛选"]')!
    const statusSelect = controls.querySelector<HTMLSelectElement>('select[aria-label="状态筛选"]')!
    expect([...viewSelect.options].map(opt => opt.value)).toEqual(['all', 'hot', 'recent', 'favorites'])
    expect([...typeSelect.options].map(opt => opt.value)).toEqual(['all', 'mcp', 'skill', 'theme'])
    expect([...statusSelect.options].map(opt => opt.value)).toEqual(['all', 'not-installed', 'installed', 'no-auth'])

    await act(async () => { viewSelect.value = 'recent'; viewSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(viewSelect.getAttribute('data-active-filter')).toBe('true')
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent))
      .toEqual([skillEntry.name, freeMcpEntry.name, oauthMcpEntry.name, themeEntry.name])

    await act(async () => { typeSelect.value = 'mcp'; typeSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { statusSelect.value = 'no-auth'; statusSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toEqual([freeMcpEntry.name])

    await act(async () => { typeSelect.value = 'all'; typeSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { statusSelect.value = 'installed'; statusSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toEqual([skillEntry.name])
  })

  it('hides recent sort when entries have no updatedAt, shows install scope only on MCP detail dialogs, hides provider-only option, and deduplicates surface names', async () => {
    extensionsState.extensions = [
      makeExtension({
        id: 'notes',
        packageId: 'example.notes',
        name: '笔记',
        contributes: { actions: [], apps: [], settings: [], themes: [], workspaceSlots: [{ id: 'authoring', name: '笔记 · 编辑器' }] },
      }),
      makeExtension({
        id: 'calendar',
        packageId: 'example.calendar',
        name: 'Calendar',
        contributes: { actions: [], apps: [], settings: [], themes: [], workspaceSlots: [{ id: 'schedule', name: 'Calendar' }] },
      }),
    ]
    await renderPage()
    const viewSelect = container.querySelector<HTMLSelectElement>('select[aria-label="市场筛选"]')!
    expect([...viewSelect.options].map(opt => opt.value)).toEqual(['all', 'hot', 'favorites'])

    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find(btn => btn.textContent?.includes('Context7')))
    const mcpDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const detailScope = mcpDialog.querySelector<HTMLSelectElement>('select[aria-label="安装范围"]')!
    expect(detailScope).not.toBeNull()
    expect([...detailScope.options].map(opt => opt.value)).not.toContain('provider')
    expect([...detailScope.options].map(opt => opt.textContent)).toContain('工作面 · 笔记 · 编辑器')
    expect([...detailScope.options].map(opt => opt.textContent)).toContain('工作面 · Calendar')
    expect([...detailScope.options].map(opt => opt.textContent)).not.toContain('工作面 · 笔记 · 笔记 · 编辑器')
    await click(mcpDialog.querySelector('button[aria-label="关闭"]'))

    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find(btn => btn.textContent?.includes('Modern Web Guidance')))
    const skillDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(skillDialog.querySelector('select[aria-label="安装范围"]')).toBeNull()
  })

  it('renders adaptive installed kind pills (including tool and prompt), deduplicates contributor labels, supports structured identity search, tiers and highlights search results, and provides discovery ID suggestions', async () => {
    extensionsState.extensions = [
      makeExtension({
        id: 'desktop',
        packageId: 'hbs.computer-use',
        name: '地爬 · 桌面控制',
        bundledPackage: true,
        bundledCapabilities: { skills: true, mcp: false },
        contributes: {
          actions: [],
          apps: [],
          settings: [],
          themes: [],
          tools: [{ id: 'desktop_click', capability: 'desktopAutomationV1', definition: 'tool.json' }],
        },
      }),
      makeExtension({
        id: 'reader',
        packageId: 'example.reader',
        name: '阅读',
        bundledCapabilities: { skills: false, mcp: true },
        contributes: {
          actions: [],
          apps: [{ id: 'library', title: '阅读', entry: 'ui/index.html', placement: 'workspace' }],
          settings: [],
          themes: [],
          promptModules: [{ id: 'pm-reader', name: '阅读契约', description: '阅读工作面提示词契约', path: 'prompts/reader.md' }],
        },
      }),
      makeExtension({
        id: 'ctx',
        packageId: 'context7',
        name: 'Context7',
        source: 'github',
        pluginOrigin: { source: { kind: 'github', repository: 'upstash/context7' }, identity: 'upstash/context7', catalogId: 'context7' },
        bundledCapabilities: { skills: true, mcp: true },
      }),
    ]
    Object.assign(window.workbench, {
      extensionsMarketplacePreferences: vi.fn(async () => ({
        ok: true,
        value: { mode: 'suggest', surfaces: {}, marketplace: true, reduceRepeats: true, autoSync: true, rules: [] },
      })),
    })

    await renderPage('/plugins')

    // Distinct contributor label shown on Context7 (Upstash), omitted when author matches name (Figma)
    const context7Row = [...container.querySelectorAll('.hbs-plugins-row')].find(row => row.querySelector('.hbs-plugins-row-name')?.textContent === 'Context7')!
    expect(context7Row.querySelector('.hbs-plugins-row-author')?.textContent).toBe('Upstash')
    const figmaRow = [...container.querySelectorAll('.hbs-plugins-row')].find(row => row.querySelector('.hbs-plugins-row-name')?.textContent === 'Figma')!
    expect(figmaRow.querySelector('.hbs-plugins-row-author')).toBeNull()

    // Search 'code': tiers CodeGraph under Best matches and secondary matches under Related capabilities & tools with visible highlights
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索插件"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'code')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const primaryTier = container.querySelector('section[data-search-tier="primary"]')!
    const relatedTier = container.querySelector('section[data-search-tier="related"]')!
    expect(primaryTier.querySelector('.hbs-plugins-shelf-title')?.textContent).toBe('最佳匹配')
    expect([...primaryTier.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toContain('CodeGraph')
    expect(primaryTier.querySelector('mark.hbs-plugins-highlight')?.textContent?.toLowerCase()).toBe('code')
    expect(relatedTier.querySelector('.hbs-plugins-shelf-title')?.textContent).toBe('相关能力与工具')
    const relatedRows = [...relatedTier.querySelectorAll('.hbs-plugins-row')]
    expect(relatedRows.length).toBeGreaterThan(0)
    const figmaRelated = relatedRows.find(row => row.querySelector('.hbs-plugins-row-name')?.textContent === 'Figma')!
    expect(figmaRelated.querySelector('.hbs-plugins-row-desc mark.hbs-plugins-highlight')?.textContent?.toLowerCase()).toBe('code')
    for (const row of relatedRows) {
      expect(row.querySelector('mark.hbs-plugins-highlight')).not.toBeNull()
    }

    // Structured prefix search '@upstash' and 'source:mcp-http'
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, '@upstash')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toEqual(['Context7'])

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Discovery dialog binds a datalist with installed tools/extensions and marketplace catalog entries
    await click(container.querySelector('button[aria-label="能力发现"]'))
    const discoveryDialog = container.querySelector('dialog.hbs-discovery-dialog[open]')!
    await click([...discoveryDialog.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.trim() === '添加匹配规则'))
    const ruleIdInput = discoveryDialog.querySelector<HTMLInputElement>('input[aria-label="工具、能力或市场 ID"]')!
    const listId = ruleIdInput.getAttribute('list')
    expect(listId).toBeTruthy()
    const optionValues = [...discoveryDialog.querySelectorAll<HTMLOptionElement>(`datalist#${CSS.escape(listId!)} option`)].map(opt => opt.value)
    expect(optionValues).toEqual(expect.arrayContaining(['hbs.computer-use', 'desktop_click', 'context7']))
    await click(discoveryDialog.querySelector('button[aria-label="关闭"]'))

    // Installed tab adapts pills to installed capabilities (includes 工具 & 提示词, omits empty 主题 & 语言包) and searches by contributor/repo
    await click([...container.querySelectorAll<HTMLButtonElement>('.hbs-plugins-seg-btn')].find(btn => btn.textContent?.includes('已安装')))
    const pillLabels = [...container.querySelectorAll('.hbs-plugins-pill')].map(el => el.textContent?.trim())
    expect(pillLabels).toEqual(['全部', '应用', '工具', 'MCP', 'Skill', '提示词'])
    await click([...container.querySelectorAll('.hbs-plugins-pill')].find(el => el.textContent?.trim() === '工具'))
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toEqual(['地爬 · 桌面控制'])
    await click([...container.querySelectorAll('.hbs-plugins-pill')].find(el => el.textContent?.trim() === '全部'))

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, '@upstash')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(el => el.textContent)).toEqual(['Context7'])
  })

  it('uses the published popularity order, skips unranked entries and never reorders the full catalog', async () => {
    const entries = PLUGIN_MARKETPLACE_CATALOG.slice(0, 3).map((entry, i) => ({ ...entry, hotRank: [2, 1, undefined][i] }))
    Object.assign(window.workbench, { extensionsMarketplaceRead: vi.fn(async () => ({ ok: true, value: { entries } })) })
    await renderPage()
    const picker = container.querySelector<HTMLSelectElement>('select[aria-label="市场筛选"]')!
    await act(async () => { picker.value = 'hot'; picker.dispatchEvent(new Event('change', { bubbles: true })) })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map(item => item.textContent))
      .toEqual([entries[1].name, entries[0].name])
    expect(entries[0].hotRank).toBe(2)
  })

  it('saves a bookmark locally, preserves unavailable entries and removes it from the favorites view', async () => {
    const key = 'hbs.marketplace.favorites.v1'
    window.localStorage.setItem(key, JSON.stringify([{ id: 'removed', name: 'Removed' }]))
    try {
      await renderPage()
      await click(container.querySelector('button[aria-label="收藏 Context7"]'))
      expect(JSON.parse(window.localStorage.getItem(key)!)).toContainEqual({ id: 'context7', name: 'Context7' })
      const picker = container.querySelector<HTMLSelectElement>('select[aria-label="市场筛选"]')!
      await act(async () => { picker.value = 'favorites'; picker.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(container.textContent).toContain('Removed · 暂不可用')
      expect(container.querySelector('button[aria-label="安装 Supabase"]')).toBeNull()
      await click(container.querySelector('button[aria-label="取消收藏 Context7"]'))
      expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual([{ id: 'removed', name: 'Removed' }])
    } finally { window.localStorage.removeItem(key) }
  })

  it('separates browser installs from HBS, refreshes on external changes and imports selected candidates', async () => {
    const ext = { name: 'Browser fixture', icon: 'data:image/png;base64,iVBORw0KGgo=', id: 'a'.repeat(32), version: '1', enabled: true, pinned: false, source: 'Chrome · Default', sites: [], permissions: [] }
    const request = vi.fn(async ({ action }: { action: string }) => ({
      extensions: [ext],
      ...(action === 'discover' ? { candidates: [{ ...ext, id: 'c1', name: 'Candidate', installed: false }] } : {}),
    }))
    const stop = vi.fn()
    let notify = () => {}
    Object.assign(window.workbench, {
      browserWorkbenchExtensionsRequest: request,
      browserWorkbenchExtensionCatalog: vi.fn().mockResolvedValue(browserCatalog.entries),
      browserWorkbenchExtensionCount: vi.fn().mockResolvedValue(1),
      onBrowserWorkbenchExtensionsChanged: (listener: () => void) => { notify = listener; return stop },
    })
    await renderPage()
    expect(request).not.toHaveBeenCalled()
    const tabs = container.querySelectorAll('.hbs-plugins-seg-btn')
    expect(tabs).toHaveLength(3)
    expect(tabs[0].textContent).toBe('HBS 市场')
    await click(tabs[1])
    expect(container.textContent).toContain('tab=browser-extensions')
    expect(container.textContent).toContain(ext.name)
    const installedIcon = container.querySelector('img[src="' + ext.icon + '"]')
    expect(installedIcon).not.toBeNull()
    await act(async () => { installedIcon!.dispatchEvent(new Event('error')) })
    expect(container.querySelector('img[src="' + ext.icon + '"]')).toBeNull()
    expect(container.querySelector('[aria-label="搜索浏览器扩展"]')).not.toBeNull()
    const [featured] = browserCatalog.entries.filter(entry => entry.featured)
    const appearances = [...container.querySelectorAll('.hbs-plugins-row')].filter(row =>
      row.querySelector('.hbs-plugins-row-name')?.textContent === featured.name)
    expect(appearances).toHaveLength(2)
    for (const row of appearances) {
      expect(row.querySelector('img')).toBeNull()
      expect(row.querySelector('svg.lucide-puzzle')).not.toBeNull()
    }
    expect(appearances[0].querySelector('button')?.getAttribute('aria-label')).toContain(featured.name)
    await act(async () => notify())
    expect(request).toHaveBeenCalledTimes(2)
    await click(container.querySelector('.hbs-browser-shortcuts button'))
    await click(container.querySelector('.hbs-browser-import-list input'))
    await click(container.querySelector('dialog footer button'))
    expect(request).toHaveBeenCalledWith({ action: 'install', candidateIds: ['c1'] })
    await click(tabs[2])
    expect(container.textContent).not.toContain(ext.name)
    expect(stop).toHaveBeenCalled()
  })

  it('filters CSS-only skins as themes and previews and applies a theme variant to the selected mode', async () => {
    const provider = await import('@/theme/ThemeProvider')
    const preview = vi.fn()
    const save = vi.fn().mockResolvedValue(undefined)
    const theme = vi.spyOn(provider, 'useThemeOptional').mockReturnValue({
      setThemePreview: preview, activeMode: 'dark', separateModeThemes: true, modeThemes: { light: { themePreset: 'paper' } },
      updateAppearancePatch: save,
    } as unknown as ReturnType<typeof provider.useTheme>)
    try {
      extensionsState.extensions = [
        makeExtension({ id: 'skin', packageId: 'skin', name: 'Skin fixture', contributes: {
          apps: [], settings: [], themes: [], actions: [], styles: [{ id: 'css', path: 'theme.css' }],
        } }),
        makeExtension({ id: 'theme', packageId: 'theme', name: 'Theme fixture', contributes: {
          apps: [], settings: [], actions: [], themes: [{ id: 'night', label: 'Night', baseTheme: 'dark', tokens: {} }],
        } }),
      ]
      await renderPage('/plugins?tab=extensions')
      await click([...container.querySelectorAll('.hbs-plugins-pill')].find(item => item.textContent === '主题'))
      expect(container.textContent).toContain('Skin fixture')
      await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find(item => item.textContent?.includes('Theme fixture')))
      const buttons = container.querySelectorAll('.hbs-plugin-theme-actions button')
      await click(buttons[0])
      expect(preview).toHaveBeenCalledWith({ extensionId: 'theme', themeId: 'night' })
      await click(buttons[1])
      expect(save).toHaveBeenCalledWith({ modeThemes: { light: { themePreset: 'paper' }, dark: { extensionTheme: { extensionId: 'theme', themeId: 'night' } } } })
      expect(preview).toHaveBeenLastCalledWith(null)
    } finally { theme.mockRestore() }
  })

  it('mounts nearby installed groups, exposes the full grid for find and keeps the detail trigger mounted', async () => {
    let intersect!: (entries: { target: Element; isIntersecting: boolean }[]) => void
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof intersect) { intersect = callback }
      observe() {}
      disconnect() {}
    })
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    extensionsState.extensions = Array.from({ length: 120 }, (_, index) =>
      makeExtension({ id: 'ext-' + index, packageId: 'plugin-' + index, name: 'Plugin ' + String(index).padStart(3, '0') }),
    )
    const draw = (findActive = false) => renderPage('/plugins?tab=installed', findActive)
    await draw()
    const rows = () => container.querySelectorAll('.hbs-plugins-row-trigger')
    expect(rows().length).toBeLessThan(120)
    expect(container.textContent).not.toContain('Plugin 060')
    await draw(true)
    expect(rows()).toHaveLength(120)
    expect(container.textContent).toContain('Plugin 060')
    await draw()
    const middle = container.querySelector('[data-plugin-group="5"]')!
    await act(async () => intersect([{ target: middle, isIntersecting: true }]))
    const trigger = middle.querySelector('.hbs-plugins-row-trigger')!
    expect(trigger.textContent).toContain('Plugin 060')
    await click(trigger)
    expect(trigger.isConnected).toBe(true)
    expect(document.querySelector('dialog[open]')?.textContent).toContain('Plugin 060')
  })

  it('reviews plugin contributions and explicitly toggles trust for the displayed command and Windows override', async () => {
    const extension = makeExtension({
      id: 'kit-install',
      packageId: 'kit',
      name: 'Lifecycle kit',
      generation: 3,
      hookTrust: { report: { commandDigest: 'shown-digest', trusted: false } },
      contributes: {
        apps: [], settings: [], actions: [], themes: [],
        slashCommands: [{ id: 'review', label: 'Review', action: { type: 'prompt-template', template: 'Review' } }],
        agents: [{ id: 'writer', name: 'Writer', description: 'Writes', entry: 'agents/writer.md' }],
        widgets: [{ id: 'clock', label: 'Clock', placement: 'composer-bar' }],
        providerAdapters: [{ id: 'relay', label: 'Relay', baseProtocol: 'openai-compatible', declarative: {} }],
        hooks: [
          { id: 'report', name: 'Report', type: 'command', event: 'PostToolUse', command: 'echo   default', commandWindows: 'echo  Windows' },
          { id: 'note', name: 'Session note', type: 'prompt', event: 'SessionStart', prompt: 'Read notes.' },
        ],
      },
    })
    const setTrust = vi.fn().mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'Displayed command changed' } }).mockResolvedValue({ ok: true, value: extension })
    Object.assign(window.workbench, { extensionsSetHookTrust: setTrust })
    extensionsState.extensions = [extension]
    await renderPage('/plugins?tab=installed')
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((row) => row.textContent?.includes('Lifecycle kit')))
    const dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const overview = dialog.querySelector('[id$="-panel-overview"]')!
    for (const value of ['/kit:review', 'Writer', 'Clock', 'Relay', 'Report', 'Session note']) expect(overview.textContent).toContain(value)
    await click([...dialog.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === '生命周期 Hooks'))
    const panel = dialog.querySelector('[id$="-panel-hooks"]')!
    expect([...panel.querySelectorAll('pre')].map((node) => node.textContent)).toEqual(['echo   default', 'echo  Windows', 'Read notes.'])
    expect(panel.querySelectorAll('[role="switch"]')).toHaveLength(1)
    const toggle = panel.querySelector('[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await click(toggle)
    const intended = { extensionId: 'kit-install', hookId: 'report', generation: 3, commandDigest: 'shown-digest', trusted: true }
    expect(setTrust).toHaveBeenCalledExactlyOnceWith(intended)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe('Displayed command changed')
    extensionsState.extensions = [{ ...extension, hookTrust: { report: { commandDigest: 'shown-digest', trusted: true } } }]
    await renderPage('/plugins?tab=installed')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await click(toggle)
    expect(setTrust).toHaveBeenLastCalledWith({ ...intended, trusted: false })
  })

  it('one-click installs OAuth GitHub plugin (Context7), manages Accounts sign-in/sign-out, and inspects MCP tools and kebab menu', async () => {
    let authState: 'needs_auth' | 'authenticated' = 'needs_auth'
    let discoveredTools: Array<{ key: string; name: string; description?: string }> | undefined
    const makeCtxConn = () => makeMcpConn({
      serverId: 'ext-mcp:context7', name: 'Context7 · context7', url: 'https://mcp.context7.com/mcp/oauth',
      source: 'plugin', installationId: 'ext-context7', authState, tools: discoveredTools,
    })
    const installFromSource = vi.fn(async () => {
      extensionsState.extensions = [makeExtension({
        id: 'ext-context7', packageId: 'context7', name: 'Context7', version: '1.0.2', source: 'github',
        bundledCapabilities: { skills: true, mcp: true },
      })]
      return makeInstallResult({ id: 'ext-context7', packageId: 'context7', name: 'Context7', version: '1.0.2', skills: 1, mcp: true, mcpServerId: 'ext-mcp:context7' })
    })
    const configureService = vi.fn(async (request: { action: string; serverId?: string }) => {
      if (request.action === 'authenticate') {
        authState = 'authenticated'
        return { status: 'completed', authentication: { serverId: 'ext-mcp:context7', state: authState }, connections: [makeCtxConn()] }
      }
      if (request.action === 'logout') {
        authState = 'needs_auth'
        discoveredTools = undefined
        return { status: 'completed', authentication: { serverId: 'ext-mcp:context7', state: authState }, connections: [makeCtxConn()] }
      }
      if (request.action === 'inspect') {
        if (authState === 'authenticated') {
          discoveredTools = [
            { key: 'mcp:context7:resolve-library-id', name: 'resolve-library-id', description: 'Resolve library ID' },
            { key: 'mcp:context7:query-docs', name: 'query-docs', description: 'Query docs' },
          ]
        }
        return {
          status: 'completed',
          authentication: { serverId: 'ext-mcp:context7', state: authState },
          availability: { state: authState === 'needs_auth' ? 'needs_auth' : 'executable', selection: 'selected', reasonCodes: [] },
          verification: authState === 'needs_auth' ? { ok: false, errors: ['mcp_authentication_required'], diagnostic: { kind: 'auth' } } : { ok: true, tools: discoveredTools ?? [] },
          connections: [makeCtxConn()],
        }
      }
      return { status: 'completed', connections: extensionsState.extensions.length > 0 ? [makeCtxConn()] : [] }
    })
    const saveProfiles = vi.fn(async (profiles) => profiles)
    Object.assign(window.workbench, { extensionsInstallFromSource: installFromSource, configureService, saveAgentProfiles: saveProfiles })

    await renderPage('/plugins')
    await click(container.querySelector('button[aria-label="安装 Context7"]'))
    expect(installFromSource).toHaveBeenCalledExactlyOnceWith(
      { kind: 'github', repository: 'upstash/context7', subdirectory: 'plugins/agent-plugins/context7', ref: 'c2b859dde4cb3b207dd6bfda261bddc07e279226' },
      { catalogId: 'context7' },
    )
    expect(configureService).toHaveBeenCalledWith({ action: 'list' })
    expect(configureService).not.toHaveBeenCalledWith({ action: 'mount', serverId: 'ext-mcp:context7', mount: true }, { sessionId: 'session-live' })
    expect(saveProfiles).not.toHaveBeenCalled()
    expect(container.querySelector('[role="dialog"][aria-label="MCP 连接"]')).toBeNull()

    const needsAuthBtn = container.querySelector<HTMLButtonElement>('button[aria-label="需要登录 Context7"]')!
    expect(needsAuthBtn.textContent?.trim()).toBe('需要登录')
    await click(needsAuthBtn)
    const detailDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const tabs = [...detailDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['概览', '账号', '技能', 'MCP', '权限与来源'])
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')

    const accountsPanel = detailDialog.querySelector<HTMLDivElement>('[id$="-panel-accounts"]')!
    expect(accountsPanel.textContent).toContain('mcp.context7.com')
    expect(accountsPanel.textContent).not.toContain('mcp_authentication_required')
    expect(detailDialog.querySelector('.hbs-plugin-detail-actions .hbs-plugins-auth-pill')).toBeNull()

    await click([...accountsPanel.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '登录'))
    expect(configureService).toHaveBeenCalledWith({ action: 'authenticate', serverId: 'ext-mcp:context7' }, { sessionId: 'session-live' })
    expect(accountsPanel.textContent).toContain('已连接')

    await click(tabs[3])
    const mcpPanel = detailDialog.querySelector<HTMLDivElement>('[id$="-panel-mcp"]')!
    expect(mcpPanel.querySelector('.hbs-plugin-mcp-dot-ok')).not.toBeNull()
    const toolsToggle = mcpPanel.querySelector<HTMLButtonElement>('.hbs-plugin-mcp-tools-toggle')!
    expect(toolsToggle.textContent?.trim()).toBe('2 个工具已启用')
    expect([...mcpPanel.querySelectorAll('.hbs-plugin-mcp-tool-pill')].map((el) => el.textContent?.trim())).toEqual(['resolve-library-id', 'query-docs'])
    await click(toolsToggle)
    expect(mcpPanel.querySelector<HTMLDivElement>('[id*="-mcp-tools-"]')?.getAttribute('hidden')).toBe('until-found')
    await click(toolsToggle)
    expect(toolsToggle.getAttribute('aria-expanded')).toBe('true')

    await click(mcpPanel.querySelector<HTMLButtonElement>('button.hbs-plugin-mcp-kebab'))
    const menuItems = [...mcpPanel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(menuItems.map((btn) => btn.textContent?.trim())).toEqual(['刷新工具', '管理账号', '连接配置…', '停用'])
    await click(menuItems[1])
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')

    await click([...accountsPanel.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '退出登录'))
    expect(configureService).toHaveBeenCalledWith({ action: 'logout', serverId: 'ext-mcp:context7' }, { sessionId: 'session-live' })
    await click(tabs[0])
    expect(detailDialog.querySelector('.hbs-plugin-detail-actions .hbs-plugins-auth-pill')?.textContent?.trim()).toBe('需要登录')
    expect(detailDialog.querySelector('[id$="-panel-overview"] .hbs-plugins-auth-pill')).toBeNull()
  })

  it('covers every catalog installation mechanism: GitHub MCP URL override, direct HTTP (zero-auth/OAuth/PAT), stdio MCP, and skills + companion MCP', async () => {
    const activeConnections: Array<Record<string, unknown>> = []
    const installFromSource = vi.fn(async (source: { repository?: string }) => {
      if (source.repository === 'supabase/agent-skills') {
        activeConnections.push(makeMcpConn({
          serverId: 'ext-mcp:supabase', name: 'Supabase', url: 'https://old.supabase.example/mcp',
          source: 'plugin', installationId: 'ext-supabase',
        }))
        return makeInstallResult({ id: 'ext-supabase', packageId: 'supabase', name: 'Supabase', skills: 4, mcp: true, mcpServerId: 'ext-mcp:supabase' })
      }
      return makeInstallResult({ id: 'ext-gemini', packageId: 'gemini-skills', name: 'Gemini API', version: '2.8.0', skills: 3 })
    })
    const installCatalogMcp = vi.fn().mockResolvedValue(
      makeInstallResult({ id: 'ext-codegraph', packageId: 'codegraph', name: 'CodeGraph', mcp: true, mcpServerId: 'ext-mcp:codegraph' }),
    )
    const configureService = vi.fn(async (request: { action: string; name?: string; url?: string; serverId?: string; authentication?: Record<string, unknown> }) => {
      if (request.action === 'mcp' && request.url) {
        const isAuth = request.url.includes('linear') || request.authentication?.type === 'header'
        const serverId = `mcp-${(request.name ?? 'srv').toLowerCase().replace(/\s+/gu, '-')}`
        const conn = makeMcpConn({
          serverId,
          name: request.name ?? serverId,
          url: request.url,
          authState: isAuth ? 'needs_auth' : 'none',
          configuration: request.authentication ?? { type: 'none' },
        })
        activeConnections.push(conn)
        return { status: 'completed', configuredMcpServerId: serverId, connections: [...activeConnections] }
      }
      return { status: 'completed', connections: [...activeConnections] }
    })
    Object.assign(window.workbench, { extensionsInstallFromSource: installFromSource, extensionsInstallCatalogMcp: installCatalogMcp, configureService })

    await renderPage('/plugins')

    // 1. GitHub + catalogMcpUrlOverride (Supabase)
    await click(container.querySelector('button[aria-label="安装 Supabase"]'))
    expect(installFromSource).toHaveBeenCalledWith(
      { kind: 'github', repository: 'supabase/agent-skills', ref: 'c9be0e931b7930f7d02126d04774d904c381e7d7' },
      { plugin: 'supabase', catalogId: 'supabase' },
    )
    expect(configureService).toHaveBeenCalledWith({
      action: 'mcp', serverId: 'ext-mcp:supabase', url: 'https://mcp.supabase.com/mcp', enabled: true,
    })

    // 2. Direct remote HTTP MCP zero-auth (Exa)
    await click(container.querySelector('button[aria-label="安装 Exa"]'))
    expect(configureService).toHaveBeenCalledWith({
      action: 'mcp', name: 'Exa', url: 'https://mcp.exa.ai/mcp', enabled: true,
    })

    // 3. Direct remote HTTP MCP OAuth installed from inside detail dialog with session scope switches to Accounts in place
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('Linear')))
    const linearDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(linearDialog.querySelector('a.hbs-plugin-ext-link[href="https://linear.app/docs/mcp"]')).not.toBeNull()
    expect(linearDialog.querySelector('.hbs-plugin-detail-disclaimer')?.textContent).toContain('第三方插件与标准 MCP 服务')
    const linearScope = linearDialog.querySelector<HTMLSelectElement>('select[aria-label="安装范围"]')!
    expect(linearScope.value).toBe('install')
    await act(async () => { linearScope.value = 'session'; linearScope.dispatchEvent(new Event('change', { bubbles: true })) })
    await click([...linearDialog.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '+ 添加'))
    expect(configureService).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'mcp', name: 'Linear', url: 'https://mcp.linear.app/mcp', enabled: true, mount: true }),
      { sessionId: 'session-live' },
    )
    expect(container.querySelector('[role="dialog"][aria-label="MCP 连接"]')).toBeNull()
    expect(linearDialog.querySelector('[id$="-tab-accounts"]')?.getAttribute('aria-selected')).toBe('true')
    await click([...linearDialog.querySelectorAll('[role="tab"]')].find((btn) => btn.textContent?.trim() === '权限与来源'))
    expect(linearDialog.textContent).toContain('标准远程 MCP')
    expect(linearDialog.textContent).toContain('https://mcp.linear.app/mcp')
    await click(linearDialog.querySelector('button[aria-label="关闭"]'))

    // 4. Host-verified stdio MCP (CodeGraph) does not inherit detail dialog's session scope
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('CodeGraph')))
    const cgDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(cgDialog.textContent).toContain('codegraph_explore')
    await click([...cgDialog.querySelectorAll('[role="tab"]')].find((btn) => btn.textContent?.trim() === '权限与来源'))
    expect(cgDialog.textContent).toContain('标准本地 MCP')
    await click(cgDialog.querySelector('button[aria-label="关闭"]'))
    await click(container.querySelector('button[aria-label="安装 CodeGraph"]'))
    expect(installCatalogMcp).toHaveBeenCalledExactlyOnceWith('codegraph')
    expect(configureService).not.toHaveBeenCalledWith({ action: 'mount', serverId: 'ext-mcp:codegraph', mount: true }, { sessionId: 'session-live' })

    // 5. Expand Coding shelf: GitHub PAT Bearer header auth + Gemini API skills + companion remote MCP
    const expandCodingBtn = [...container.querySelectorAll<HTMLButtonElement>('.hbs-plugins-shelf-toggle')].find((btn) => btn.textContent?.includes('展开全部'))
    await click(expandCodingBtn)

    await click(container.querySelector('button[aria-label="安装 GitHub"]'))
    expect(configureService).toHaveBeenCalledWith({
      action: 'mcp',
      name: 'GitHub',
      url: 'https://api.githubcopilot.com/mcp/',
      authentication: { type: 'header', headerName: 'Authorization', prefix: 'Bearer ' },
      enabled: true,
    })
    const githubAuthBtn = container.querySelector<HTMLButtonElement>('button[aria-label="需要密钥 GitHub"]')!
    expect(githubAuthBtn.textContent?.trim()).toBe('需要密钥')
    await click(githubAuthBtn)
    const ghDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const ghAccounts = ghDialog.querySelector<HTMLDivElement>('[id$="-panel-accounts"]')!
    expect(ghAccounts.textContent).toContain('API KEY')
    expect([...ghAccounts.querySelectorAll('button')].some((btn) => btn.textContent?.trim() === '登录')).toBe(false)
    await click([...ghAccounts.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '填写密钥'))
    expect(configureService).toHaveBeenCalledWith({ action: 'credential', target: { kind: 'mcp-header', serverId: 'mcp-github' } }, { sessionId: 'session-live' })
    await click(ghDialog.querySelector('button[aria-label="关闭"]'))

    await click(container.querySelector('button[aria-label="安装 Gemini API"]'))
    expect(installFromSource).toHaveBeenCalledWith(
      { kind: 'github', repository: 'google-gemini/gemini-skills', ref: 'bbd8ac6900c05d8abd9f83627a1b9b31b2248ec9' },
      { catalogId: 'gemini-api' },
    )
    expect(configureService).toHaveBeenCalledWith({
      action: 'mcp', name: 'Gemini API Docs', url: 'https://gemini-api-docs-mcp.dev', enabled: true,
    })

    // Installed tab shows clickable 需要登录 pill for Linear
    await click([...container.querySelectorAll<HTMLButtonElement>('.hbs-plugins-seg-btn')].find((btn) => btn.textContent?.includes('已安装')))
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="需要登录 Linear"]'))
    expect(container.querySelector('dialog.hbs-plugin-dialog[open] [id$="-tab-accounts"]')?.getAttribute('aria-selected')).toBe('true')
  })

  it('reuses detail modal for installed extensions: settings, icon fallback, source dir, two-step uninstall, and retained cleanup', async () => {
    const updateSetting = vi.fn().mockResolvedValue({ ok: true, value: {} })
    const openSourceDir = vi.fn().mockResolvedValue({ ok: true, value: { path: 'F:/plugins/desktop' } })
    const uninstall = vi.fn().mockResolvedValue({ ok: true, value: { extensions: [] } })
    const clearData = vi.fn().mockResolvedValue({ ok: true, value: { extensions: [] } })

    extensionsState.extensions = [
      makeExtension({
        id: 'desktop',
        packageId: 'hbs.computer-use',
        name: '桌面控制',
        iconUrl: 'hbs-extension://icon-token/icon.png?v=1',
        version: '0.1.0',
        sourceStatus: 'bound',
        sourceDirectory: 'F:/plugins/desktop',
        managedAuthoringSource: true,
        hasData: false,
        bundledCapabilities: { skills: true, mcp: false },
        settings: { label: '' },
        contributes: {
          actions: [],
          themes: [],
          apps: [{ id: 'activity', title: '桌面活动', entry: 'ui/activity.html', placement: 'surface', requirements: [{ capability: 'uiEnvironmentV1', access: 'read' }] }],
          settings: [{ id: 'label', label: '活动标签', type: 'string', default: '' }],
        },
      }),
    ]
    extensionsState.retained = [{ id: 'old-notes', packageId: 'old.notes', name: '历史笔记', hasData: true, sourceStatus: 'bound' }]
    Object.assign(window.workbench, {
      extensionsUpdateSetting: updateSetting,
      extensionsOpenSourceDirectory: openSourceDir,
      extensionsUninstall: uninstall,
      extensionsClearData: clearData,
      extensionsList: vi.fn(async () => ({ ok: true, value: { extensions: extensionsState.extensions.map((ext) => ({ ...ext, hasData: true })) } })),
    })

    await renderPage('/plugins?tab=installed')
    await click([...container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '彻底清除'))
    expect(clearData).not.toHaveBeenCalled()
    await click([...container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '确认清除'))
    expect(clearData).toHaveBeenCalledExactlyOnceWith({ extensionId: 'old-notes' })

    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('桌面控制')))
    const dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const detailImg = dialog.querySelector<HTMLImageElement>('img[src="hbs-extension://icon-token/icon.png?v=1"]')!
    await act(async () => { detailImg.dispatchEvent(new Event('error')) })
    expect(dialog.querySelector('img[src="hbs-extension://icon-token/icon.png?v=1"]')).toBeNull()

    await click([...dialog.querySelectorAll('[role="tab"]')].find((btn) => btn.textContent?.trim() === '设置'))
    const input = dialog.querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '桌面活动')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(updateSetting).toHaveBeenCalledWith({ extensionId: 'desktop', settingId: 'label', value: '桌面活动' })

    await click([...dialog.querySelectorAll('[role="tab"]')].find((btn) => btn.textContent?.trim() === '权限与来源'))
    expect(dialog.textContent).toContain('本地自建')
    expect(dialog.textContent).toContain('界面环境')
    await click([...dialog.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '打开源码目录'))
    expect(openSourceDir).toHaveBeenCalledWith({ extensionId: 'desktop' })

    await click([...dialog.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '卸载'))
    expect(uninstall).not.toHaveBeenCalled()
    await click([...dialog.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '卸载并保留数据'))
    expect(uninstall).toHaveBeenCalledExactlyOnceWith({ extensionId: 'desktop', keepData: true })
  })

  it('renders 5 localized marketplace shelves with expand/collapse, deduplicated search, English App badges, and no stray 0 warning', async () => {
    extensionsState.unavailableInstallations = 0
    await renderPage('/plugins')

    const inner = container.querySelector('.hbs-plugins-inner')!
    const directTextNodes = [...inner.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent?.trim()).filter(Boolean)
    expect(directTextNodes).toEqual([])
    expect(container.textContent).not.toContain('部分插件安装记录无法读取')

    const zhTitles = [...container.querySelectorAll('.hbs-plugins-shelf-title')].map((node) => node.textContent?.trim())
    expect(zhTitles).toEqual(['精选推荐', '编程与开发者工具', '创意', '云托管与部署', '效率与协作'])

    const codingShelf = container.querySelectorAll('section.hbs-plugins-shelf')[1]!
    expect(codingShelf.querySelectorAll('.hbs-plugins-row-name').length).toBe(6)
    const toggleBtn = codingShelf.querySelector<HTMLButtonElement>('.hbs-plugins-shelf-toggle')!
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    await click(toggleBtn)
    expect(codingShelf.querySelectorAll('.hbs-plugins-row-name').length).toBeGreaterThan(6)
    await click(codingShelf.querySelector<HTMLButtonElement>('.hbs-plugins-shelf-toggle'))
    expect(codingShelf.querySelectorAll('.hbs-plugins-row-name').length).toBe(6)

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索插件"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'CodeGraph')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect([...container.querySelectorAll('.hbs-plugins-row-name')].map((node) => node.textContent?.trim())).toEqual(['CodeGraph'])
    await click(container.querySelector<HTMLButtonElement>('.hbs-plugins-toolbar button[aria-label="清空输入"]'))
    expect(searchInput.value).toBe('')
    expect(document.activeElement).toBe(searchInput)

    extensionsState.unavailableInstallations = 2
    await renderPage('/plugins')
    expect(container.textContent).toContain('部分插件安装记录无法读取')

    window.localStorage.setItem('hbs.locale', 'en-US')
    extensionsState.extensions = [makeExtension({
      id: 'ext-browser', packageId: 'hbs.browser', name: 'Browser',
      contributes: { apps: [{ id: 'browser', title: 'Browser', entry: 'ui/index.html', placement: 'surface' }], actions: [], settings: [], themes: [] },
    })]
    Object.assign(window.workbench, { getLocalePreference: vi.fn().mockResolvedValue('en-US') })
    await act(async () => root.unmount())
    root = createRoot(container)
    await renderPage('/plugins')
    expect([...container.querySelectorAll('.hbs-plugins-shelf-title')].map((node) => node.textContent?.trim())).toEqual([
      'Featured', 'Coding & Developer Tools', 'Creative', 'Cloud Hosting & Deployment', 'Productivity & Collaboration',
    ])
    await click([...container.querySelectorAll<HTMLButtonElement>('.hbs-plugins-seg-btn')].find((btn) => btn.textContent?.includes('Installed')))
    expect(container.textContent).toContain('App')
    expect(container.textContent).not.toContain('Apply')
  })

  it('supports detail dialog tabs, keyboard/mouse scroll behavior, deep-links, StrictMode close guard, and example prompts', async () => {
    const received: unknown[] = []
    const unsubscribe = receiveComposerInsertions((item) => received.push(item))
    try {
      await renderPage('/plugins?plugin=exa')
      const exaDialog = container.querySelector('dialog[open]')!
      expect([...exaDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map((t) => t.textContent?.trim())).toEqual(['概览', 'MCP', '权限与来源'])

      await act(async () => root.unmount())
      root = createRoot(container)
      await renderPage('/plugins?plugin=linear&section=accounts')
      expect(container.querySelector('dialog[open] [id$="-tab-accounts"]')?.getAttribute('aria-selected')).toBe('true')

      await act(async () => root.unmount())
      root = createRoot(container)
      await renderPage('/plugins')
      const context7Card = [...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('Context7'))
      await click(context7Card)
      const dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
      expect([...dialog.querySelectorAll('.hbs-plugin-breadcrumb a')].map((a) => a.textContent?.trim())).toEqual(['插件', 'context7'])

      const tabList = dialog.querySelector<HTMLDivElement>('.hbs-plugin-tablist')!
      const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      const scrollIntoViewSpy = vi.fn()
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView
      HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
      try {
        Object.defineProperty(tabList, 'clientWidth', { configurable: true, value: 180 })
        Object.defineProperty(tabList, 'scrollWidth', { configurable: true, value: 420 })
        tabs.forEach((tab, idx) => {
          Object.defineProperty(tab, 'offsetLeft', { configurable: true, value: idx * 80 })
          Object.defineProperty(tab, 'offsetWidth', { configurable: true, value: 76 })
          Object.defineProperty(tab, 'offsetParent', { configurable: true, value: tabList })
        })
        tabList.scrollLeft = 0
        const tabMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
        await act(async () => { tabs[3]!.dispatchEvent(tabMouseDown); tabs[3]!.click() })
        expect(tabMouseDown.defaultPrevented).toBe(true)
        expect(tabList.scrollLeft).toBe(0)

        await click(tabs[0]!)
        await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
        expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
        expect(dialog.querySelectorAll<HTMLDivElement>('[role="tabpanel"]')[0]!.getAttribute('hidden')).toBe('until-found')

        await act(async () => { tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
        expect(tabs[4]!.getAttribute('aria-selected')).toBe('true')
        expect(tabList.scrollLeft).toBe(216)
        expect(scrollIntoViewSpy).not.toHaveBeenCalled()
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView
      }

      await click(dialog.querySelector('.hbs-plugin-breadcrumb a[href="#plugins"]'))
      expect(container.querySelector('dialog.hbs-plugin-dialog[open]')).toBeNull()

      await click(context7Card)
      await click(container.querySelector('dialog.hbs-plugin-dialog[open] .hbs-plugin-prompt-row'))
      expect(received).toEqual([{ kind: 'text', text: '用 Next.js 最新版本帮我配置路由代理' }])
      expect(container.querySelector('[data-testid="location-probe"]')?.textContent).toBe('/')
    } finally {
      unsubscribe()
    }

    // StrictMode async dialog.close() guard
    if (typeof HTMLDialogElement !== 'undefined') {
      HTMLDialogElement.prototype.close = function asyncClosePolyfill() {
        this.removeAttribute('open')
        queueMicrotask(() => { this.dispatchEvent(new Event('close')) })
      }
    }
    await act(async () => {
      root.render(
        <StrictMode>
          <MemoryRouter initialEntries={['/plugins']}>
            <I18nProvider>
              <PrototypeUiProvider>
                <Routes><Route path="/plugins" element={<PrototypePluginsPage />} /></Routes>
              </PrototypeUiProvider>
            </I18nProvider>
          </MemoryRouter>
        </StrictMode>,
      )
    })
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('Context7')))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    const strictDialog = container.querySelector('dialog.hbs-plugin-dialog[open]')
    expect(strictDialog?.textContent).toContain('Context7')
    await click(strictDialog?.querySelector('button[aria-label="关闭"]'))
    await act(async () => { await Promise.resolve() })
    expect(container.querySelector('dialog.hbs-plugin-dialog[open]')).toBeNull()
  })

  it('normalizes versions, hides 1.0.0 placeholder on stdio MCP plugins, and parses smart plugin source URLs', async () => {
    extensionsState.extensions = [
      makeExtension({
        id: 'ext-codegraph', packageId: 'codegraph', name: 'CodeGraph', version: '1.0.0', enabled: false,
        sourceDirectory: 'C:\\AppData\\catalog-mcp\\codegraph', bundledCapabilities: { skills: false, mcp: true },
      }),
      makeExtension({
        id: 'ext-ctx7', packageId: 'context7', name: 'Context7', version: 'v2.3.1', source: 'github',
        pluginOrigin: { source: { kind: 'github', repository: 'upstash/context7' }, identity: '0'.repeat(64), resolvedRevision: '9f8e7d6c5b4a32109f8e7d6c5b4a32109f8e7d6c' },
        bundledCapabilities: { skills: true, mcp: true },
      }),
    ]
    const codegraphConn: Record<string, unknown> = {
      serverId: 'plugin:ext-codegraph:codegraph', name: 'CodeGraph · codegraph', url: '', transport: 'stdio',
      enabled: false, editable: false, removable: false, source: 'profile', installationId: 'ext-codegraph',
      configuration: { type: 'none' }, authentication: { serverId: 'plugin:ext-codegraph:codegraph', state: 'none' },
    }
    Object.assign(window.workbench, { configureService: vi.fn(async () => ({ status: 'completed', connections: [codegraphConn] })) })

    await renderPage('/plugins?plugin=codegraph')
    let dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(dialog.querySelector('.hbs-plugin-detail-meta')?.textContent).not.toContain('1.0.0')
    await click(dialog.querySelector('button[aria-label="关闭"]'))

    codegraphConn.serverInfo = { name: 'codegraph', version: '1.6.7' }
    await click(container.querySelector('button[aria-label="刷新插件状态"]'))
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('CodeGraph')))
    dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(dialog.querySelector('.hbs-plugin-detail-meta')?.textContent).toContain('v1.6.7')
    expect(dialog.querySelector('[id$="-panel-mcp"]')?.textContent).toContain('v1.6.7')
    await click(dialog.querySelector('button[aria-label="关闭"]'))

    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('Context7')))
    dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(dialog.querySelector('.hbs-plugin-detail-meta')?.textContent).toContain('v2.3.1')
    expect(dialog.querySelector('.hbs-plugin-detail-meta')?.textContent).not.toContain('vv2.3.1')
    expect(dialog.querySelector('[id$="-panel-permissions"]')?.textContent).toContain('2.3.1 (9f8e7d6)')

    expect(parseSmartPluginSourceInput('acme/cool-plugin')).toEqual({ kind: 'github', repository: 'acme/cool-plugin' })
    expect(parseSmartPluginSourceInput('https://github.com/acme/monorepo/tree/main/plugins/demo')).toEqual({ kind: 'github', repository: 'acme/monorepo', ref: 'main', subdirectory: 'plugins/demo' })
    expect(parseSmartPluginSourceInput('https://github.com/acme/monorepo/blob/v2/packages/demo/.claude-plugin/plugin.json')).toEqual({ kind: 'github', repository: 'acme/monorepo', ref: 'v2', subdirectory: 'packages/demo' })
    expect(parseSmartPluginSourceInput('https://raw.githubusercontent.com/acme/demo/main/plugin.json')).toEqual({ kind: 'github', repository: 'acme/demo', ref: 'main' })
    expect(parseSmartPluginSourceInput('https://github.com/acme/demo/releases/download/v1.0.0/demo-plugin.zip')).toEqual({ kind: 'https', url: 'https://github.com/acme/demo/releases/download/v1.0.0/demo-plugin.zip' })
  })

  it('locks only the updating plugin, keeps progress on close and refreshes a stale review without retrying', async () => {
    const notion = makeExtension({
      id: 'notion', packageId: 'community.notion', name: 'Notion', source: 'github',
      pluginOrigin: { source: { kind: 'github', repository: 'acme/notion' }, identity: 'c'.repeat(64) },
    })
    extensionsState.extensions = [notion, makeExtension({ id: 'second', name: 'Other', packageId: 'other' })]
    const result = { extensionId: notion.id, status: 'update-available', currentVersion: '1.0.0', latestVersion: '1.1.0' }
    const snapshot = { checking: false, lastCheckedAt: Date.now(), updates: [result], recentAutoUpdates: [] }
    let push!: (next: unknown) => void
    let finish!: (result: unknown) => void
    const update = vi.fn(() => new Promise(resolve => { finish = resolve }))
    const check = vi.fn().mockResolvedValue({ ok: true, value: result })
    Object.assign(window.workbench, {
      extensionsRemoteUpdatesRead: async () => ({ ok: true, value: snapshot }),
      onExtensionsRemoteUpdatesChanged: (handler: typeof push) => { push = handler; return () => {} },
      extensionsUpdateFromSource: update, extensionsCheckRemoteUpdate: check,
    })
    await renderPage('/plugins?tab=installed')
    const row = () => [...container.querySelectorAll('.hbs-plugins-row')].find(el => el.textContent?.includes('Notion'))!
    const dialog = () => container.querySelector('dialog.hbs-plugin-dialog[open]')!
    const button = (text: string) => [...dialog().querySelectorAll('button')].find(btn => btn.textContent?.trim() === text)
    await click(row().querySelector('.hbs-plugins-row-trigger'))
    const apply = button('立即更新')!
    await act(async () => { apply.click(); apply.click() })
    expect(update).toHaveBeenCalledTimes(1)
    expect(dialog().querySelector('[role="progressbar"]')).not.toBeNull()
    expect(button('立即更新')).toBeUndefined()
    expect(button('检查更新')?.disabled).toBe(true)
    await act(async () => push({ ...snapshot, activeUpdates: [{ extensionId: notion.id, phase: 'installing' }] }))
    expect(dialog().textContent).toContain('正在安装更新…')
    await click(dialog().querySelector('button[aria-label="关闭"]'))
    expect(row().querySelector('[role="progressbar"]')).not.toBeNull()
    expect(row().querySelector('button[role="switch"]')?.hasAttribute('disabled')).toBe(true)
    expect(container.querySelector('button[aria-label="停用 Other"]')?.hasAttribute('disabled')).toBe(false)
    await click(row().querySelector('.hbs-plugins-row-trigger'))
    expect(button('立即更新')).toBeUndefined()
    await act(async () => {
      push({ ...snapshot, updates: [], activeUpdates: [] })
      finish({ ok: true, value: { status: 'failed', saved: false, message: 'plugin_installation_changed_since_review' } })
    })
    expect(extensionsState.refresh).toHaveBeenCalled()
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('请重新检查更新')
    expect(container.textContent).not.toContain('plugin_installation_changed_since_review')
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(button('立即更新')).toBeUndefined()
    expect(update).toHaveBeenCalledTimes(1)
    await click(button('检查更新'))
    expect(check).toHaveBeenCalledTimes(1)
    expect(button('立即更新')).toBeDefined()
    await click(button('立即更新'))
    await act(async () => finish({ ok: true, value: { status: 'completed', saved: true } }))
    expect(update).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(button('立即更新')).toBeUndefined()
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('插件已更新。')
  })

  it('keeps a running Host update visible if an older initial status arrives late', async () => {
    const plugin = makeExtension({
      id: 'notion', packageId: 'notion', name: 'Notion', source: 'github',
      pluginOrigin: { source: { kind: 'github', repository: 'acme/notion' }, identity: 'c'.repeat(64) },
    })
    extensionsState.extensions = [plugin]
    let push!: (next: unknown) => void
    let resolveRead!: (result: unknown) => void
    const stale = { checking: false, lastCheckedAt: null, updates: [], recentAutoUpdates: [] }
    Object.assign(window.workbench, {
      extensionsRemoteUpdatesRead: () => new Promise(resolve => { resolveRead = resolve }),
      onExtensionsRemoteUpdatesChanged: (handler: typeof push) => { push = handler; return () => {} },
    })
    await renderPage('/plugins?tab=installed')
    await act(async () => {
      push({ ...stale, activeUpdates: [{ extensionId: plugin.id, phase: 'installing' }] })
      resolveRead({ ok: true, value: stale })
    })
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe('正在安装更新…')
    await act(async () => push(stale))
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
  })

  it('governs local devAutoReload, 3-choice local modification update protection, and live marketplace/update pushes', async () => {
    const localExt = makeExtension({ id: 'ext-local-dev', packageId: 'community.local-dev', name: 'Local Dev Plugin', version: '0.1.0', sourceDirectory: 'E:\\dev\\local-plugin', devAutoReload: false })
    const remoteExt = makeExtension({
      id: 'ext-remote-gov', packageId: 'community.remote-gov', name: 'Remote Governed Plugin', source: 'github', updatePolicy: 'manual',
      pluginOrigin: { source: { kind: 'github', repository: 'acme/remote-gov', ref: 'main' }, identity: 'a'.repeat(64), resolvedRevision: '1234567890abcdef' },
    })
    extensionsState.extensions = [localExt, remoteExt]

    let pushCatalog: ((snapshot: unknown) => void) | undefined
    const setPrefs = vi.fn().mockResolvedValue({ ok: true, value: { ...localExt, devAutoReload: true } })
    const checkRemote = vi.fn().mockResolvedValue({
      ok: true,
      value: { extensionId: remoteExt.id, status: 'update-available', currentVersion: '1.0.0', latestVersion: '1.2.0', localModified: true, breaking: false, permissionChanged: false, hostIncompatible: false },
    })
    const updateFromSource = vi.fn().mockResolvedValue({ ok: true, value: { status: 'completed', saved: true, backupPath: 'E:\\backups\\remote-gov' } })
    const marketplaceRefresh = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        sourceUrl: 'https://catalog.example.com/marketplace.json', origin: 'remote', updatedAt: Date.now(), lastCheckedAt: Date.now(), digest: 'sha256:fresh',
        entries: [{
          id: 'live-remote-item', name: 'Live Remote Plugin', summary: 'Remote item', description: 'Remote item',
          category: 'coding-dev-tools', featured: true, capabilities: ['Skill'], authMode: 'none', authBadge: '免登录',
          author: 'Community', homepageUrl: 'https://example.com/live', repositoryUrl: 'https://github.com/example/live',
          source: { kind: 'github', repository: 'example/live' }, packageIds: ['live-remote-item'], iconGlyph: 'github', iconAccent: '#059669',
        }],
      },
    })
    const remoteUpdatesSnapshot = {
      checking: false,
      lastCheckedAt: Date.now(),
      updates: [{ extensionId: remoteExt.id, status: 'update-available' as const, currentVersion: '1.0.0', latestVersion: '1.3.0', localModified: false, breaking: false, permissionChanged: false, hostIncompatible: false }],
      recentAutoUpdates: [],
    }
    const remoteUpdatesCheckAll = vi.fn().mockResolvedValue({ ok: true, value: remoteUpdatesSnapshot })

    Object.assign(window.workbench, {
      extensionsSetUpdatePreferences: setPrefs,
      extensionsCheckRemoteUpdate: checkRemote,
      extensionsUpdateFromSource: updateFromSource,
      extensionsMarketplaceRead: vi.fn().mockResolvedValue({ ok: true, value: { sourceUrl: 'https://catalog.example.com/marketplace.json', origin: 'bundled', updatedAt: null, lastCheckedAt: null, digest: 'sha256:bundled', entries: [] } }),
      extensionsMarketplaceRefresh: marketplaceRefresh,
      onExtensionsMarketplaceChanged: vi.fn((listener: (snapshot: unknown) => void) => { pushCatalog = listener; return () => {} }),
      extensionsRemoteUpdatesRead: vi.fn().mockResolvedValue({ ok: true, value: remoteUpdatesSnapshot }),
      extensionsRemoteUpdatesCheckAll: remoteUpdatesCheckAll,
      onExtensionsRemoteUpdatesChanged: vi.fn(() => () => {}),
    })

    await renderPage('/plugins')
    await act(async () => { pushCatalog?.((await marketplaceRefresh()).value) })
    expect(container.textContent).toContain('Live Remote Plugin')
    expect(container.textContent).toContain('1 可更新')

    marketplaceRefresh.mockClear()
    await click(container.querySelector('button[aria-label="刷新插件状态"]'))
    expect(marketplaceRefresh).toHaveBeenCalledTimes(1)
    expect(remoteUpdatesCheckAll).toHaveBeenCalledTimes(1)

    await click([...container.querySelectorAll('.hbs-plugins-seg-btn')].find((btn) => btn.textContent?.includes('已安装')))
    await click([...container.querySelectorAll('.hbs-plugins-row-trigger')].find((btn) => btn.textContent?.includes('Local Dev Plugin')))
    let dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    await click(dialog.querySelector('button[role="switch"][aria-label="开发热重载"]'))
    expect(setPrefs).toHaveBeenCalledWith({ extensionId: 'ext-local-dev', devAutoReload: true })
    await click(dialog.querySelector('button[aria-label="关闭"]'))

    const remoteRow = [...container.querySelectorAll('.hbs-plugins-row')].find((el) => el.textContent?.includes('Remote Governed Plugin'))!
    expect(remoteRow.textContent).toContain('可更新')
    await click(remoteRow.querySelector('.hbs-plugins-row-trigger'))
    dialog = container.querySelector('dialog.hbs-plugin-dialog[open]')!
    expect(dialog.querySelector('[role="region"][aria-label="远程更新检查结果"]')?.textContent).toContain('发现新版本 v1.0.0 → v1.3.0')

    await click([...dialog.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '检查更新'))
    expect(checkRemote).toHaveBeenCalledWith({ extensionId: 'ext-remote-gov', ref: 'main', allowAutoApply: false })
    const region = dialog.querySelector('[role="region"][aria-label="远程更新检查结果"]')!
    expect(region.textContent).toContain('检测到本地修改')
    const buttons = [...region.querySelectorAll('button')]
    expect(buttons.some((b) => b.textContent?.includes('保留修改并锁定版本'))).toBe(true)
    expect(buttons.some((b) => b.textContent?.includes('放弃修改覆盖更新'))).toBe(true)
    await click(buttons.find((b) => b.textContent?.includes('备份本地修改并更新')))
    expect(updateFromSource).toHaveBeenCalledWith({ extensionId: 'ext-remote-gov', ref: 'main', localChanges: 'backup-and-overwrite' })
  })
})

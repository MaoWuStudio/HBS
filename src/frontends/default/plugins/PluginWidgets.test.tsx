// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceConfigurationRequest, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'
import type { ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import desktopControlCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/desktop-control.svg'
import themeCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/theme.svg'
import desktopControlCategoryIcon from '@/assets/icons/plugin-categories/desktop-control.svg'
import themeCategoryIcon from '@/assets/icons/plugin-categories/theme.svg'
import codegraphIcon from '@/assets/icons/plugins/codegraph.svg'
import context7Icon from '@/assets/icons/plugins/context7.svg'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { I18nProvider } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { ThemeContext, type ThemeContextValue } from '@/theme/ThemeProvider'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { pluginReportLinks } from '@/features/extensions/pluginReport'
import { PLUGIN_MARKETPLACE_CATALOG } from '@shared/extensions/pluginMarketplaceCatalog'
import { PluginGlyphIcon, resolveExtensionCategoryGlyph } from './PluginGlyphIcon'

it('prefills a public report without sending endpoint parameters or credentials', () => {
  const entry = { ...PLUGIN_MARKETPLACE_CATALOG[0], name: 'PDF & Tools', repositoryUrl: 'https://example.org/path?secret=private' }
  const links = pluginReportLinks(entry, '1.3.2', 'f'.repeat(40))
  const url = new URL(links.report)
  expect(url.origin + url.pathname).toBe('https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace/issues/new')
  expect(url.searchParams.get('template')).toBe('report-plugin.yml')
  expect(url.searchParams.get('plugin')).toBe(entry.id)
  expect(url.searchParams.get('plugin_name')).toBe(entry.name)
  expect(url.searchParams.get('version')).toBe('1.3.2 / ' + 'f'.repeat(40))
  expect(links.report).not.toContain('secret')
  expect(links.security).toMatch(/security\/advisories\/new$/u)
  expect(pluginReportLinks(entry, undefined, 'C:/private').report).not.toContain('private')
})

describe('ChatPluginCard via PrototypeMarkdown <plugin-card>', () => {
  let root: Root
  let container: HTMLDivElement
  let currentPath = ''
  let connections: ServiceConnectionSummary[] = []
  let serviceListeners = new Set<() => void>()
  let configureServiceMock: ReturnType<typeof vi.fn>
  let saveAgentProfilesMock: ReturnType<typeof vi.fn>

  function LocationProbe() {
    currentPath = useLocation().pathname + useLocation().search
    return null
  }

  async function flush() {
    await act(async () => {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await import('./ChatPluginCard')
    currentPath = ''
    connections = []
    serviceListeners = new Set()
    useWorkbenchStore.setState({ currentSessionId: 'session-chat-card' })
    saveAgentProfilesMock = vi.fn().mockResolvedValue([])
    configureServiceMock = vi.fn(async (request: ServiceConfigurationRequest) => {
      if (request.action === 'list') return { status: 'completed', connections: [...connections] }
      if (request.action === 'mcp') {
        const isFirecrawl = request.url?.includes('firecrawl')
        const serverId = isFirecrawl ? 'srv-firecrawl' : 'srv-exa'
        const conn: ServiceConnectionSummary = {
          serverId,
          name: request.name ?? 'MCP',
          source: 'profile',
          transport: 'http',
          url: request.url ?? '',
          enabled: request.enabled ?? true,
          configuration: { type: isFirecrawl ? 'oauth' : 'none' },
          authentication: { serverId, state: isFirecrawl ? 'needs_auth' : 'none' },
          ...(isFirecrawl
            ? {
                availability: {
                  state: 'needs_auth' as const,
                  dependencies: 'ready' as const,
                  selection: 'selected' as const,
                  admission: 'not_admitted' as const,
                  toolNames: [],
                  reasonCodes: ['mcp_auth_required'],
                },
              }
            : {}),
        }
        connections = [...connections.filter((item) => item.serverId !== conn.serverId), conn]
        return { status: 'completed', configuredMcpServerId: serverId, configurationSaved: true, connections: [...connections] }
      }
      if (request.action === 'inspect') {
        const match = connections.find((item) => item.serverId === request.serverId)
        return {
          status: 'completed',
          connections: [...connections],
          authentication: match?.authentication ?? { serverId: request.serverId, state: 'none' },
          ...(match?.availability ? { availability: match.availability } : {}),
        }
      }
      return { status: 'completed', connections: [...connections] }
    })

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
        extensionsList: vi.fn().mockResolvedValue({ ok: true, value: { extensions: [] } }),
        onExtensionsChanged: (_listener: (snapshot: ExtensionsSnapshot) => void) => () => {},
        onExtensionsNotice: () => () => {},
        configureService: configureServiceMock,
        onServiceConnectionsChanged: (listener: () => void) => {
          serviceListeners.add(listener)
          return () => { serviceListeners.delete(listener) }
        },
        loadAgentProfiles: vi.fn().mockResolvedValue([{ id: 'default', name: '默认', defaultForChat: true, mcpRefs: [] }]),
        saveAgentProfiles: saveAgentProfilesMock,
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

  async function renderMarkdown(content: string, extraProps?: { workspaceRoot?: string; relativePath?: string }) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={['/']}>
            <ExtensionRegistryProvider>
              <LocationProbe />
              <PrototypeMarkdown content={content} sessionId="session-chat-card" {...extraProps} />
            </ExtensionRegistryProvider>
          </MemoryRouter>
        </I18nProvider>,
      )
    })
    await flush()
  }

  it('renders sanitized <plugin-card> widgets, strips XSS/unknown ids, installs Exa in one click, and navigates to /plugins?plugin=', async () => {
    await renderMarkdown([
      '推荐安装以下插件：',
      '',
      '<plugin-card catalog-id="exa" onclick="alert(1)"><script>alert(2)</script>forged</plugin-card>',
      '',
      '<plugin-card catalog-id="firecrawl" />',
      '',
      '<plugin-card catalog-id="unknown-plugin-id"></plugin-card>',
    ].join('\n'))

    await vi.waitFor(() => {
      expect(container.querySelector('[data-hbs-plugin-card="exa"]')).not.toBeNull()
      expect(container.querySelector('[data-hbs-plugin-card="firecrawl"]')).not.toBeNull()
    })
    const exaCard = container.querySelector('[data-hbs-plugin-card="exa"]')!
    const firecrawlCard = container.querySelector('[data-hbs-plugin-card="firecrawl"]')!
    expect(container.querySelector('[data-hbs-plugin-card="unknown-plugin-id"]')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(exaCard.textContent).not.toContain('forged')
    expect(exaCard.textContent).toContain('Exa')
    expect(firecrawlCard.textContent).toContain('OAuth 登录')

    await act(async () => { exaCard.querySelector<HTMLButtonElement>('button[aria-label="安装 Exa"]')!.click() })
    await flush()

    expect(configureServiceMock).toHaveBeenCalledWith(
      { action: 'mcp', name: 'Exa', url: 'https://mcp.exa.ai/mcp', enabled: true, mount: true },
      { sessionId: 'session-chat-card' },
    )
    expect(saveAgentProfilesMock).not.toHaveBeenCalled()
    expect(configureServiceMock.mock.calls.some(([request]) => request.action === 'inspect')).toBe(false)
    expect(exaCard.textContent).toContain('已安装')
    expect(exaCard.textContent).toContain('待检查')
    expect(exaCard.textContent).not.toContain('已就绪')

    await act(async () => { exaCard.querySelector<HTMLButtonElement>('button[aria-label="在插件市场查看 Exa"]')!.click() })
    expect(currentPath).toBe('/plugins?plugin=exa')
  })

  it('does not inspect or bind another service when the saved connection is missing from inventory', async () => {
    configureServiceMock.mockImplementation(async (request: ServiceConfigurationRequest) => {
      if (request.action !== 'mcp') return { status: 'completed', connections: [] }
      return {
        status: 'completed',
        configuredMcpServerId: 'saved',
        connections: [{
          serverId: 'other', name: 'Other', source: 'profile', url: request.url, enabled: true,
          transport: 'http', configuration: { type: 'none' }, authentication: { serverId: 'other', state: 'none' },
        }],
      }
    })
    await renderMarkdown('<plugin-card catalog-id="exa"></plugin-card>')
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="安装 Exa"]')!.click() })
    await flush()
    expect(configureServiceMock.mock.calls.some(([request]) => request.action === 'mcp')).toBe(true)
    expect(configureServiceMock.mock.calls.some(([request]) => request.action === 'inspect')).toBe(false)
    expect(saveAgentProfilesMock).not.toHaveBeenCalled()
  })

  it('shows 需要登录 without popping up ServiceConnectionsDialog and navigates to the Accounts tab when clicked', async () => {
    await renderMarkdown('<plugin-card catalog-id="firecrawl"></plugin-card>')
    await vi.waitFor(() => expect(container.querySelector('[data-hbs-plugin-card="firecrawl"]')).not.toBeNull())
    const card = container.querySelector('[data-hbs-plugin-card="firecrawl"]')!
    await act(async () => { card.querySelector<HTMLButtonElement>('button[aria-label="安装 Firecrawl"]')!.click() })
    await flush()

    expect(document.body.querySelector('[role="dialog"][aria-label="MCP 连接"]')).toBeNull()
    expect(currentPath).toBe('/')
    expect(card.textContent).toContain('需要登录')
    expect(card.textContent).not.toContain('去登录')

    await act(async () => { card.querySelector<HTMLButtonElement>('button[aria-label="需要登录 Firecrawl"]')!.click() })
    expect(currentPath).toBe('/plugins?plugin=firecrawl&section=accounts')
    expect(serviceListeners.size).toBeGreaterThan(0)
  })

  it('shows install scope only on MCP <plugin-card> entries and omits provider-only option', async () => {
    await renderMarkdown('<plugin-card catalog-id="exa"></plugin-card>\n\n<plugin-card catalog-id="modern-web-guidance"></plugin-card>')
    await vi.waitFor(() => {
      expect(container.querySelector('[data-hbs-plugin-card="exa"]')).not.toBeNull()
      expect(container.querySelector('[data-hbs-plugin-card="modern-web-guidance"]')).not.toBeNull()
    })
    const exaScope = container.querySelector<HTMLSelectElement>('[data-hbs-plugin-card="exa"] select[aria-label="安装范围"]')!
    expect(exaScope).not.toBeNull()
    expect([...exaScope.options].map(opt => opt.value)).not.toContain('provider')
    expect(container.querySelector('[data-hbs-plugin-card="modern-web-guidance"] select[aria-label="安装范围"]')).toBeNull()
  })

  it('does not render live <plugin-card> widgets inside workspace Markdown file previews', async () => {
    await renderMarkdown('<plugin-card catalog-id="exa"></plugin-card>', { workspaceRoot: 'F:/demo', relativePath: 'README.md' })
    expect(container.querySelector('[data-hbs-plugin-card]')).toBeNull()
  })
})

describe('PluginGlyphIcon and category glyph resolution', () => {
  let container: HTMLDivElement
  let root: Root

  const makeExtension = (
    overrides: Partial<Pick<InstalledExtension, 'packageId' | 'bundledCapabilities' | 'contributes'>> = {},
  ): Pick<InstalledExtension, 'packageId' | 'bundledCapabilities' | 'contributes'> => ({
    packageId: overrides.packageId ?? 'custom.ext',
    bundledCapabilities: overrides.bundledCapabilities ?? { mcp: false, skills: false },
    contributes: { actions: [], apps: [], settings: [], themes: [], ...overrides.contributes },
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it.each([
    ['theme', makeExtension({ packageId: 'parchment', contributes: { actions: [], apps: [], settings: [], themes: [{ id: 'parchment', label: '羊皮书页', baseTheme: 'paper', tokens: {} }] } }), undefined],
    ['theme', makeExtension({ contributes: { actions: [], apps: [], settings: [], themes: [], styles: [{ id: 'css', path: 'style.css' }] } }), undefined],
    ['language', makeExtension({ contributes: { actions: [], apps: [], settings: [], themes: [], languagePacks: [{ id: 'fr-FR', label: 'Français', messages: 'locales/fr.json' }] } }), undefined],
    ['browser-control', makeExtension({ packageId: 'hbs.browser-control', contributes: { actions: [], apps: [{ id: 'b', title: 'B', entry: 'ui/index.html', placement: 'surface' }], settings: [], themes: [], tools: [{ id: 'browser', capability: 'browserAutomationV1', definition: 'tool.json' }] } }), undefined],
    ['desktop-control', makeExtension({ packageId: 'hbs.computer-use', contributes: { actions: [], apps: [], settings: [], themes: [], tools: [{ id: 'desktop', capability: 'desktopAutomationV1', definition: 'tool.json' }] } }), undefined],
    ['app', makeExtension({ contributes: { actions: [], apps: [{ id: 'notes', title: 'Notes', entry: 'ui/index.html', placement: 'surface' }], settings: [], themes: [] } }), undefined],
    ['mcp', makeExtension({ bundledCapabilities: { mcp: true, skills: false } }), undefined],
    ['mcp', makeExtension(), { hasCompanionMcp: true }],
    ['skill', makeExtension({ bundledCapabilities: { mcp: false, skills: true } }), undefined],
    ['adapter', makeExtension({ contributes: { actions: [], apps: [], settings: [], themes: [], providerAdapters: [{ id: 'relay', label: 'Relay', baseProtocol: 'openai-compatible', declarative: {} }] } }), undefined],
    ['hook', makeExtension({ contributes: { actions: [], apps: [], settings: [], themes: [], hooks: [{ id: 'note', name: 'Note', type: 'prompt', event: 'SessionStart', prompt: 'Hello' }] } }), undefined],
    ['extension', makeExtension(), undefined],
  ] as const)('resolves category glyph %s', (expected, ext, opts) => {
    expect(resolveExtensionCategoryGlyph(ext, opts)).toBe(expected)
  })

  it('preserves brand logos, falls back on broken package iconUrl, and adapts category/package icons under dark theme', async () => {
    await act(async () => {
      root.render(
        <>
          <PluginGlyphIcon glyph="context7" />
          <PluginGlyphIcon glyph="codegraph" />
          <PluginGlyphIcon glyph="theme" />
          <PluginGlyphIcon iconUrl="hbs-extension://token/icon.svg?v=1" glyph="desktop-control" />
        </>,
      )
    })
    expect(container.querySelector('[data-hbs-plugin-glyph="context7"] img')?.getAttribute('src')).toBe(context7Icon)
    expect(container.querySelector('[data-hbs-plugin-glyph="codegraph"] img')?.getAttribute('src')).toBe(codegraphIcon)
    expect(container.querySelector('[data-hbs-plugin-glyph="theme"] img')?.getAttribute('src')).toBe(themeCategoryIcon)
    const pkgImg = container.querySelector<HTMLImageElement>('img[src="hbs-extension://token/icon.svg?v=1"]')!
    await act(async () => { pkgImg.dispatchEvent(new Event('error')) })
    expect(container.querySelector('img[src="hbs-extension://token/icon.svg?v=1"]')).toBeNull()
    expect(container.querySelector('[data-hbs-plugin-glyph="desktop-control"] img')?.getAttribute('src')).toBe(desktopControlCategoryIcon)

    const darkTheme = { resolvedThemePreset: 'dark' } as ThemeContextValue
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={darkTheme}>
          <PluginGlyphIcon glyph="theme" />
          <PluginGlyphIcon glyph="codegraph" />
          <PluginGlyphIcon iconUrl="hbs-extension://token/icon.svg?v=1" iconDarkUrl="hbs-extension://token/icon-dark.svg?v=1" glyph="desktop-control" />
        </ThemeContext.Provider>,
      )
    })
    expect(container.querySelector('[data-hbs-plugin-glyph="theme"] img')?.getAttribute('src')).toBe(themeCategoryDarkIcon)
    expect(container.querySelector('[data-hbs-plugin-glyph="codegraph"] img')?.getAttribute('src')).toBe(codegraphIcon)
    const darkPkgImg = container.querySelector<HTMLImageElement>('img[src="hbs-extension://token/icon-dark.svg?v=1"]')!
    await act(async () => { darkPkgImg.dispatchEvent(new Event('error')) })
    const lightFallbackImg = container.querySelector<HTMLImageElement>('img[src="hbs-extension://token/icon.svg?v=1"]')!
    expect(lightFallbackImg).not.toBeNull()
    await act(async () => { lightFallbackImg.dispatchEvent(new Event('error')) })
    expect(container.querySelector('[data-hbs-plugin-glyph="desktop-control"] img')?.getAttribute('src')).toBe(desktopControlCategoryDarkIcon)
  })
})

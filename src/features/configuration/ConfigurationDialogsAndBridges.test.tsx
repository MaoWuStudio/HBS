// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceCredentialPrompt as Prompt, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'
import { createTranslator, type AppLocale } from '@shared/i18n/core'
import { PRODUCT_LINK_MESSAGES } from '@shared/i18n/catalogs/productLinksMessages'
import type { ExternalFileOpenRequest, ProductLinkRequest } from '@shared/links/appResources'
import type { SettingsChangedEvent, SettingsChangeUpdatedEvent, SettingsOperationResult, SettingsRendererRequest } from '@shared/settings/settingsOperations'
import { readReadingWidth } from '@/features/content/readingWidthPreferences'
import { ExtensionSourceDialog, parseGitHubRepositoryInput } from './ExtensionSourceDialog'
import { ServiceConnectionsDialog } from './ServiceConnectionsDialog'
import { ServiceCredentialPrompt } from './ServiceCredentialPrompt'
import { ProductLinkReceiver } from './useProductLinks'
import { useRendererSettingsBridge } from './useRendererSettingsBridge'
import { useSettingsChange } from './useSettingsChange'

const mocks = vi.hoisted(() => ({
  storeState: { currentSessionId: null as string | null } as Record<string, unknown>,
  navigate: vi.fn(),
  pathname: '/',
  activate: vi.fn(),
  toast: vi.fn(),
  openWorkbenchSurface: vi.fn(),
  setWorkspaces: vi.fn(),
  workspaces: [] as { id: string; name: string; path: string; branch: string }[],
  locale: 'zh-CN' as AppLocale,
}))

vi.mock('@/store', () => {
  const useWorkbenchStore = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.storeState),
    {
      getState: () => mocks.storeState,
      setState: (patch: Record<string, unknown>) => {
        mocks.storeState = { ...mocks.storeState, ...patch }
      },
    },
  )
  return { useWorkbenchStore }
})
vi.mock('@/i18n/usePrototypeText', () => ({ usePrototypeText: () => (value: string) => value }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => {} }))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useLocation: () => ({ pathname: mocks.pathname }) }))
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsSessionActions: () => ({ activate: mocks.activate }) }))
vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ locale: mocks.locale, t: createTranslator(mocks.locale) }) }))

describe('ExtensionSourceDialog', () => {
  it('parses full GitHub tree/blob URLs into repository, ref and subdirectory', () => {
    expect(parseGitHubRepositoryInput('https://github.com/upstash/context7')).toEqual({
      repository: 'upstash/context7',
    })
    expect(parseGitHubRepositoryInput('https://github.com/owner/repo/tree/main/plugins/foo')).toEqual({
      repository: 'owner/repo',
      ref: 'main',
      subdirectory: 'plugins/foo',
    })
  })

  it('sends the reviewed repository source to Host and keeps an unsuccessful installation visible', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.storeState = { currentSessionId: null }
    const install = vi.fn().mockResolvedValue({ ok: true, value: { status: 'partial', message: 'Prepared files retained; installation incomplete.' } })
    Object.assign(window, { workbench: { extensionsInstallFromSource: install } })
    const close = vi.fn(), container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ExtensionSourceDialog onClose={close} />))
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
      const fields = container.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')
      for (const [index, value] of ['https://github.com/owner/repo', 'v1.2', 'plugins/example'].entries()) await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(fields[index]!, value)
        fields[index]!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      expect(install).toHaveBeenCalledExactlyOnceWith({ kind: 'github', repository: 'owner/repo', ref: 'v1.2', subdirectory: 'plugins/example' })
      expect(close).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Prepared files retained')
      expect(fields[0]!.value).toContain('owner/repo')
    } finally { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() }
  })

  it('auto-fills tree URL fields, supports HTTPS ZIP mode, mounts plugin MCP servers, and allows Escape/close while installing', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.storeState = { currentSessionId: 'session-active' }
    let resolveInstall!: (val: unknown) => void
    const install = vi.fn().mockImplementationOnce(() => new Promise((r) => { resolveInstall = r }))
      .mockResolvedValueOnce({
        ok: true,
        value: {
          status: 'completed',
          installation: { installationId: 'ext-ctx7', packageId: 'ctx7', name: 'Context7', version: '1.0.0', enabled: true, components: { skills: 0, mcp: true, apps: 0, themes: 0 }, diagnostics: [] },
          verification: { installed: true, enabled: true, integrity: 'verified', fileCount: 3, skills: [], mcpServers: [{ id: 'mcp-ctx7', enabled: true, availability: { state: 'needs_auth', selection: 'selected', reasonCodes: [] } }], inventory: { skills: 'complete', mcpServers: 'complete', mcpAvailability: 'observed' }, execution: 'not_tested' },
        },
      })
    const configure = vi.fn().mockResolvedValue({
      status: 'completed',
      connections: [{
        serverId: 'mcp-ctx7',
        name: 'Context7 MCP',
        url: 'https://mcp.context7.com/mcp',
        enabled: true,
        source: 'plugin',
        installationId: 'ext-ctx7',
        configuration: { type: 'none' },
        authentication: { serverId: 'mcp-ctx7', state: 'needs_auth' },
      }],
    })
    Object.assign(window, { workbench: { extensionsInstallFromSource: install, configureService: configure } })
    const close = vi.fn()
    const onInstalledMcp = vi.fn()
    const container = document.createElement('div'); document.body.append(container)
    let root = createRoot(container)
    try {
      await act(async () => root.render(<ExtensionSourceDialog onClose={close} onInstalledMcp={onInstalledMcp} />))
      const repoInput = container.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')[0]!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(repoInput, 'https://github.com/owner/repo/tree/release/packages/mcp')
        repoInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
      const textInputs = container.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')
      expect(textInputs[0]!.value).toBe('https://github.com/owner/repo/tree/release/packages/mcp')
      expect(container.querySelector('.hbs-service-message')?.textContent).toContain('owner/repo')
      expect(textInputs[1]!.value).toBe('release')
      expect(textInputs[2]!.value).toBe('packages/mcp')

      await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      expect(install).toHaveBeenCalledWith({ kind: 'github', repository: 'owner/repo', ref: 'release', subdirectory: 'packages/mcp' })
      const closeBtn = container.querySelector<HTMLButtonElement>('header button')!
      expect(closeBtn.disabled).toBe(false)
      await act(async () => closeBtn.click())
      expect(close).toHaveBeenCalledTimes(1)
      await act(async () => resolveInstall({ ok: true, value: { status: 'completed' } }))

      await act(async () => root.unmount())
      root = createRoot(container)
      close.mockClear()
      await act(async () => root.render(<ExtensionSourceDialog onClose={close} onInstalledMcp={onInstalledMcp} />))
      const mount = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(mount.checked).toBe(false)
      await act(async () => mount.click())
      const httpsInputs = container.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(httpsInputs[0]!, 'https://example.com/context7.zip')
        httpsInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      expect(install).toHaveBeenLastCalledWith({ kind: 'https', url: 'https://example.com/context7.zip' })
      expect(configure).toHaveBeenCalledWith({ action: 'mount', serverId: 'mcp-ctx7', mount: true }, { sessionId: 'session-active' })
      expect(onInstalledMcp).toHaveBeenCalledWith({
        installationId: 'ext-ctx7',
        serverIds: ['mcp-ctx7'],
        needsAuthServerId: 'mcp-ctx7',
      })
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      mocks.storeState = { currentSessionId: null }
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })
})

describe('service credential input and connections dialog', () => {
  let root: Root, container: HTMLDivElement
  let receive: (value: Prompt) => void, closed: (id: string) => void
  const configure = vi.fn(), reply = vi.fn()
  const connection: ServiceConnectionSummary = {
    serverId: 'service',
    name: 'Example',
    url: 'https://example.com/mcp',
    enabled: true,
    editable: true,
    source: 'profile',
    configuration: { type: 'header', headerName: 'x-api-key', credentialId: 'host-secret-reference' },
    authentication: { serverId: 'service', state: 'configured' },
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.storeState = { currentSessionId: 'session' }
    configure.mockReset().mockResolvedValue({ status: 'completed', connections: [connection] })
    reply.mockReset().mockResolvedValue(true)
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        configureService: configure,
        onServiceConnectionsChanged: () => () => {},
        onServiceCredentialPrompt: (listener: typeof receive) => { receive = listener; return () => {} },
        onServiceCredentialClosed: (listener: typeof closed) => { closed = listener; return () => {} },
        respondServiceCredential: reply,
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

  const button = (label: string) => [...container.querySelectorAll('button')].find(element => element.textContent === label)!
  async function input(element: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('sets and resets a timeout, toggles enablement, and enters stdio env credentials for a read-only plugin MCP', async () => {
    configure.mockResolvedValue({
      status: 'partial',
      message: 'Other connection unavailable',
      connections: [{
        ...connection,
        transport: 'stdio',
        editable: false,
        installationId: 'installed-package',
        toolTimeoutMs: 60_000,
        stdio: { runtimeId: 'node', args: ['server.js'], plainEnv: {}, credentialNames: ['CONTEXT7_API_KEY'] },
      }],
    })
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={() => {}} />))
    expect(container.textContent).toContain('Example')
    expect(button('配置')).toBeUndefined()
    expect(button('停用')).toBeDefined()

    await act(async () => button('填写环境变量密钥').click())
    const envNameInput = container.querySelector<HTMLInputElement>('input[placeholder="API_KEY"]')!
    expect(envNameInput.value).toBe('CONTEXT7_API_KEY')
    await act(async () => button('录入密钥').click())
    expect(configure).toHaveBeenCalledWith(
      { action: 'credential', target: { kind: 'mcp-env', serverId: 'service', name: 'CONTEXT7_API_KEY' } },
      { sessionId: 'session' },
    )

    const seconds = container.querySelector<HTMLInputElement>('input[type="number"]')!
    await input(seconds, '180')
    await act(async () => button('保存工具超时').click())
    expect(configure).toHaveBeenCalledWith({ action: 'tool_timeout', serverId: 'service', toolTimeoutMs: 180_000 }, { sessionId: 'session' })
    await input(seconds, '')
    await act(async () => button('保存工具超时').click())
    expect(configure).toHaveBeenCalledWith({ action: 'tool_timeout', serverId: 'service', toolTimeoutMs: null }, { sessionId: 'session' })
  })

  it('shows local dependency state and dispatches delete with active session context without presenting a remote form for stdio', async () => {
    configure.mockResolvedValue({
      status: 'completed',
      connections: [{
        ...connection,
        transport: 'stdio',
        configuration: { type: 'none' },
        authentication: { serverId: 'service', state: 'none' },
        editable: true,
        removable: true,
        stdio: { runtimeId: 'hbs.runtime.node.host-v1', args: [], plainEnv: {}, credentialNames: [] },
        availability: { state: 'missing_dependency', selection: 'not_selected', reasonCodes: ['mcp_process_artifact_not_found'] },
      }],
    })
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={() => {}} />))
    expect(container.textContent).toContain('缺少依赖')
    expect(container.textContent).toContain('本地进程')
    await act(async () => button('配置').click())
    expect(container.textContent).toContain('参数（每行一项）')
    expect(container.querySelector('input[placeholder="https://example.com/mcp"]')).toBeNull()
    await act(async () => button('删除连接').click())
    expect(configure).toHaveBeenCalledWith({ action: 'delete', serverId: 'service' }, { sessionId: 'session' })
  })

  it('uses a password field and submits the secret only over the secure reply channel', async () => {
    await act(async () => root.render(<ServiceCredentialPrompt />))
    await act(async () => receive({ requestId: 'request', title: '服务密钥', destination: 'example-service' }))
    const field = container.querySelector<HTMLInputElement>('input')!
    expect(field.type).toBe('password')
    await input(field, 'private-key-value')
    await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(reply).toHaveBeenCalledWith({ requestId: 'request', value: 'private-key-value' })
    expect(configure).not.toHaveBeenCalled()
    expect(container.querySelector('input')).toBeNull()
    expect(container.textContent).not.toContain('private-key-value')
  })

  it('clears a cancelled prompt without submitting its draft', async () => {
    await act(async () => root.render(<ServiceCredentialPrompt />))
    await act(async () => receive({ requestId: 'request', title: '服务密钥', destination: 'example-service' }))
    await input(container.querySelector('input')!, 'draft-secret')
    await act(async () => closed('request'))
    expect(reply).not.toHaveBeenCalled()
    expect(container.querySelector('input')).toBeNull()
  })

  it('supports non-blocking guide actions without closing the card and browser_login confirmation mode', async () => {
    await act(async () => root.render(<ServiceCredentialPrompt />))
    await act(async () => receive({
      requestId: 'mail-req',
      title: '激活托管邮箱 · 个人 QQ',
      destination: 'demo@qq.com · 仅只读巡检',
      instructions: '在 QQ 邮箱安全设置开启 IMAP 后生成 16 位授权码。',
      secretLabel: '授权码 / 应用专用密码',
      submitLabel: '验证并激活',
      guideUrl: 'https://wx.mail.qq.com/account#/security',
      guideLabel: '在右侧浏览器打开取码页',
      externalGuideLabel: '默认浏览器打开',
      secretarySessionId: 'chief-session',
    }))
    expect(container.textContent).toContain('在 QQ 邮箱安全设置开启 IMAP')
    await act(async () => button('在右侧浏览器打开取码页').click())
    expect(reply).toHaveBeenCalledWith({ requestId: 'mail-req', openGuide: 'builtin' })
    expect(container.querySelector('input[type="password"]')).not.toBeNull()

    await act(async () => button('默认浏览器打开').click())
    expect(reply).toHaveBeenCalledWith({ requestId: 'mail-req', openGuide: 'external' })
    expect(container.querySelector('input[type="password"]')).not.toBeNull()

    await input(container.querySelector('input[type="password"]')!, 'qq-16-char-code')
    await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(reply).toHaveBeenCalledWith({ requestId: 'mail-req', value: 'qq-16-char-code' })
    expect(container.querySelector('input')).toBeNull()

    await act(async () => receive({
      requestId: 'site-req',
      title: '登录托管站点 · 小红书',
      destination: 'xiaohongshu.com',
      mode: 'browser_login',
      submitLabel: '我已完成登录',
      guideUrl: 'https://www.xiaohongshu.com/',
      guideLabel: '在右侧浏览器打开登录页',
      secretarySessionId: 'chief-session',
    }))
    expect(container.querySelector('input[type="password"]')).toBeNull()
    await act(async () => button('我已完成登录').click())
    expect(reply).toHaveBeenCalledWith({ requestId: 'site-req', confirmed: true })
  })

  it('creates a local connection with configurable session mounting and passes active sessionId', async () => {
    configure.mockImplementation(async request =>
      request.action === 'runtimes'
        ? { status: 'completed', runtimes: [{ runtimeId: 'node', displayName: 'Node.js' }] }
        : request.action === 'stdio'
          ? { status: 'completed', connections: [{ ...connection, serverId: 'new-local', name: request.name, transport: 'stdio', configuration: { type: 'none' } }] }
          : { status: 'completed', connections: [connection] },
    )
    const saved = vi.fn()
    await act(async () => root.render(<ServiceConnectionsDialog onClose={() => {}} onSaved={saved} />))
    await input(container.querySelector('input')!, 'Local server')
    const select = async (element: HTMLSelectElement, value: string) => {
      await act(async () => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })) })
    }
    await select(container.querySelector('select[aria-label="连接方式"]')!, 'stdio')
    await select(container.querySelector('select[aria-label="运行时"]')!, 'node')
    const args = container.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(args, 'C:/my server/index.js\n--flag')
      args.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const textInputs = container.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')
    await input(textInputs[1]!, 'C:/my server')
    const mountCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(mountCheckbox.checked).toBe(true)
    await act(async () => mountCheckbox.click())
    expect(mountCheckbox.checked).toBe(false)
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(configure).toHaveBeenCalledWith(
      { action: 'stdio', name: 'Local server', runtimeId: 'node', args: ['C:/my server/index.js', '--flag'], cwd: 'C:/my server', plainEnv: [], mount: false },
      { sessionId: 'session' },
    )
    expect(saved).toHaveBeenCalledWith('new-local')
  })

  it('supports zero-preconfig one-click OAuth login, keeps cancel_auth and close clickable while authorizing, and preserves readable errors', async () => {
    let finishAuth!: (value: unknown) => void
    configure.mockImplementation(async (request: { action: string }) => {
      if (request.action === 'authenticate') return new Promise(r => { finishAuth = r })
      if (request.action === 'cancel_auth') throw new Error('OAuth callback port busy')
      return {
        status: 'completed',
        connections: [{
          ...connection,
          editable: false,
          configuration: { type: 'none' },
          authentication: { serverId: 'service', state: 'authorizing', operationId: 'op-42' },
        }],
      }
    })
    const onClose = vi.fn()
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={onClose} />))

    configure.mockResolvedValueOnce({
      status: 'completed',
      connections: [{
        ...connection,
        editable: false,
        configuration: { type: 'none' },
        authentication: { serverId: 'service', state: 'needs_auth', operationId: 'op-42' },
      }],
    })
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={onClose} />))
    await act(async () => root.unmount())
    root = createRoot(container)
    let authState: 'needs_auth' | 'authorizing' = 'needs_auth'
    configure.mockImplementation(async (request: { action: string }) => {
      if (request.action === 'authenticate') {
        authState = 'authorizing'
        return new Promise(r => { finishAuth = r })
      }
      if (request.action === 'cancel_auth') {
        throw new Error('OAuth callback port busy')
      }
      return {
        status: 'completed',
        connections: [{
          ...connection,
          editable: false,
          configuration: { type: 'none' },
          authentication: { serverId: 'service', state: authState, ...(authState === 'authorizing' ? { operationId: 'op-42' } : {}) },
        }],
      }
    })
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={onClose} />))
    expect(button('登录')).toBeDefined()
    await act(async () => button('登录').click())
    expect(configure).toHaveBeenCalledWith({ action: 'authenticate', serverId: 'service' }, { sessionId: 'session' })
    expect(button('关闭')?.disabled ?? container.querySelector<HTMLButtonElement>('header button')!.disabled).toBe(false)

    await act(async () => root.unmount())
    root = createRoot(container)
    authState = 'authorizing'
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={onClose} />))
    expect(button('取消登录').disabled).toBe(false)
    await act(async () => button('取消登录').click())
    expect(container.textContent).toContain('OAuth callback port busy')
    await act(async () => container.querySelector<HTMLButtonElement>('header button')!.click())
    expect(onClose).toHaveBeenCalledOnce()
    finishAuth?.({ status: 'cancelled' })
  })

  it('shows only credential entry (not one-click OAuth login) when a header-auth MCP needs its token', async () => {
    configure.mockResolvedValue({
      status: 'completed',
      connections: [{
        ...connection,
        name: 'GitHub',
        url: 'https://api.githubcopilot.com/mcp/',
        configuration: { type: 'header', headerName: 'Authorization', prefix: 'Bearer ' },
        authentication: { serverId: 'service', state: 'needs_auth' },
      }],
    })
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={() => {}} />))
    expect(button('填写密钥')).toBeDefined()
    expect(button('登录')).toBeUndefined()
    const patLink = container.querySelector<HTMLAnchorElement>('a[href="https://github.com/settings/personal-access-tokens/new"]')
    expect(patLink).not.toBeNull()
    expect(patLink?.textContent).toContain('创建 Fine-grained PAT')
    expect(container.textContent).toContain('无需填写 Bearer 前缀')
    await act(async () => button('填写密钥').click())
    expect(configure).toHaveBeenCalledWith(
      { action: 'credential', target: { kind: 'mcp-header', serverId: 'service' } },
      { sessionId: 'session' },
    )
  })

  it('keeps configured authentication distinct from a verified connection and routes secret input to the Host', async () => {
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={() => {}} />))
    expect(container.textContent).toContain('密钥已配置')
    expect(container.textContent).not.toContain('连接成功')
    await act(async () => button('填写密钥').click())
    expect(configure).toHaveBeenCalledWith({ action: 'credential', target: { kind: 'mcp-header', serverId: 'service' } }, { sessionId: 'session' })
  })

  it('does not silently reuse the old credential when editing the service URL', async () => {
    await act(async () => root.render(<ServiceConnectionsDialog serverId="service" onClose={() => {}} />))
    await act(async () => button('配置').click())
    const url = container.querySelector<HTMLInputElement>('input[placeholder="https://example.com/mcp"]')!
    await input(url, 'https://other.example.com/mcp')
    await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    const request = configure.mock.calls.find(([value]) => value.action === 'mcp')![0]
    expect(request).toMatchObject({ serverId: 'service', url: 'https://other.example.com/mcp', authentication: { type: 'header', headerName: 'x-api-key' } })
    expect(request.authentication).not.toHaveProperty('credentialId')
  })
})

describe('settings renderer connection and undo', () => {
  let root: Root, container: HTMLDivElement
  let request: (value: SettingsRendererRequest) => void
  let changed: (value: SettingsChangedEvent) => void
  let updated: (value: SettingsChangeUpdatedEvent) => void
  const respond = vi.fn().mockResolvedValue(true), receipt = vi.fn(), undo = vi.fn()
  const result: SettingsOperationResult = { schemaVersion: 1, kind: 'settings', status: 'changed', sessionId: 'source', values: [], changeId: 'change', changes: [{ key: 'appearance.fontScale', label: '界面缩放', before: 100, after: 110 }], units: [{ id: 'config', keys: ['appearance.fontScale'], persistence: 'committed', application: 'applied' }] }

  function Bridge() { useRendererSettingsBridge(); return null }
  function Undo() {
    const state = useSettingsChange({ id: 'call', name: 'update_settings', status: 'completed', arguments: {}, result: JSON.stringify(result) }, 'fork')
    return <><button disabled={!state.canUndo || state.busy} onClick={() => { void state.undo() }}>Undo</button><span>{state.result?.status} {state.error}</span></>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.storeState = {
      currentSessionId: 'foreground',
      thinkingDisplayMode: 'hidden',
      sessions: [{ id: 'background', metadata: { future: true } }, { id: 'foreground', metadata: { preferredThinkingDisplayMode: 'hidden' } }],
    }
    window.localStorage.clear(); respond.mockClear(); receipt.mockReset(); undo.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      onSettingsRendererRequest: (fn: typeof request) => { request = fn; return () => {} }, respondSettingsRenderer: respond, setSettingsRendererReady: vi.fn(),
      onSettingsChanged: (fn: typeof changed) => { changed = fn; return () => {} },
      onSettingsChangeUpdated: (fn: typeof updated) => { updated = fn; return () => {} }, getSettingsChange: receipt, undoSettingsChange: undo,
    } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('preserves future preference values while still allowing changes to independent known fields', async () => {
    await act(async () => root.render(<Bridge />))
    await act(async () => vi.dynamicImportSettled())
    window.localStorage.setItem('hbs-file-icon-mode', 'future-icons')
    await act(async () => request({ requestId: 'future', keys: ['appearance.fileIconMode'], write: { before: { 'appearance.fileIconMode': 'color' }, after: { 'appearance.fileIconMode': 'mono' } } }))
    expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, effectState: 'not_started', error: 'settings_preference_value_unsupported' }))
    expect(window.localStorage.getItem('hbs-file-icon-mode')).toBe('future-icons')
    window.localStorage.setItem('hbs-navigation-rail.v1', JSON.stringify({ future: true, chat: { show: 'auto', side: 'future-side' } }))
    await act(async () => request({ requestId: 'known-field', keys: ['appearance.chatNavigation.show'], write: { before: { 'appearance.chatNavigation.show': 'auto' }, after: { 'appearance.chatNavigation.show': 'off' } } }))
    expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, effectState: 'committed' }))
    expect(JSON.parse(window.localStorage.getItem('hbs-navigation-rail.v1')!)).toEqual({ future: true, chat: { show: 'off', side: 'future-side' } })
    window.localStorage.setItem('hbs-model-selector.v1', JSON.stringify({ customFuture: 42, appearance: { channelLayout: 'row', channelBarSide: 'future-edge' } }))
    await act(async () => request({ requestId: 'model-selector-layout', keys: ['appearance.modelSelector.channelLayout'], write: { before: { 'appearance.modelSelector.channelLayout': 'row' }, after: { 'appearance.modelSelector.channelLayout': 'bar' } } }))
    expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, effectState: 'committed' }))
    expect(JSON.parse(window.localStorage.getItem('hbs-model-selector.v1')!)).toMatchObject({ customFuture: 42, appearance: { channelLayout: 'bar', channelBarSide: 'future-edge' } })
  })

  it('writes through the real local preference owner and reports a later CAS conflict', async () => {
    await act(async () => root.render(<Bridge />))
    await act(async () => vi.dynamicImportSettled())
    const input = { requestId: 'write', keys: ['appearance.readingWidth'], write: { before: { 'appearance.readingWidth': 760 }, after: { 'appearance.readingWidth': 850 } } }
    await act(async () => request(input))
    expect(readReadingWidth()).toBe(850); expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, effectState: 'committed' }))
    await act(async () => request({ ...input, requestId: 'stale' }))
    expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, effectState: 'not_started', error: 'settings_changed_since_review' }))
  })

  it('applies a background session preference without changing the foreground display', async () => {
    await act(async () => root.render(<Bridge />))
    await act(async () => vi.dynamicImportSettled())
    await act(async () => changed({ keys: ['appearance.thinkingDisplayMode'], sessionId: 'background', values: { 'appearance.thinkingDisplayMode': 'expanded' } }))
    expect(mocks.storeState).toMatchObject({ thinkingDisplayMode: 'hidden', sessions: [{ id: 'background', metadata: { future: true, preferredThinkingDisplayMode: 'expanded' } }, { id: 'foreground', metadata: { preferredThinkingDisplayMode: 'hidden' } }] })
  })

  it('uses the original receipt session, waits for Main confirmation and reflects undo updates', async () => {
    receipt.mockResolvedValue(result); undo.mockResolvedValue({ ...result, status: 'undone', changeId: undefined })
    await act(async () => root.render(<Undo />))
    expect(receipt).toHaveBeenCalledWith({ changeId: 'change', sessionId: 'source' })
    expect(container.querySelector('button')?.disabled).toBe(false)
    await act(async () => container.querySelector('button')?.click())
    expect(undo).toHaveBeenCalledWith({ changeId: 'change', sessionId: 'source' }); expect(container.textContent).toContain('undone')
    expect(container.querySelector('button')?.disabled).toBe(true)
  })

  it('does not turn an unconfirmed transcript into undo authority', async () => {
    receipt.mockResolvedValue({ ...result, status: 'failed', changes: [], message: 'settings_change_missing' })
    await act(async () => root.render(<Undo />))
    expect(container.querySelector('button')?.disabled).toBe(true); expect(undo).not.toHaveBeenCalled()
  })
})

describe('desktop product address navigation', () => {
  let root: Root, container: HTMLDivElement, pending: ProductLinkRequest[], pendingFiles: ExternalFileOpenRequest[], oldBridge: PropertyDescriptor | undefined
  let available: (() => void) | undefined
  let externalFilesAvailable: (() => void) | undefined
  const acknowledge = vi.fn(async (id: string) => { pending = pending.filter(request => request.id !== id) })
  const acknowledgeExternalFile = vi.fn(async (id: string) => { pendingFiles = pendingFiles.filter(request => request.id !== id) })
  const unsubscribe = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.locale = 'zh-CN'; mocks.pathname = '/'; mocks.workspaces = []; mocks.activate.mockResolvedValue({ ok: true })
    mocks.storeState = {
      addToast: mocks.toast,
      get workspaces() { return mocks.workspaces },
      setWorkspaces: mocks.setWorkspaces,
      openWorkbenchSurface: mocks.openWorkbenchSurface,
    }
    pending = []; pendingFiles = []; available = undefined; externalFilesAvailable = undefined
    oldBridge = Object.getOwnPropertyDescriptor(window, 'workbench')
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      consumeProductLinks: async () => [...pending], acknowledgeProductLink: acknowledge,
      onProductLinkAvailable: (listener: () => void) => { available = listener; return unsubscribe },
      consumeExternalFileOpens: async () => [...pendingFiles], acknowledgeExternalFileOpen: acknowledgeExternalFile,
      onExternalFileOpenAvailable: (listener: () => void) => { externalFilesAvailable = listener; return unsubscribe },
    } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount()); container.remove()
    if (oldBridge) Object.defineProperty(window, 'workbench', oldBridge)
    else Reflect.deleteProperty(window, 'workbench')
    vi.unstubAllGlobals()
  })

  it.each(['zh-CN', 'en-US'] as const)('shows a %s mobile hint and acknowledges book/doc links without desktop navigation', async locale => {
    mocks.locale = locale
    pending = [{ id: 'book', address: 'hongbaoshu://book/fp-tide?ch=57&p=66' }, { id: 'doc', address: 'hongbaoshu://doc/tnote?page=3' }]
    await act(async () => root.render(<ProductLinkReceiver />))
    expect(mocks.toast.mock.calls).toEqual([[{ type: 'info', message: PRODUCT_LINK_MESSAGES[locale] }], [{ type: 'info', message: PRODUCT_LINK_MESSAGES[locale] }]])
    expect(mocks.navigate).not.toHaveBeenCalled(); expect(mocks.activate).not.toHaveBeenCalled()
    expect(acknowledge.mock.calls.map(([id]) => id)).toEqual(['book', 'doc'])
    await act(async () => available?.())
    expect(mocks.toast).toHaveBeenCalledTimes(2)
  })

  it('keeps existing help, settings and session destinations and ignores malformed reading addresses', async () => {
    pending = [
      { id: 'help', address: 'hongbaoshu://help/zh-CN/index.md' },
      { id: 'settings', address: 'hongbaoshu://settings/appearance#appearance.themePreset' },
      { id: 'session', address: 'hongbaoshu://session/one' },
      { id: 'invalid', address: 'hongbaoshu://doc/tnote?page=1&block=c14-p2' },
    ]
    await act(async () => root.render(<ProductLinkReceiver />))
    expect(mocks.navigate.mock.calls).toEqual([
      ['/help?path=zh-CN%2Findex.md'], ['/settings?section=appearance#appearance.themePreset'], ['/', { state: { hbsSessionId: 'one' } }],
    ])
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith({ sessionId: 'one' })
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(acknowledge.mock.calls.map(([id]) => id)).toEqual(['help', 'settings', 'session', 'invalid'])
  })

  it('opens external Markdown files in the docked right-side files panel and navigates to workbench when off-chat', async () => {
    mocks.pathname = '/settings'
    pendingFiles = [
      {
        id: 'md-1',
        status: 'ready',
        filePath: 'F:\\SampleProject\\README.md',
        relativePath: 'README.md',
        workspace: {
          id: 'ws-hbs',
          name: 'HongBaoShu',
          path: 'F:\\SampleProject',
          branch: 'feature/sample-branch',
          isGitRepo: true,
        },
      },
    ]

    await act(async () => root.render(<ProductLinkReceiver />))

    expect(mocks.setWorkspaces).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        id: 'ws-hbs',
        path: 'F:\\SampleProject',
      }),
    ])
    expect(mocks.openWorkbenchSurface).toHaveBeenCalledExactlyOnceWith('files', {
      path: 'README.md',
      workspacePath: 'F:\\SampleProject',
      independentWorkspace: true,
      directPath: true,
      fallbackWorkspace: expect.objectContaining({
        id: 'ws-hbs',
        path: 'F:\\SampleProject',
      }),
      placement: 'docked',
    })
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/')
    expect(acknowledgeExternalFile).toHaveBeenCalledExactlyOnceWith('md-1')

    pendingFiles = [
      {
        id: 'md-err',
        status: 'error',
        filePath: 'F:\\missing.md',
        message: '目标路径不是可打开的 Markdown 文件。',
      },
    ]
    await act(async () => externalFilesAvailable?.())
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
      type: 'error',
      message: '目标路径不是可打开的 Markdown 文件。',
    })
    expect(acknowledgeExternalFile).toHaveBeenCalledWith('md-err')
  })
})

// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserCompanionRequest, HbsBrowserCompanionState } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserImportInspection, BrowserUserDataRequest } from '@shared/browser/browserUserData'
import { BrowserAccountUiContext, type BrowserAccountUi } from './BrowserAccountWorkflowContext'
import { BrowserAccountWorkflowOverlay, BrowserLoginNotice } from './BrowserAccountWorkflowUi'
import { BrowserCompanionDialog } from './BrowserCompanionDialog'
import { BrowserImportDialog } from './BrowserImportDialog'
import { BrowserUserDataSettings } from './BrowserUserDataSettings'

vi.mock('./useBrowserServiceText', () => ({ useBrowserServiceText: () => (value: string) => value }))
vi.mock('@/i18n/usePrototypeText', () => ({ usePrototypeText: () => (value: string) => value }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => {} }))
vi.mock('./browserPresentationState', () => ({ showBrowserPage: vi.fn(async () => 'displayed') }))

describe('BrowserAccountWorkflowUi', () => {
  let root: Root | undefined
  let element: HTMLDivElement | undefined

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = undefined
    element?.remove()
    element = undefined
    vi.unstubAllGlobals()
  })

  async function render(value: BrowserAccountUi, content = <BrowserAccountWorkflowOverlay sessionId="source" />) {
    element = document.createElement('div'); document.body.append(element); root = createRoot(element)
    await act(async () => root!.render(<BrowserAccountUiContext.Provider value={value}>{content}</BrowserAccountUiContext.Provider>))
  }

  const prompt = { id: 'request', caller: { sessionId: 'child', rootSessionId: 'source', turnId: 'turn', callId: 'call', workspaceId: 'workspace', actor: 'agent-task' as const, label: 'Synthetic child task' }, origin: 'https://example.test', purpose: 'Read synthetic business page', phase: 'approval' as const, accountId: 'first', accounts: [{ id: 'first', alias: 'First alias' }, { id: 'second', alias: 'Second alias' }] }

  it('does not treat a selected account or checkbox as approval and sends an explicit chosen account', async () => {
    const run = vi.fn(async () => {})
    await render({ state: { logins: [prompt], offers: [] }, run, busy: false, error: '' })
    expect(element?.textContent).toContain('Synthetic child task'); expect(run).not.toHaveBeenCalled()
    await act(async () => { const select = element!.querySelector('select')!; select.value = 'second'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => ([...element!.querySelectorAll('button')].find(button => button.textContent === '确认使用') as HTMLButtonElement).click())
    expect(run).toHaveBeenCalledWith({ method: 'approve', id: 'request', accountId: 'second', submit: true })
  })

  it('keeps private login actions in the originating chat and shows waiting without a browser backdrop', async () => {
    const run = vi.fn(async () => {})
    await render({ state: { logins: [{ ...prompt, phase: 'private', target: { engine: 'headless', sessionId: 'child', connectionId: 'connection', tabId: 'private' } }], offers: [] }, run, busy: false, error: '' }, <BrowserLoginNotice sessionId="source" visible />)
    expect(element?.textContent).toContain('等待你完成网站登录或验证'); expect(element?.querySelector('.hbs-browser-settings-backdrop')).toBeNull()
    await act(async () => ([...element!.querySelectorAll('button')].find(button => button.textContent === '登录已完成，交回 AI') as HTMLButtonElement).click())
    expect(run).toHaveBeenCalledWith({ method: 'finish', id: 'request' })
  })

  it('shows a non-blocking top-right save bubble for captured credentials and saves without a modal backdrop', async () => {
    const run = vi.fn(async () => {})
    const saveRequest = vi.fn(async () => ({ accounts: [], cards: [], addresses: [], defaultLoginPolicy: { mode: 'ask', origins: [] } }))
    window.workbench = {
      browserAccountWorkflowRequest: vi.fn(async () => ({
        kind: 'account',
        input: { origin: 'https://github.com', site: 'GitHub', alias: 'octocat', username: 'octocat@example.com', password: 'SYNTHETIC_PASSWORD' },
      })),
      browserUserDataRequest: saveRequest,
    } as unknown as typeof window.workbench

    await render({
      state: {
        logins: [],
        offers: [{ id: 'offer-1', target: { engine: 'embedded', tabId: 'tab-1' }, origin: 'https://github.com', kind: 'account', update: false, sessionId: 'source' }],
      },
      run,
      busy: false,
      error: '',
    })

    expect(element?.querySelector('.hbs-browser-settings-backdrop')).toBeNull()
    expect(element?.querySelector('.hbs-browser-save-bubble')?.textContent).toContain('octocat@example.com')

    const eyeBtn = element!.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!
    expect(eyeBtn).toBeTruthy()
    await act(async () => eyeBtn.click())
    expect(element?.textContent).toContain('SYNTHETIC_PASSWORD')

    const saveBtn = [...element!.querySelectorAll('button')].find(btn => btn.textContent === '保存')!
    await act(async () => saveBtn.click())
    expect(saveRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'saveAccount',
      input: expect.objectContaining({ origin: 'https://github.com', username: 'octocat@example.com', password: 'SYNTHETIC_PASSWORD' }),
    }))
    expect(run).toHaveBeenCalledWith({ method: 'dismissOffer', id: 'offer-1' })
  })
})

describe('BrowserCompanionDialog', () => {
  let node: HTMLDivElement
  let root: Root
  let companionState: HbsBrowserCompanionState
  const companionRequest = vi.fn<(input: HbsBrowserCompanionRequest) => Promise<HbsBrowserCompanionState>>()
  const userDataRequest = vi.fn<(input: BrowserUserDataRequest) => Promise<unknown>>()
  const close = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    node = document.createElement('div')
    document.body.append(node)
    root = createRoot(node)
    close.mockReset()
    companionState = {
      extensionId: 'jojboemgiaciopjhfckcifdkmlbifpac',
      extensionDir: 'C:\\Users\\demo\\AppData\\Local\\HongBaoShu\\browser-companion\\extension',
      browserDetected: { chrome: true, edge: true },
      registrations: { chrome: 'missing', edge: 'missing' },
      profiles: [],
    }
    vi.spyOn(HTMLDialogElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 100, 100))
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } },
      close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } },
    })
    companionRequest.mockReset().mockImplementation(async input => {
      if (input.action === 'install_host') {
        companionState = {
          ...companionState,
          registrations: { chrome: 'registered', edge: 'registered' },
        }
      } else if (input.action === 'disconnect_profile') {
        companionState = {
          ...companionState,
          profiles: companionState.profiles.filter(profile => profile.profileId !== input.profileId),
        }
      }
      return companionState
    })
    userDataRequest.mockReset().mockImplementation(async input => {
      if (input.method === 'listImportSources') {
        return { sources: [{ id: 'chrome:Default', browser: 'chrome', name: '默认', history: true }] }
      }
      if (input.method === 'inspectImportSource') {
        const inspection: BrowserImportInspection = {
          passwords: { status: 'ready', importable: 0, appBound: 5 },
          cookies: { status: 'locked', importable: 0, appBound: 0 },
          history: { status: 'ready', records: 2 },
        }
        return { inspection }
      }
      return { imported: null }
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        browserCompanionRequest: companionRequest,
        browserUserDataRequest: userDataRequest,
      },
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const findButton = (label: string) => [...node.querySelectorAll('button')].find(btn => btn.textContent?.includes(label))!

  it('loads status, registers native host and exports extension, reveals folder, and disconnects an online profile', async () => {
    companionState.profiles = [{
      profileId: 'prof-1',
      profileName: 'Chrome · 1234abcd',
      browser: 'chrome',
      allowNewTabs: false,
      tabs: [{
        target: { engine: 'companion', profileId: 'prof-1', tabId: '42' },
        browser: 'chrome',
        profileName: 'Chrome · 1234abcd',
        url: 'https://mail.google.com/',
        title: 'Gmail',
        active: true,
        windowId: 1,
        managed: false,
        documentRevision: 1,
        phase: 'waiting',
      }],
    }]

    await act(async () => root.render(<BrowserCompanionDialog onClose={close} />))
    expect(node.querySelector('dialog')?.open).toBe(true)
    expect(companionRequest).toHaveBeenCalledWith({ action: 'status' })
    expect(node.textContent).toContain('已配对在线')
    expect(node.textContent).toContain('Chrome · 1234abcd')
    expect(node.textContent).toContain('Gmail')

    await act(async () => findButton('一键注册本机桥并导出扩展').click())
    expect(companionRequest).toHaveBeenCalledWith({ action: 'install_host', browsers: ['chrome', 'edge'] })
    expect(companionRequest).toHaveBeenCalledWith({ action: 'export_extension' })
    expect(node.textContent).toContain('已注册')

    await act(async () => findButton('打开扩展文件夹').click())
    expect(companionRequest).toHaveBeenCalledWith({ action: 'reveal_extension_dir' })

    await act(async () => findButton('断开').click())
    expect(companionRequest).toHaveBeenCalledWith({ action: 'disconnect_profile', profileId: 'prof-1' })
    expect(node.textContent).toContain('尚未连接到 Chrome / Edge 伴侣扩展')
  })

  it('hides the companion pairing shortcut inside BrowserImportDialog even when stores are locked or v20-protected', async () => {
    await act(async () => root.render(<BrowserImportDialog onClose={close} />))
    expect(findButton('免关浏览器：改用 Chrome / Edge 伴侣扩展直连…')).toBeUndefined()
  })

  it('auto-registers native host on open when unpaired and sanitizes IPC errors', async () => {
    await act(async () => root.render(<BrowserCompanionDialog onClose={close} />))
    expect(companionRequest).toHaveBeenNthCalledWith(1, { action: 'status' })
    expect(companionRequest).toHaveBeenNthCalledWith(2, { action: 'install_host', browsers: ['chrome', 'edge'] })
    expect(node.textContent).toContain('已注册')
    expect(node.textContent).toContain('重新同步本机桥并导出扩展')

    companionRequest.mockRejectedValueOnce(new Error("Error invoking remote method 'browser-workbench:companion': Error: companion_integrity_failed #< CLIXML <Objs></Objs>"))
    await act(async () => {
      findButton('重新同步本机桥并导出扩展').click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const alert = node.querySelector('[role="alert"]')
    expect(alert?.textContent).toBe('companion_integrity_failed')
    expect(alert?.textContent).not.toContain('Error invoking remote method')
  })

  it('does not show Chrome DevTools as connected until real verification succeeds, and allows explicit connection testing', async () => {
    const devtoolsApi = vi.fn()
    devtoolsApi.mockImplementation(async (input: { action: string }) => {
      if (input.action === 'status') {
        return {
          ok: true,
          value: {
            installed: true,
            enabled: true,
            installationId: 'ext-devtools',
            serverId: 'ext-mcp:chrome-devtools',
            mode: 'autoConnect',
            connection: {
              state: 'target_missing',
              verified: false,
              summary: '未检测到 Chrome 远程调试入口',
              detail: '尚未在 Chrome 配置目录找到 DevToolsActivePort。',
            },
          },
        }
      }
      if (input.action === 'test') {
        return {
          ok: true,
          value: {
            installed: true,
            enabled: true,
            installationId: 'ext-devtools',
            serverId: 'ext-mcp:chrome-devtools',
            mode: 'autoConnect',
            connection: {
              state: 'connected',
              verified: true,
              summary: '已连接 · 直连本机 Chrome（2 个页面）',
              targetPort: 9222,
              pageCount: 2,
            },
          },
        }
      }
      return { ok: false, error: { code: 'unavailable', message: 'unexpected' } }
    })

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        browserCompanionRequest: companionRequest,
        browserUserDataRequest: userDataRequest,
        extensionsConfigureChromeDevtoolsMcp: devtoolsApi,
      },
    })

    await act(async () => root.render(<BrowserCompanionDialog onClose={close} />))
    const banner = node.querySelector('section[aria-label*="Google 官方 Chrome DevTools"]')!
    expect(banner.classList.contains('is-online')).toBe(false)
    expect(banner.classList.contains('is-warning')).toBe(true)
    expect(banner.textContent).toContain('未连接 · 未检测到 Chrome 调试入口')
    expect(banner.textContent).toContain('DevToolsActivePort')

    const testBtn = findButton('测试连接')
    expect(testBtn).toBeTruthy()
    expect(testBtn.disabled).toBe(false)

    await act(async () => {
      testBtn.click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(devtoolsApi).toHaveBeenCalledWith({ action: 'test' })
    expect(banner.classList.contains('is-online')).toBe(true)
    expect(banner.textContent).toContain('已连接 · 直连本机 Chrome')
    expect(banner.textContent).toContain('当前 2 个页面')
  })
})

describe('BrowserImportDialog', () => {
  let node: HTMLDivElement, root: Root, inspection: BrowserImportInspection
  const request = vi.fn<(input: BrowserUserDataRequest) => Promise<unknown>>()
  const close = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    node = document.createElement('div'); document.body.append(node); root = createRoot(node)
    close.mockReset()
    inspection = { passwords: { status: 'ready', importable: 0, appBound: 3 }, cookies: { status: 'locked', importable: 0, appBound: 0 }, history: { status: 'ready', records: 3 } }
    vi.spyOn(HTMLDialogElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 100, 100))
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } },
      close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } },
    })
    request.mockReset().mockImplementation(async input => {
      if (input.method === 'listImportSources') return { sources: [{ id: 'edge:Default', browser: 'edge', name: '默认', history: true }] }
      if (input.method === 'inspectImportSource') return { inspection }
      if (input.method === 'importBrowserData' && input.sourceId === 'csv') return { imported: null }
      return { imported: { passwords: 0, cookies: 0, history: 3, skipped: 1, issues: [] } }
    })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { browserUserDataRequest: request } })
  })

  afterEach(async () => {
    await act(async () => root.unmount()); node.remove()
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
    vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  const render = () => act(async () => root.render(<BrowserImportDialog onClose={close} />))
  const button = (value: string) => [...node.querySelectorAll('button')].find(item => item.textContent === value)!
  const toggle = (kind: string) => node.querySelector<HTMLButtonElement>('[role=switch][aria-label="' + kind + '"]')!
  const click = (target: HTMLButtonElement) => act(async () => target.click())

  it('isolates locked stores, rechecks the selected profile and opens CSV only on an explicit action', async () => {
    await render()
    expect(node.querySelector('dialog')?.open).toBe(true)
    expect(node.textContent).toContain('3 条受应用绑定加密（v20）保护')
    expect(toggle('Cookie（网站登录状态）').disabled).toBe(true)
    expect(toggle('已保存的密码').disabled).toBe(true)
    await click(button('重新检测'))
    expect(request.mock.calls.filter(([input]) => input.method === 'inspectImportSource')).toHaveLength(2)
    await click(button('改从导出的 CSV 文件导入完整密码…'))
    expect(request).toHaveBeenCalledWith({ method: 'importBrowserData', sourceId: 'csv', history: false, passwords: true, cookies: false })
    await click(toggle('浏览记录')); expect(button('导入').disabled).toBe(true)
    await click(toggle('浏览记录')); await click(button('导入'))
    expect(request).toHaveBeenCalledWith({ method: 'importBrowserData', sourceId: 'edge:Default', history: true, passwords: false, cookies: false })
    expect(node.querySelector('[role=status]')?.textContent).toContain('3 条浏览记录')
    await click(button('完成')); expect(close).toHaveBeenCalledOnce()
  })

  it('reflects the importable counts supplied by the host and submits only checked categories', async () => {
    inspection.passwords = { status: 'ready', importable: 4, appBound: 1 }
    inspection.cookies = { status: 'ready', importable: 2, appBound: 0 }
    await render()
    expect(node.textContent).toContain('可导入 4 条 · 1 条受 v20 保护将跳过')
    for (const label of ['已保存的密码', 'Cookie（网站登录状态）']) {
      expect(toggle(label).disabled).toBe(false)
      expect(toggle(label).getAttribute('aria-checked')).toBe('true')
    }
    await click(toggle('浏览记录')); await click(button('导入'))
    expect(request).toHaveBeenCalledWith({ method: 'importBrowserData', sourceId: 'edge:Default', history: false, passwords: true, cookies: true })
  })

  it('dismisses on a backdrop press and release but retains a drag starting inside the dialog', async () => {
    await render()
    const dialog = node.querySelector('dialog')!
    const point = (type: string, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: x })
      Object.defineProperty(event, 'pointerId', { value: 1 })
      dialog.dispatchEvent(event)
    }
    expect(dialog.getAttribute('closedby')).toBe('any')
    await act(async () => { point('pointerdown', 30); point('pointerup', 4) })
    expect(close).not.toHaveBeenCalled()
    await act(async () => { point('pointerdown', 4); point('pointerup', 4) })
    expect(close).toHaveBeenCalledOnce()
  })

  it('keeps an in-progress import open and the CSV selection independent of profile inspection', async () => {
    await render()
    const select = node.querySelector('select')!
    await act(async () => { select.value = 'csv'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(toggle('已保存的密码').getAttribute('aria-checked')).toBe('true')
    expect(toggle('浏览记录').disabled).toBe(true)
    expect(node.querySelector('.hbs-browser-import-notice')).toBeNull()
    let finish!: () => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ imported: null }) }))
    await click(button('导入'))
    const dialog = node.querySelector('dialog')!
    expect(dialog.getAttribute('closedby')).toBe('none')
    await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })))
    expect(close).not.toHaveBeenCalled()
    await act(async () => finish())
    expect(dialog.getAttribute('closedby')).toBe('any')
  })
})

describe('BrowserUserDataSettings', () => {
  let root: Root
  let element: HTMLDivElement
  const request = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    request.mockReset()
    request.mockResolvedValue({ accounts: [], cards: [], addresses: [], defaultLoginPolicy: { mode: 'ask', origins: [] } })
    window.workbench = { browserUserDataRequest: request, browserWorkbenchGetState: async () => ({ activeTabId: null }) } as unknown as typeof window.workbench
    element = document.createElement('div'); document.body.append(element); root = createRoot(element)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    element.remove()
    vi.unstubAllGlobals()
  })

  async function click(label: string) {
    const button = [...element.querySelectorAll('button')].find(button => button.textContent === label)!
    expect(button).toBeTruthy()
    await act(async () => button.click())
  }

  async function input(label: string, value: string) {
    const field = element.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    expect(field).toBeTruthy()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('keeps expiry as local time in the calendar and stores only a confirmed ISO timestamp', async () => {
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings /></MemoryRouter>))
    await click('AI 登录规则')
    await click('编辑')
    const field = element.querySelector<HTMLInputElement>('input[type=datetime-local]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '2026-12-13T06:08')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => field.click())
    const panel = element.querySelector('hbs-date-panel')!
    expect(panel.closest('[aria-label="AI 登录规则"]')).not.toBeNull()
    await act(async () => panel.querySelector<HTMLElement>('[data-iso-date="2026-12-14"]')!.click())
    expect(field.value).toBe('2026-12-13T06:08')
    await act(async () => panel.querySelector<HTMLButtonElement>('.hbs-date-apply')!.click())
    expect(field.value).toBe('2026-12-14T06:08')
    await click('保存')
    expect(request.mock.calls.find(([value]) => value.method === 'setDefaultPolicy')?.[0]).toMatchObject({
      policy: { expiresAt: new Date(2026, 11, 14, 6, 8).toISOString() },
    })
  })

  it('shows the import action on accounts and the authentication card only for protected data', async () => {
    window.workbench.browserWorkbenchGetPreferences = vi.fn().mockResolvedValue({ requireOsAuthForAutofill: true })
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings /></MemoryRouter>))
    const auth = () => element.querySelector('.hbs-browser-settings-list .hbs-browser-settings-row [aria-label="填充或查看密码前验证身份"]')
    expect(auth()).toBeTruthy()
    expect(element.querySelector('[role=search]')?.textContent).toContain('从浏览器导入')
    await click('银行卡')
    expect(auth()).toBeTruthy()
    expect(element.querySelector('[role=search]')?.textContent).not.toContain('从浏览器导入')
    await click('地址与联系信息')
    expect(auth()).toBeNull()
    expect(element.querySelector('[role=search]')?.textContent).not.toContain('从浏览器导入')
  })

  it('saves synthetic card data with CVV only when the user selects persistent storage', async () => {
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings /></MemoryRouter>))
    await click('银行卡'); await click('添加银行卡'); await input('卡号', '4111111111111111'); await input('持卡人', 'TEST ONLY'); await input('有效期', '12/29'); await input('安全码', '123')
    const checkbox = element.querySelector<HTMLInputElement>('input[type=checkbox]')!; expect(checkbox.checked).toBe(false)
    await act(async () => checkbox.click()); await click('保存')
    expect(request.mock.calls.find(([value]) => value.method === 'saveCard')?.[0]).toMatchObject({ input: { number: '4111111111111111', cvv: '123', saveCvv: true } })
  })

  it('retains a failed secret-edit draft and exposes its specific error without a fake success', async () => {
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings /></MemoryRouter>))
    await click('添加账号'); await input('网站地址', 'https://example.test'); await input('账号', 'synthetic'); await input('密码', 'TEST_ONLY')
    request.mockImplementation(async value => { if (value.method === 'saveAccount') throw new Error('本机加密不可用'); return { accounts: [], cards: [], addresses: [], defaultLoginPolicy: { mode: 'ask', origins: [] } } })
    await click('保存'); expect(element.querySelector<HTMLInputElement>('[aria-label="密码"]')?.value).toBe('TEST_ONLY'); expect(element.textContent).toContain('本机加密不可用')
  })

  it('lets the user dismiss an expired automatic save offer without leaving an empty overlay', async () => {
    const close = vi.fn()
    window.workbench.browserAccountWorkflowRequest = vi.fn(async () => { throw new Error('browser_save_offer_expired') })
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings offerId="expired" onOfferClosed={close} /></MemoryRouter>))
    expect(element.querySelector('[role=dialog]')?.textContent).toContain('这次保存提示已失效')
    await click('关闭'); expect(close).toHaveBeenCalledOnce()
  })

  it('renders tel input for phone numbers and saves phone-only contact entries without street address', async () => {
    await act(async () => root.render(<MemoryRouter><BrowserUserDataSettings /></MemoryRouter>))
    await click('地址与联系信息')
    await click('添加地址')
    const phoneField = element.querySelector<HTMLInputElement>('input[aria-label="电话"]')!
    expect(phoneField.type).toBe('tel')
    await input('姓名', '陈敏')
    await input('电话', '13600136000')
    await click('保存')
    expect(request.mock.calls.find(([value]) => value.method === 'saveAddress')?.[0]).toMatchObject({
      method: 'saveAddress',
      input: { name: '陈敏', phone: '13600136000', line1: '' },
    })
  })
})

// SPDX-License-Identifier: MPL-2.0
import { act, Profiler, StrictMode, useRef, type PropsWithChildren } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createIdleComputerUseStatusSnapshot,
  type ComputerUseControlRequest,
  type ComputerUseControlResult,
  type ComputerUseStatusSnapshot,
} from '@shared/computer-use/computerUseState'
import type { ProviderConfigUpdate, RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { SUPPORTED_APP_LOCALES } from '@shared/i18n/core'
import { PROJECT_MEMORY_RELATIVE_PATH, type ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import type { WorkspaceCollectionEditCommit, WorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import type { WorkspaceContextSummarySnapshot } from '@shared/workspace/workspaceContextSummary'
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'
import type { CapabilityCatalog, CapabilityCatalogRequest } from '@shared/workspace/capabilityPolicy'
import type { WorkspaceGitTrustState } from '@shared/workspace/workspaceGitTrust'
import { acceptComputerUseState, resetComputerUseStateForTesting } from '@/features/computer-use/computerUseState'
import { OnboardingCoachmark } from '@/features/workbench/OnboardingCoachmark'
import {
  armOnboardingCoachmarks,
  dismissAgentConfigOnboardingTip,
  dismissPredictionOnboardingTip,
  markOnboardingFirstMessageSent,
  useOnboardingCoachmarks,
} from '@/features/workbench/onboardingCoachmarks'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { DesktopActivity } from '../chat/DesktopActivity'
import { WorkbenchFileActionsProvider } from '../workbench/WorkbenchFileActions'
import { ComputerUseStatusCapsule } from './ComputerUseStatusCapsule'
import { FirstRunWelcome } from './FirstRunWelcome'
import { ProjectMemoryDocument } from './ProjectMemoryDocument'
import { PrototypeUiProvider } from './PrototypeUi'
import { PrototypeNavigationSync, resolvePrototypeRoute } from './usePrototypeNavigation'
import { WELCOME_GREETING_BY_LOCALE } from './WelcomeGreetingTicker'
import { WorkspaceCollectionsProvider as CollectionsOwner, useWorkspaceCollections } from './WorkspaceCollections'
import { WorkspaceContextSummarySection } from './WorkspaceContextSummarySection'
import { WorkspaceGitTrustSettings } from './WorkspaceGitTrustSettings'
import { WorkspaceMemorySettings, type WorkspaceMemoryTarget } from './WorkspaceMemorySettings'

const mocks = vi.hoisted(() => ({
  activate: vi.fn(),
  beginDraft: vi.fn(),
  send: vi.fn(),
  control: vi.fn(),
  overrideUi: false,
  ui: { notify: vi.fn(), confirm: vi.fn(), tip: () => ({ enter() {}, leave() {} }) },
}))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsAppWindowActions: () => ({}),
  useHbsSessionActions: () => ({ activate: mocks.activate, beginDraft: mocks.beginDraft }),
  useHbsConversationActions: () => ({ send: mocks.send }),
}))
vi.mock('./PrototypeUi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PrototypeUi')>()
  return {
    ...actual,
    usePrototypeUi: () => (mocks.overrideUi ? mocks.ui : actual.usePrototypeUi()),
  }
})

describe('FirstRunWelcome onboarding flow', () => {
  let container: HTMLDivElement, root: Root, completed: boolean
  let providers: Record<string, RendererApiProviderConfig>
  const read = vi.fn(async () => ({ account: { firstRunCompleted: completed } }))
  const update = vi.fn(async () => { completed = true })
  const loadConfig = vi.fn(async () => ({ providers }))
  const save = vi.fn(async (patch: ProviderConfigUpdate) => {
    const previous = providers[patch.provider] ?? { apiKeys: [], legacyContextWindowOverridesPresent: false }
    const saved = { ...previous, apiKeys: [...previous.apiKeys, ...(patch.apiKeyMutations ?? []).map((k) => ({ id: k.id, name: k.name, enabled: true, configured: true as const }))] }
    providers[patch.provider] = saved
    return saved
  })
  const catalog = vi.fn(async ({ provider }: { provider: string }) => ({
    provider, status: 'ready',
    models: [{ id: 'model-a', displayName: 'Model A' }, { id: 'model-b', displayName: 'Model B' }] as Array<{ id: string; displayName: string; releaseDate?: string; modelVersion?: string; shutdownDate?: string; availability?: 'removed' }>,
    enabledModelIds: ['model-a'], updatedAt: 1, checkedAt: 1,
  }))

  const button = (label: string) => {
    const result = [...container.querySelectorAll('button')].find((item) => item.textContent === label)
    if (!result) throw new Error('Missing button: ' + label)
    return result
  }
  const click = (label: string) => act(async () => button(label).click())
  const chooseProtocol = (value: string) => {
    const select = container.querySelector<HTMLSelectElement>('select')!
    return act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  const input = (selector: string, value: string) => {
    const el = container.querySelector<HTMLInputElement>(selector)!
    return act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  const mount = (key = 0, showOnEveryLaunch = false) =>
    act(async () => root.render(<FirstRunWelcome key={key} showOnEveryLaunch={showOnEveryLaunch}><div>Workbench</div></FirstRunWelcome>))

  beforeEach(() => {
    window.localStorage.clear(); completed = false; providers = {}; mocks.overrideUi = false
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getProductBootstrap: read, updateProductBootstrap: update, loadConfig, updateConfig: save, readProviderModelCatalog: catalog })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(() => { act(() => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('enables the lineup but waits for an explicit chat choice and preserves it on refresh', async () => {
    const models = [
      { id: 'deepseek-asr', displayName: 'DeepSeek ASR', capabilities: ['stt'] },
      { id: 'deepseek-v4-pro', displayName: 'DeepSeek-V4-Pro', capabilities: ['chat'] },
      { id: 'deepseek-flash', displayName: 'DeepSeek-V4.1-Flash', capabilities: ['chat'] },
      { id: 'deepseek-tts', displayName: 'DeepSeek TTS', capabilities: ['tts'] },
    ]
    const response = { provider: 'deepseek', status: 'ready', models, enabledModelIds: ['deepseek-asr'], updatedAt: 1, checkedAt: 1 }
    catalog.mockResolvedValueOnce(response)
    await mount(); await click('继续'); await input('#welcome-key', 'test-key'); await click('保存并继续')
    const checked = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')]
    expect(checked()).toHaveLength(4)
    expect(container.textContent).toContain('DeepSeek V4 模型家族')
    expect(container.textContent).toContain('语音转写')
    expect(container.textContent).toContain('语音合成')
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2)
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    expect(container.textContent).toContain('请选择默认对话模型')
    expect(button('完成配置').disabled).toBe(true)
    const flash = container.querySelector<HTMLInputElement>('input[type="radio"][aria-label*="V4.1-Flash"]')!
    const toggleFlash = () => act(async () => flash.closest('.first-run-models__row')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    await act(async () => flash.click())
    await toggleFlash()
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    expect(button('完成配置').disabled).toBe(true)
    await toggleFlash()
    expect(flash.checked).toBe(false)
    await act(async () => flash.click())
    const help = container.querySelector<HTMLButtonElement>('button[aria-label="允许调用"]')!
    await act(async () => help.focus())
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('语音转写 · DeepSeek ASR')
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('实时对话 · 未配置')
    await act(async () => checked().find(box => box.closest('label')?.textContent?.includes('ASR'))!.click())
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('语音转写 · 未配置')
    expect(checked()).toHaveLength(3)
    catalog.mockResolvedValueOnce({ ...response, models: [...models, { id: 'new-model', displayName: 'New' }] })
    await click('刷新模型')
    await click('完成配置')
    expect(save).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'deepseek-flash', initializeChatDefaults: true,
      modelAllowlist: [], modelAllowlistMode: 'implicit', modelPolicy: { selection: { preset: 'recommended', excluded: ['deepseek-asr'] } } })
    expect(useWorkbenchStore.getState().selectedModel).toBe('api_deepseek::deepseek-flash')
  })

  it('finishes a speech-only first run without changing the chat selection', async () => {
    const prior = useWorkbenchStore.getState().selectedModel
    const models = [{ id: 'deepseek-asr', displayName: 'ASR', capabilities: ['stt'] }]
    catalog.mockResolvedValueOnce({ provider: 'deepseek', status: 'ready', models, enabledModelIds: [], updatedAt: 1, checkedAt: 1 })
    await mount(); await click('继续'); await input('#welcome-key', 'fixture'); await click('保存并继续')
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    await click('保存专项模型，暂不配置对话')
    expect(save).toHaveBeenLastCalledWith({ provider: 'deepseek', modelAllowlist: [], modelAllowlistMode: 'implicit',
      modelPolicy: { selection: { preset: 'recommended' } } })
    expect(useWorkbenchStore.getState().selectedModel).toBe(prior)
  })

  it('does not promote a speech model when the last chat model is unchecked', async () => {
    const models = [
      { id: 'deepseek-tts', displayName: 'DeepSeek TTS', capabilities: ['tts'] },
      { id: 'deepseek-flash', displayName: 'DeepSeek-V4.1-Flash', capabilities: ['chat'] },
    ]
    catalog.mockResolvedValueOnce({ provider: 'deepseek', status: 'ready', models, enabledModelIds: [], updatedAt: 1, checkedAt: 1 })
    await mount(); await click('继续'); await input('#welcome-key', 'test-key'); await click('保存并继续')
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    expect(button('完成配置').disabled).toBe(true)
    const chat = container.querySelector('input[type="radio"]')!.closest('.first-run-models__row')!
    await act(async () => chat.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    expect(container.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(1)
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    await click('保存专项模型，暂不配置对话')
    expect(save).toHaveBeenLastCalledWith({ provider: 'deepseek', modelAllowlist: [], modelAllowlistMode: 'implicit',
      modelPolicy: { selection: { preset: 'recommended', excluded: ['deepseek-flash'] } } })
  })

  it('defers setup cleanly, supports Linux basic storage notice, dev relaunch flag, pending load, and write retry', async () => {
    let finishPending!: (value: { account: { firstRunCompleted: boolean } }) => void
    read.mockImplementationOnce(() => new Promise((r) => { finishPending = r }))
    await mount(); expect(container.textContent).toBe('')
    await act(async () => finishPending({ account: { firstRunCompleted: true } }))
    expect(container.textContent).toBe('Workbench')

    vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.assign(window.workbench, { platform: 'linux', getProductBootstrap: async () => ({ ...await read(), linuxBasicStorage: true }) })
    await mount(1)
    expect(container.querySelector('main')?.textContent).toBe('鸿宝书欢迎使用继续')
    expect(loadConfig).not.toHaveBeenCalled()
    await click('继续'); expect(container.textContent).toContain('当前 Linux 会话未使用系统密钥环')
    await click('稍后配置'); expect(container.textContent).not.toContain('系统密钥环')
    update.mockRejectedValueOnce(new Error('write failed'))
    await click('开始使用'); expect(container.querySelector('[role="alert"]')).toBeTruthy()
    await click('开始使用'); expect(update).toHaveBeenCalledWith({ account: { firstRunCompleted: true } })
    expect(container.textContent).toBe('Workbench')
    expect(JSON.parse(window.localStorage.getItem('hbs.onboarding.coachmarks.v1') ?? '{}')).toEqual({ agentConfigTip: 'pending', predictionTip: 'armed' })

    update.mockClear()
    await mount(2, true); await click('继续'); await click('稍后配置'); await click('开始使用')
    expect(update).not.toHaveBeenCalled()
  })

  it('plays opening/celebration animations, saves credentials once, supports protocol overrides, test connection, and OAuth sign-in', async () => {
    vi.stubGlobal('CanvasRenderingContext2D', class {})
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    let nextFrame = 6
    const request = vi.fn(() => ++nextFrame), cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', request); vi.stubGlobal('cancelAnimationFrame', cancel)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) { return { canvas: this } as CanvasRenderingContext2D })
    const opening = await import('@/components/brand/productLogoOpening')
    const createOpening = vi.spyOn(opening, 'createProductLogoOpening').mockResolvedValue(vi.fn())
    const celebration = await import('@/components/brand/productLogoCelebration')
    const createCelebration = vi.spyOn(celebration, 'createProductLogoCelebration').mockResolvedValue(vi.fn())

    const testProviderConnection = vi.fn(async () => ({ success: true, message: 'OK', modelCount: 12, checkedAt: 1 }))
    const loginProviderOAuth = vi.fn(async () => {
      providers['openai-codex'] = { displayName: 'OpenAI Codex', authType: 'oauth', oauthConfigured: true, oauthAccounts: [{ id: 'acct-1', name: 'Personal', enabled: true }], apiKeys: [], legacyContextWindowOverridesPresent: false }
      return { success: true, message: 'ok' }
    })
    Object.assign(window.workbench, { testProviderConnection, loginProviderOAuth, cancelProviderOAuthLogin: vi.fn(async () => {}) })
    providers.custom = { displayName: '内部渠道', apiKeys: [], legacyContextWindowOverridesPresent: false }

    await mount(); await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[data-playback="intro"] canvas')).toBeTruthy()
    await click('继续'); expect(cancel).toHaveBeenCalledWith(7)
    expect(container.querySelector('input[value="custom"]')?.closest('label')?.querySelector('.first-run-providers__logo')?.textContent).toBe('内')

    await input('#welcome-key', 'fixture-credential'); await click('保存并继续')
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'deepseek', apiKeyMutations: [expect.objectContaining({ action: 'replace', apiKey: 'fixture-credential' })] }))
    await act(async () => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click())
    await click('返回'); await click('保存并继续'); expect(save).toHaveBeenCalledTimes(1)
    await click('完成配置'); await act(async () => { await vi.dynamicImportSettled() })
    expect(save).toHaveBeenLastCalledWith({ provider: 'deepseek', modelAllowlist: [], modelAllowlistMode: 'implicit', modelPolicy: { selection: { preset: 'recommended', pinned: ['model-b'] } }, model: 'model-b', initializeChatDefaults: true })
    expect(createOpening).toHaveBeenCalledTimes(1); expect(createCelebration).toHaveBeenCalledTimes(1)
    await click('开始使用'); expect(container.textContent).toBe('Workbench')

    completed = false; save.mockClear()
    await mount(3); await click('继续')
    await act(async () => container.querySelector<HTMLInputElement>('input[value="openai"]')!.click())
    await input('#welcome-key', 'sk-test-openai')
    await act(async () => container.querySelector<HTMLElement>('details summary')!.click())
    await input('#welcome-endpoint', 'https://relay.example.com/v1')
    expect(container.querySelector<HTMLSelectElement>('select')?.options[0]?.textContent).toBe('自动（Chat Completions）')
    await click('测试连接')
    expect(testProviderConnection).toHaveBeenCalledExactlyOnceWith({ provider: 'openai', force: true, draft: { baseUrl: 'https://relay.example.com/v1', openaiProtocol: 'auto', apiKey: 'sk-test-openai' } })
    await click('订阅登录'); await click('浏览器登录')
    expect(loginProviderOAuth).toHaveBeenCalledWith('openai-codex', { method: 'browser', operationId: expect.any(String) })
    expect(container.querySelector('h1')?.textContent).toBe('选择启用的模型')
    await click('返回'); expect(container.textContent).toContain('1 个账号')
  })

  it('handles custom channels, duplicate key errors, offline manual model IDs, delisted defaults, and newest-first family groups', async () => {
    await mount(); await click('继续')
    await act(async () => container.querySelector<HTMLInputElement>('input[value="openai"]')!.click())
    await input('#welcome-key', 'test-openai-draft'); await click('自定义')
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="API 协议说明"]')!.click())
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('Responses')
    await input('#welcome-channel-name', 'DeepSeek'); await input('#welcome-endpoint', 'https://gateway.example/tenant/v1')
    await input('#welcome-key', 'test-gateway-key'); await chooseProtocol('anthropic_messages')
    await click('返回'); expect(container.querySelector<HTMLInputElement>('#welcome-key')?.value).toBe('test-openai-draft')
    await click('自定义'); await click('保存并继续')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ provider: expect.stringMatching(/^custom-/), displayName: 'DeepSeek', baseUrl: 'https://gateway.example/tenant/v1', openaiProtocol: 'anthropic_messages' }))

    save.mockClear()
    await mount(1); await click('继续'); await input('#welcome-key', 'first-key')
    await act(async () => container.querySelector<HTMLInputElement>('input[name="welcome-provider"][value="google"]')!.click())
    expect(container.querySelector<HTMLInputElement>('#welcome-key')?.value).toBe('')
    await input('#welcome-key', 'dup-key'); save.mockRejectedValueOnce(new Error('config_api_key_duplicate_credential'))
    await click('保存并继续'); expect(container.querySelector('[role="alert"]')?.textContent).toContain('此密钥已存在')

    providers.anthropic = { apiKeys: [{ id: 'saved', name: 'Saved', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false }
    catalog.mockRejectedValueOnce(new Error('offline'))
    await mount(2); await click('继续')
    await act(async () => container.querySelector<HTMLInputElement>('input[name="welcome-provider"][value="anthropic"]')!.click())
    await click('保存并继续'); await input('input[type="search"]', 'private-model')
    await click('添加模型「private-model」')
    expect(container.querySelector('input[type="radio"]:checked')).toBeNull()
    expect(button('完成配置').disabled).toBe(true)
    await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"]')!.click())
    await click('完成配置')
    expect(save).toHaveBeenLastCalledWith({ provider: 'anthropic', model: 'private-model', modelAllowlist: [], modelAllowlistMode: 'implicit', modelPolicy: { selection: { preset: 'recommended', pinned: ['private-model'] } }, initializeChatDefaults: true })

    providers.openai = { apiKeys: [{ id: 'saved', name: 'Saved', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false, defaultModel: 'previous', modelAllowlist: ['previous', 'private'] }
    catalog.mockResolvedValueOnce({ provider: 'openai', status: 'ready', models: [{ id: 'previous', displayName: 'Previous', availability: 'removed' }], enabledModelIds: ['previous', 'private'], updatedAt: 1, checkedAt: 1 })
    await mount(3); await click('继续')
    await act(async () => container.querySelector<HTMLInputElement>('input[value="openai"]')!.click())
    await click('保存并继续')
    expect(container.querySelector<HTMLInputElement>('input[type="radio"][aria-label="将 Previous 设为默认模型"]')!.disabled).toBe(true)
    expect(button('完成配置').disabled).toBe(true)
    await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"][aria-label="将 private 设为默认模型"]')!.click())
    await click('完成配置')
    expect(save).toHaveBeenLastCalledWith({ provider: 'openai', model: 'private', modelAllowlist: ['previous', 'private'], modelAllowlistMode: 'explicit', initializeChatDefaults: true })

    providers.openai = { apiKeys: [{ id: 'saved', name: 'Saved', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false }
    catalog.mockResolvedValueOnce({
      provider: 'openai', status: 'ready',
      models: [{ id: 'o3-2025-04-16', displayName: 'o3-2025-04-16', releaseDate: '2025-04-16' }, { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', releaseDate: '2026-10-01' }, { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', releaseDate: '2026-10-01' }],
      enabledModelIds: ['gpt-6.2-sol'], updatedAt: 1, checkedAt: 1,
    })
    await mount(4); await click('继续')
    await act(async () => container.querySelector<HTMLInputElement>('input[value="openai"]')!.click())
    await click('保存并继续')
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('.first-run-models__group-toggle')]
    expect(toggles.map((el) => el.querySelector('.first-run-models__group-title')?.textContent)).toEqual(['GPT-6.2 模型家族', 'o3 模型家族'])
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('true')
    await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"][aria-label="将 GPT-6.2 Astra 设为默认模型"]')!.click())
    await click('完成配置')
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'openai', model: 'gpt-6.2-astra' }))
  })

  it('rotates greeting ticker respecting reduced motion, switches system language, and adjusts live typography', async () => {
    vi.useFakeTimers()
    try {
      await mount()
      const currentLine = () => container.querySelector('[data-greeting-locale]')
      expect(currentLine()?.textContent).toBe(WELCOME_GREETING_BY_LOCALE['zh-CN'])
      const seen = new Set<string>([currentLine()!.getAttribute('data-greeting-locale')!])
      for (let i = 0; i < SUPPORTED_APP_LOCALES.length - 1; i += 1) {
        await act(async () => { vi.advanceTimersByTime(i === 0 ? 3040 : 2400) })
        seen.add(currentLine()!.getAttribute('data-greeting-locale')!)
        await act(async () => { vi.advanceTimersByTime(640) })
      }
      expect(seen.size).toBe(SUPPORTED_APP_LOCALES.length)

      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
      await mount(2)
      const staticLocale = currentLine()!.getAttribute('data-greeting-locale')
      await act(async () => { vi.advanceTimersByTime(12000) })
      expect(currentLine()!.getAttribute('data-greeting-locale')).toBe(staticLocale)
    } finally { vi.useRealTimers() }

    const setLocalePreference = vi.fn(async (pref: string) => pref)
    const listSystemFonts = vi.fn(async () => ['Microsoft YaHei UI', 'Bahnschrift', 'Georgia'])
    Object.assign(window.workbench, { getLocalePreference: vi.fn(async () => 'system'), getSystemLanguages: vi.fn(async () => ['zh-CN', 'en-US']), setLocalePreference, listSystemFonts })
    await act(async () => root.render(<I18nProvider><FirstRunWelcome><div>Workbench</div></FirstRunWelcome></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('.first-run-prefs__trigger--lang')!.click())
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.first-run-prefs__popover--lang button')].find((i) => i.textContent === 'English')!.click())
    expect(setLocalePreference).toHaveBeenCalledWith('en-US'); expect(button('Continue')).toBeTruthy()

    await act(async () => container.querySelector<HTMLButtonElement>('.first-run-prefs__trigger--typo')!.click())
    expect(listSystemFonts).toHaveBeenCalledTimes(1)
    await click('16px'); expect(update).toHaveBeenCalledWith({ appearance: { uiFontSize: 16 } })
    await input('.first-run-typo__search input', 'georgia'); await click('Georgia')
    expect(update).toHaveBeenLastCalledWith({ appearance: { uiFontFamily: 'Georgia' } })
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('.first-run-prefs__popover--typo')).toBeNull()
  })
})

describe('ComputerUseStatusCapsule and PrototypeNavigationSync', () => {
  let root: Root, container: HTMLDivElement
  const makeSnapshot = (overrides: Partial<ComputerUseStatusSnapshot>): ComputerUseStatusSnapshot => ({
    ...createIdleComputerUseStatusSnapshot({ supported: true, pluginReady: true, revision: 1, updatedAt: 100 }), ...overrides,
  })

  beforeEach(() => {
    window.localStorage.clear(); mocks.overrideUi = false
    mocks.activate.mockReset().mockImplementation(async ({ sessionId }: { sessionId: string }) => { useWorkbenchStore.setState({ currentSessionId: sessionId }); return { ok: true } })
    mocks.beginDraft.mockReset().mockImplementation(async () => { useWorkbenchStore.setState({ currentSessionId: null }); return { ok: true } })
    mocks.send.mockReset().mockResolvedValue({ ok: true }); mocks.control.mockReset()
    resetComputerUseStateForTesting(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      computerUseGetState: async () => createIdleComputerUseStatusSnapshot({ supported: true, pluginReady: true, revision: 0 }),
      computerUseControl: (req: ComputerUseControlRequest): Promise<ComputerUseControlResult> => mocks.control(req),
      onComputerUseStateChanged: () => () => {},
    })
    useWorkbenchStore.setState({ ...initialState, activeView: 'chat', currentSessionId: 'session-active' })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); resetComputerUseStateForTesting(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  it('gates DesktopActivity preview by owning call and drives ComputerUseStatusCapsule pause/resume/stop controls', async () => {
    const readPreview = vi.fn().mockResolvedValue('data:image/webp;base64,AAAA')
    Object.assign(window.workbench, { computerUsePreview: readPreview })
    await act(async () => root.render(<MemoryRouter><I18nProvider><PrototypeUiProvider><DesktopActivity calls={[{ id: 'call', name: 'observe', status: 'completed', arguments: {} }]} childSessions={[]} sessionId="session-active" /></PrototypeUiProvider></I18nProvider></MemoryRouter>))
    const updateCu = (state: Partial<ComputerUseStatusSnapshot>) => act(async () => acceptComputerUseState(makeSnapshot({ status: 'running', sessionId: 'session-active', rootSessionId: 'session-active', turnId: 'turn', callId: 'call', previewId: 'f1', ...state })))
    await updateCu({ revision: 2, callId: 'else' }); await updateCu({ revision: 3, sessionId: 'other' })
    expect(readPreview).not.toHaveBeenCalled()
    await updateCu({ revision: 4 }); expect(readPreview).toHaveBeenCalledWith('f1')
    expect(container.querySelector('.hbs-desktop-activity .hbs-cu-capsule')).toBeNull()
    await updateCu({ revision: 5, status: 'paused' }); expect(container.querySelector('.hbs-activity-preview')?.getAttribute('data-phase')).toBe('paused')
    await updateCu({ revision: 6, status: 'idle' }); expect(container.querySelector('.hbs-desktop-activity')).toBeNull()

    function LocationProbe() { return <output data-location>{useLocation().pathname}</output> }
    await act(async () => root.render(<MemoryRouter initialEntries={['/settings']}><I18nProvider><PrototypeUiProvider><ComputerUseStatusCapsule /><LocationProbe /></PrototypeUiProvider></I18nProvider></MemoryRouter>))
    expect(container.querySelector('.hbs-cu-capsule')).toBeNull()
    await act(async () => acceptComputerUseState(makeSnapshot({ revision: 7, status: 'running', sessionId: 'child-session', rootSessionId: 'root-session', targetWindowTitle: 'Calculator' })))
    const capsule = container.querySelector<HTMLElement>('.hbs-cu-capsule')!
    expect(capsule.getAttribute('data-hbs-window-drag')).toBe('false'); expect(capsule.textContent).toContain('Calculator')

    mocks.control.mockResolvedValueOnce({ snapshot: makeSnapshot({ revision: 8, status: 'paused', sessionId: 'child-session', rootSessionId: 'root-session', targetWindowTitle: 'Calculator' }), requiresContinuationTurn: false })
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="暂停桌面操控"]')!.click())
    expect(mocks.control).toHaveBeenCalledWith({ action: 'pause', sessionId: 'root-session' })

    mocks.control.mockResolvedValueOnce({ snapshot: makeSnapshot({ revision: 9, status: 'idle' }), requiresContinuationTurn: true })
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="继续桌面操控"]')!.click())
    expect(mocks.activate).toHaveBeenCalledWith({ sessionId: 'root-session' }); expect(container.querySelector('[data-location]')?.textContent).toBe('/')
    expect(mocks.send).toHaveBeenCalledWith({ target: { kind: 'session', sessionId: 'root-session' }, text: '请先观察当前窗口状态并继续刚才未完成的操作。' })

    await act(async () => acceptComputerUseState(makeSnapshot({ revision: 10, status: 'running', sessionId: 'root-session', rootSessionId: 'root-session', targetWindowTitle: 'Calculator' })))
    mocks.control.mockResolvedValueOnce({ snapshot: makeSnapshot({ revision: 11, status: 'idle' }), requiresContinuationTurn: false })
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="结束操控桌面"]')!.click())
    expect(mocks.control).toHaveBeenLastCalledWith({ action: 'stop', sessionId: 'root-session' }); expect(container.querySelector('.hbs-cu-capsule')).toBeNull()

    await act(async () => acceptComputerUseState(makeSnapshot({ revision: 12, status: 'idle', cameras: [{ sessionId: 'cam-session', names: ['USB Cam'], active: 'USB Cam' }] })))
    const cameraCapsule = container.querySelector<HTMLElement>('.hbs-cu-capsule-dock > .hbs-cu-capsule[data-status="camera-active"]')!
    expect(cameraCapsule).not.toBeNull()
    expect(cameraCapsule.textContent).toContain('USB Cam')
    mocks.control.mockResolvedValueOnce({ snapshot: makeSnapshot({ revision: 13, status: 'idle', cameras: [] }), requiresContinuationTurn: false })
    await act(async () => cameraCapsule.querySelector<HTMLButtonElement>('button')!.click())
    expect(mocks.control).toHaveBeenLastCalledWith({ action: 'revoke-camera', sessionId: 'cam-session' })
    expect(container.querySelector('.hbs-cu-capsule')).toBeNull()
  })

  it('syncs PrototypeNavigationSync routes, retired /memory, back/forward session ownership, StrictMode settings, and extension routes', async () => {
    const committed = vi.fn()
    await act(async () => root.render(<MemoryRouter initialEntries={['/agent']}><Profiler id="nav" onRender={committed}><PrototypeNavigationSync /></Profiler></MemoryRouter>))
    expect(useWorkbenchStore.getState().activeView).toBe('agent'); expect(committed).toHaveBeenCalledTimes(1)

    function Screen() {
      const location = useLocation(), navigate = useNavigate()
      return <>
        <PrototypeNavigationSync />
        <output data-view={resolvePrototypeRoute(location.pathname).view}>{location.pathname}{location.search}</output>
        <button onClick={() => { useWorkbenchStore.setState({ currentSessionId: 'session-b' }); navigate('/', { state: { hbsSessionId: 'session-b' } }) }}>切换会话</button>
        <button onClick={() => navigate(-1)}>后退</button><button onClick={() => navigate(1)}>前进</button>
        <button onClick={() => useWorkbenchStore.getState().setActiveView('files')}>打开文件</button>
      </>
    }
    const mountRoute = async (path: string) => { await act(async () => root.render(null)); await act(async () => root.render(<StrictMode><MemoryRouter initialEntries={[path]}><Screen /></MemoryRouter></StrictMode>)) }
    const click = (label: string) => act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!.click())

    await mountRoute('/memory'); expect(container.querySelector('output')?.dataset.view).toBe('chat')
    useWorkbenchStore.setState({ activeView: 'chat', currentSessionId: 'session-a' })
    await mountRoute('/'); await click('切换会话'); expect(useWorkbenchStore.getState().currentSessionId).toBe('session-b')
    await click('后退'); expect(useWorkbenchStore.getState().currentSessionId).toBe('session-a')
    await click('前进'); expect(useWorkbenchStore.getState().currentSessionId).toBe('session-b')

    await mountRoute('/settings?section=appearance'); expect(container.querySelector('output')?.textContent).toBe('/settings?section=appearance')
    await click('打开文件'); expect(container.querySelector('output')?.textContent).toBe('/files')
    await mountRoute('/apps/installed-one/notebook'); await click('打开文件')
    expect(container.querySelector('output')?.textContent).toBe('/apps/installed-one/notebook')
  })
})

describe('WorkspaceCollections editor transactions and collection management', () => {
  const base: Workspace = { id: 'base', name: 'Base', path: 'F:/base', branch: 'main', isGitRepo: true, hasChanges: true, changedFiles: 4 }
  const added: Workspace = { id: 'added', name: 'Added', path: 'F:/added', branch: 'feature/added', isGitRepo: true, hasChanges: false, changedFiles: 0 }
  let root: Root, container: HTMLDivElement, snapshot: WorkspaceCollectionsSnapshot, nextEdit: number
  const begin = vi.fn(), select = vi.fn(), cancel = vi.fn(), commit = vi.fn(), legacyRegister = vi.fn(), readMemory = vi.fn(), readFile = vi.fn()

  function CollectionsProvider({ children }: PropsWithChildren) {
    return <I18nProvider><MemoryRouter><WorkbenchFileActionsProvider><CollectionsOwner>{children}</CollectionsOwner></WorkbenchFileActionsProvider></MemoryRouter></I18nProvider>
  }
  function Harness({ upperMenu = false, onUpperKey }: { upperMenu?: boolean; onUpperKey?: () => void }) {
    const collections = useWorkspaceCollections()
    return <>
      <button onClick={() => collections.open()}>新建</button>
      <button onClick={() => collections.open(base.id)}>编辑</button>
      <button onClick={() => collections.open(base.id, { memorySessionId: 'task' })}>工作树设置</button>
      <button onClick={() => { void collections.openMemory({ workspacePath: base.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH }) }}>活动中的文件</button>
      <button onClick={() => { void collections.remove(base.id) }}>删除Base</button>
      {collections.entries.map((e) => <div data-collection={e.id} key={e.id}>{e.name}:{e.roots.map((r) => r.path).join(',')}</div>)}
      {upperMenu && <div role="menu" aria-label="Upper menu" style={{ position: 'fixed', zIndex: 140 }} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onUpperKey?.() } }}><button>Upper choice</button></div>}
    </>
  }

  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
  const click = async (label: string) => {
    const btn = buttons().find((item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label)
    expect(btn, label).toBeDefined(); await act(async () => { btn!.focus(); btn!.click() })
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.clearAllMocks(); mocks.overrideUi = true; nextEdit = 0
    snapshot = { schemaVersion: 1, collections: [] }
    useWorkbenchStore.setState({ ...initialState, workspaces: [base], currentWorkspace: base })
    begin.mockImplementation(async () => ({ editId: `edit-${++nextEdit}` }))
    select.mockResolvedValue({ selectionId: 'selected-added', path: added.path, name: added.name, projectMemoryEnabled: true })
    readMemory.mockResolvedValue({ workspaceId: base.id, workspacePath: base.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'missing' })
    readFile.mockResolvedValue({ content: '# Memory', isText: true, readMode: 'full', lastModifiedAt: 1 })
    cancel.mockResolvedValue(undefined)
    commit.mockImplementation(async (input: WorkspaceCollectionEditCommit) => {
      const hasAdded = input.roots.some((r) => 'selectionId' in r)
      const workspaceIds = hasAdded ? [added.id] : input.roots.flatMap((r) => ('workspaceId' in r ? [r.workspaceId] : []))
      snapshot = { schemaVersion: 1, collections: [{ id: 'collection', name: input.name, workspaceIds }] }
      return { snapshot, workspaces: [{ id: base.id, name: base.name, path: base.path, branch: base.branch }, ...(hasAdded ? [added] : [])] }
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN', readWorkspaceCollections: async () => snapshot, onWorkspaceCollectionsChanged: () => () => undefined,
      beginWorkspaceCollectionEdit: begin, selectWorkspaceCollectionPath: select, cancelWorkspaceCollectionEdit: cancel, commitWorkspaceCollectionEdit: commit,
      selectAndRegisterWorkspace: legacyRegister, readProjectMemory: readMemory, readWorkspaceFile: readFile,
      readWorkspaceGitTrust: async () => ({ directoryPath: base.path, trustPath: base.path, isGitRepository: true, needsTrust: false, configured: false }),
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<CollectionsProvider><Harness /></CollectionsProvider>))
  })
  afterEach(async () => { mocks.overrideUi = false; await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('owns focus/Tab/Escape with upper-menu yielding, cancels drafts cleanly, and commits/retries picked directories', async () => {
    const trigger = buttons().find((b) => b.textContent === '新建')!
    await click('新建')
    const dialog = document.querySelector<HTMLElement>('[data-hbs-modal="workspace"]')!
    const input = dialog.querySelector<HTMLInputElement>('input')!, allButtons = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    expect(document.activeElement).toBe(input)
    const sendKey = (target: HTMLElement, key: string, shiftKey = false) => act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })) })
    allButtons.at(-1)!.focus(); await sendKey(allButtons.at(-1)!, 'Tab'); expect(document.activeElement).toBe(allButtons[0])
    await sendKey(allButtons[0]!, 'Tab', true); expect(document.activeElement).toBe(allButtons.at(-1))

    const upperKey = vi.fn()
    await act(async () => root.render(<CollectionsProvider><Harness upperMenu onUpperKey={upperKey} /></CollectionsProvider>))
    const upper = buttons().find((b) => b.textContent === 'Upper choice')!; upper.focus(); await sendKey(upper, 'Escape')
    expect(upperKey).toHaveBeenCalledOnce(); expect(cancel).not.toHaveBeenCalled()

    await act(async () => root.render(<CollectionsProvider><Harness /></CollectionsProvider>))
    await act(async () => document.querySelector<HTMLButtonElement>('.hbs-workspaceeditor-empty-dropzone')!.click())
    expect(document.querySelector('[data-screen-label="工作区设置"]')?.textContent).toContain('F:/added')
    input.focus(); await sendKey(input, 'Escape')
    expect(document.querySelector('.hbs-workspaceeditor-choice')?.textContent).toContain('Added')
    await click('继续编辑')
    expect(cancel).not.toHaveBeenCalled()
    input.focus(); await sendKey(input, 'Escape')
    await click('放弃修改')
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ editId: 'edit-1' }); expect(document.activeElement).toBe(trigger)
    expect(useWorkbenchStore.getState().workspaces).toEqual([base])

    commit.mockRejectedValueOnce(new Error('保存失败'))
    await click('新建'); await click('添加文件夹'); await click('创建工作区')
    expect(mocks.ui.notify).toHaveBeenCalledWith('保存失败', 'error')
    await click('创建工作区'); expect(commit).toHaveBeenCalledTimes(2)
    expect(useWorkbenchStore.getState().workspaces).toEqual([base, added])
  })

  it('stages memory toggle drafts, handles unreadable preferences, worktree memory, activity memory links, sidebar switching, and removal', async () => {
    select.mockResolvedValueOnce({ selectionId: 'selected-added', path: added.path, name: added.name, projectMemoryError: 'project_memory_preferences_invalid' })
    await click('新建'); await click('添加文件夹')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('project_memory_preferences_invalid')
    expect(document.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true)
    await click('创建工作区')
    expect(commit).toHaveBeenCalledWith({ editId: 'edit-1', name: 'Added', slots: ['builtin.chat'], roots: [{ selectionId: 'selected-added' }] })

    await click('新建'); await click('添加文件夹'); await click('启用记忆'); await click('创建工作区')
    expect(commit).toHaveBeenLastCalledWith({ editId: 'edit-2', name: 'Added', slots: ['builtin.chat'], roots: [{ selectionId: 'selected-added', projectMemoryEnabled: false }] })

    useWorkbenchStore.setState({ sessionWorktrees: { task: { ...base, kind: 'worktree', baseWorkspaceId: base.id, path: 'F:/private/task', sessionId: 'task' } } })
    readMemory.mockResolvedValue({ workspaceId: base.id, workspacePath: 'F:/private/task', sessionId: 'task', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready' })
    await click('工作树设置'); await click('启用记忆'); await click('保存')
    expect(commit.mock.calls.at(-1)?.[0]).toMatchObject({ roots: [{ workspaceId: base.id }], worktreeMemory: [{ workspaceId: base.id, sessionId: 'task', enabled: false }] })

    await click('活动中的文件'); expect(document.querySelector('[data-hbs-modal="ed"]')?.textContent).toContain('MEMORY.md'); await click('关闭')
    let finishStale!: (value: unknown) => void
    readMemory.mockReturnValueOnce(new Promise((r) => { finishStale = r }))
    await click('活动中的文件'); await click('编辑')
    await act(async () => finishStale({ workspaceId: base.id, workspacePath: base.path, relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready' }))
    expect(document.querySelector('[data-hbs-modal="ed"]')).toBeNull(); expect(document.querySelector('[data-hbs-modal="workspace"]')).not.toBeNull()

    useWorkbenchStore.setState({ workspaces: [base, added] })
    await act(async () => root.render(<CollectionsProvider><Harness /></CollectionsProvider>))
    await click('添加文件夹')
    const addedNav = document.querySelector<HTMLButtonElement>(`[data-workspace-sidebar-id="${added.id}"]`)!
    await act(async () => addedNav.click()); await click('继续编辑')
    expect(document.querySelector<HTMLInputElement>('input[aria-label="工作区名称"]')?.value).toBe('Base')
    await act(async () => addedNav.click()); await click('放弃修改')
    expect(document.querySelector<HTMLInputElement>('input[aria-label="工作区名称"]')?.value).toBe('Added')
    await click('取消')

    snapshot = { schemaVersion: 1, collections: [] }
    const deleteCollection = vi.fn().mockResolvedValue({ snapshot: { schemaVersion: 1, collections: [] }, workspaces: [{ id: added.id, name: added.name, path: added.path, branch: added.branch }] })
    useWorkbenchStore.setState({ ...initialState, workspaces: [base, added], currentWorkspace: base, preferredWorkspaceCollectionId: base.id, sessions: [{ id: 's1', title: 'Keep me', createdAt: 1, updatedAt: 2, messageCount: 1, workspacePath: base.path }] })
    Object.assign(window.workbench, { deleteWorkspaceCollection: deleteCollection, activateWorkspace: vi.fn().mockResolvedValue(added) })
    await act(async () => root.render(null)); await act(async () => root.render(<CollectionsProvider><Harness /></CollectionsProvider>))
    await click('删除Base')
    expect(deleteCollection).toHaveBeenCalledWith({ id: base.id }); expect(useWorkbenchStore.getState().currentWorkspace?.id).toBe(added.id)
    expect(useWorkbenchStore.getState().sessions.map((s) => s.id)).toEqual(['s1'])
  })

  it('defers workspace context, isolates read errors, preserves panels, and can save the previous workspace on switch', async () => {
    const summary = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ folders: [{ key: 'base', workspaceId: 'base', workspacePath: base.path, folderName: base.name,
        instructions: { present: true, estimatedTokens: 111 }, memory: { enabled: true, status: 'ready', estimatedTokens: 100 },
        pinnedDocuments: { estimatedTokens: 0, entries: [] }, assets: { skills: [], skillTokens: 0, mcpServers: [] } }] })
    Object.assign(window.workbench, { readWorkspaceContextSummary: summary })
    await act(async () => { useWorkbenchStore.setState({ workspaces: [base, added] }) })
    await click('编辑')
    const dialog = document.querySelector<HTMLElement>('[data-hbs-modal="workspace"]')!
    const active = () => dialog.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
    const saveButton = dialog.querySelector<HTMLButtonElement>('.hbs-workspaceeditor-btn-save')!
    expect(saveButton.disabled).toBe(true)
    expect([...dialog.querySelectorAll('[role="tab"]')].map(t => t.textContent)).toEqual(['常规', '上下文', '工具', '技能', 'MCP'])
    expect(summary).not.toHaveBeenCalled()
    await click('启用记忆'); expect(saveButton.disabled).toBe(false)
    await click('启用记忆'); expect(saveButton.disabled).toBe(true)
    await act(async () => dialog.querySelector('[role="tab"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(active().textContent).toContain('offline')
    await click('重试')
    await click('工程约定 · 展开 1 项 · ~111 tok')
    expect(active().textContent).toContain('AGENTS.md')
    active().scrollTop = 67
    await click('常规'); await click('启用记忆'); await click('上下文')
    expect(active().textContent).toContain('AGENTS.md')
    expect(active().textContent).toContain('项目记忆~0 tok')
    expect(active().scrollTop).toBe(67)
    expect(summary).toHaveBeenCalledTimes(2)
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-workspace-sidebar-id="added"]')!.click())
    await act(async () => document.querySelector<HTMLButtonElement>('.hbs-workspaceeditor-choice .hbs-workspaceeditor-btn-save')!.click())
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ id: 'base', roots: [{ workspaceId: 'base', projectMemoryEnabled: false }] }))
    expect(document.querySelector<HTMLInputElement>('input[aria-label="工作区名称"]')!.value).toBe('Added')
  })

  const surfaces = [{ id: 'chat', name: '主对话' }, { id: 'design', name: '设计 · 画布' }]
  const activePanel = () => document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
  const row = (id: string) => activePanel().querySelector<HTMLElement>(`[data-capability-id="${id}"]`)!
  const chooseSurface = async (value: string) => {
    const select = activePanel().querySelector<HTMLSelectElement>('select[aria-label="工作面"]')!
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  const chooseTiming = async (id: string, index: number) => {
    await act(async () => row(id).querySelector<HTMLButtonElement>('.workspace-capability-time')!.click())
    const menu = document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
    expect([...menu].some(option => option.textContent?.includes('全局'))).toBe(true)
    await act(async () => menu[index]!.click())
  }

  it('stages a restricted skill in the current workspace and submits it only on save', async () => {
    Object.assign(window.workbench, { readWorkspaceCapabilities: async () => ({ surfaces, items: [
      { kind: 'skill', id: 'images', name: '商品主图检查', enabled: false, outsideScope: true, reason: '未纳入此工作区' },
    ] }) })
    await click('编辑')
    await click('技能')
    expect(activePanel().textContent).not.toContain('商品主图检查')
    await act(async () => activePanel().querySelector<HTMLButtonElement>('[aria-label="添加技能"]')!.click())
    await click('商品主图检查')
    expect(row('images').textContent).toContain('保存后纳入')
    expect(commit).not.toHaveBeenCalled()
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    await click('保存')
    expect(commit.mock.calls[0]![0].includeSkillIds).toEqual(['images'])
  })

  it('keeps workspace timing per surface and restores only the timing even when the skill has been turned off', async () => {
    const read = vi.fn(async ({ kind, surface }: CapabilityCatalogRequest): Promise<CapabilityCatalog> => ({
      surfaces, items: [
        { kind, id: 'review', name: '设计评审', enabled: true, timing: surface === 'chat' ? 'lookup' : 'start', descriptionTokens: 78 },
        { kind, id: 'blocked', name: '视频分镜', enabled: false, timing: 'start', reason: '此工作面未开放' },
        { kind, id: 'private', name: '私有技能', enabled: true, status: '我选用时提供简介' },
      ],
    }))
    let invalidate!: () => void
    Object.assign(window.workbench, { readWorkspaceCapabilities: read, onSkillPresentationChanged: (fn: () => void) => { invalidate = fn } })
    await click('编辑')
    expect(read).not.toHaveBeenCalled()
    await click('技能')
    expect(read).toHaveBeenCalledExactlyOnceWith({ collectionId: 'base', workspaceId: 'base', kind: 'skill', surface: 'chat' })
    expect(row('blocked').querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true)
    expect(row('private').querySelector('.workspace-capability-time')).toBeNull()
    const timing = row('review').querySelector<HTMLButtonElement>('.workspace-capability-time')!
    await act(async () => timing.click())
    expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toContain('模型查找时提供简介')
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(timing)
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await chooseTiming('review', 0)
    expect(row('review').textContent).toContain('恢复全局')
    await click('上下文')
    expect(activePanel().querySelector('.workspace-opening-skills')?.textContent).toContain('~78 tok')
    await click('技能'); expect(read).toHaveBeenCalledTimes(1)
    await chooseSurface('design')
    expect(row('review').textContent).not.toContain('恢复全局')
    await chooseTiming('review', 2)
    await chooseSurface('chat')
    expect(row('review').textContent).toContain('会话开始时提供简介')
    await act(async () => row('review').querySelector<HTMLButtonElement>('[role="switch"]')!.click())
    await click('恢复全局')
    expect(row('review').textContent).not.toContain('恢复全局')
    expect(row('review').querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('false')
    await act(async () => invalidate())
    expect(row('review').querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('false')
    await click('保存')
    expect(commit.mock.calls[0]![0].capabilityRules).toEqual([
      { kind: 'skill', id: 'review', surface: 'chat', enabled: false },
      { kind: 'skill', id: 'review', surface: 'design', timing: 'manual' },
    ])
  })

  it('ignores obsolete catalog responses and saves only local changes alongside existing overrides', async () => {
    let finishLate!: (value: CapabilityCatalog) => void
    const read = vi.fn(async ({ kind, surface }: CapabilityCatalogRequest): Promise<CapabilityCatalog> => {
      if (kind === 'mcp') return { surfaces, items: [{ kind, id: 'docs', name: '文档', enabled: true, status: '尚未连接' }] }
      if (surface === 'design') return new Promise(resolve => { finishLate = resolve })
      return { surfaces, items: [{ kind, id: 'file_read', name: '读取文件', enabled: true, timing: 'start' }] }
    })
    const existing = { kind: 'skill' as const, id: 'another-skill', surface: 'chat', timing: 'manual' as const }
    snapshot = { schemaVersion: 1, collections: [{ id: 'col', name: 'Project', workspaceIds: [base.id], capabilityRules: [existing] }] }
    Object.assign(window.workbench, { readWorkspaceCapabilities: read })
    await act(async () => root.render(null))
    await act(async () => root.render(<CollectionsProvider><Harness /></CollectionsProvider>))
    await click('编辑'); await click('工具'); await chooseSurface('design')
    await chooseSurface('chat')
    await act(async () => finishLate({ surfaces, items: [] }))
    expect(row('file_read')).toBeTruthy()
    await chooseTiming('file_read', 1)
    expect(row('file_read').textContent).toContain('模型查找时提供参数')
    await chooseTiming('file_read', 0)
    expect(row('file_read').textContent).not.toContain('恢复全局')
    expect(document.querySelector<HTMLButtonElement>('.hbs-workspaceeditor-btn-save')!.disabled).toBe(true)
    await chooseTiming('file_read', 1)
    read.mockRejectedValueOnce(new Error('offline'))
    await click('MCP'); expect(activePanel().textContent).toContain('offline')
    await click('重试'); expect(row('docs').textContent).toContain('尚未连接')
    expect(row('docs').querySelector('.workspace-capability-time')).toBeNull()
    await act(async () => row('docs').querySelector<HTMLButtonElement>('[role="switch"]')!.click())
    await click('保存')
    expect(commit.mock.calls[0]![0]).toMatchObject({ id: 'col', capabilityRules: [
      existing,
      { kind: 'tool', id: 'file_read', surface: 'chat', timing: 'lookup' },
      { kind: 'mcp', id: 'docs', surface: 'chat', enabled: false },
    ] })
  })
})

describe('ProjectMemoryDocument & workspace panel settings', () => {
  const status: ProjectMemoryStatus = { workspaceId: 'base', workspacePath: 'F:/base', relativePath: PROJECT_MEMORY_RELATIVE_PATH, status: 'ready', enabled: true }
  const original = '# Decisions\r\n\r\nKeep **formatting**.\r\n\r\n- One\r\n- Two\r\n'
  const file = (content = original, lastModifiedAt = 12): WorkspaceFileContent => ({
    path: PROJECT_MEMORY_RELATIVE_PATH, absolutePath: `F:/base/${PROJECT_MEMORY_RELATIVE_PATH}`, content, lastModifiedAt,
    kind: 'text', extension: '.md', mimeType: 'text/markdown', byteLength: content.length, encoding: 'utf8', encodingConfidence: 'certain', encodingSource: 'utf8', isText: true, isPreviewable: true, readMode: 'full',
  })
  let root: Root, container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.clearAllMocks(); mocks.overrideUi = true
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { mocks.overrideUi = false; await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('edits ProjectMemoryDocument with selection retention, Ctrl+S, conflict guard, file menu, and relocated creation', async () => {
    const read = vi.fn().mockResolvedValue(file()), write = vi.fn().mockImplementation(async (_r, _p, c) => file(c, 13)), close = vi.fn()
    const copyPath = vi.fn().mockResolvedValue(undefined), openPath = vi.fn().mockResolvedValue({ ok: true }), revealPath = vi.fn().mockResolvedValue({ ok: true }), fileAction = vi.fn().mockResolvedValue({ ok: true })
    mocks.ui.confirm.mockResolvedValue(false)
    vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { writeText: copyPath } })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile: read, writeWorkspaceFile: write, openPathInSystem: openPath, revealPathInSystem: revealPath, workspaceUserFileAction: fileAction })

    const renderDoc = (value = status) => act(async () => root.render(<MemoryRouter><WorkbenchFileActionsProvider><ProjectMemoryDocument status={value} onClose={close} /></WorkbenchFileActionsProvider></MemoryRouter>))
    const click = async (label: string) => { const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((v) => v.textContent === label || v.getAttribute('aria-label') === label)!; expect(btn, label).toBeDefined(); await act(async () => btn.click()) }
    const typeSource = async (value: string) => { const ta = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown"]')!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value); ta.dispatchEvent(new Event('input', { bubbles: true })) }) }
    const openFileMenu = () => act(async () => { container.querySelector('.project-memory-file-name')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })

    await renderDoc(); expect(container.querySelector('h1')?.textContent).toBe('Decisions')
    await click('编辑 Markdown 源码')
    const edited = '# Replaced\n\n```md\n## Literal\n```\n'
    await typeSource(edited)
    const ta = container.querySelector<HTMLTextAreaElement>('textarea')!; ta.setSelectionRange(2, 10)
    await click('显示预览'); expect(container.querySelector('h1')?.textContent).toBe('Replaced')
    await click('编辑 Markdown 源码'); expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 10])

    let finishSave!: (v: WorkspaceFileContent) => void
    write.mockReturnValueOnce(new Promise((r) => { finishSave = r }))
    await act(async () => ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })))
    await click('关闭'); expect(close).not.toHaveBeenCalled()
    await act(async () => ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })))
    expect(write).toHaveBeenCalledTimes(1)
    await act(async () => finishSave(file(edited, 13)))

    write.mockRejectedValueOnce(new Error('workspace_file_observation_stale'))
    await typeSource('# Conflict draft'); await click('保存')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('workspace_file_observation_stale')
    await click('重新读取文件'); expect(read).toHaveBeenCalledTimes(1)
    mocks.ui.confirm.mockResolvedValueOnce(true); read.mockResolvedValueOnce(file('# Changed elsewhere', 20))
    await click('重新读取文件'); expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Changed elsewhere')

    read.mockResolvedValueOnce({ ...file(), readMode: 'metadata' })
    await act(async () => root.render(null)); await renderDoc()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('未能读取完整正文')
    write.mockClear(); await click('保存'); expect(write).not.toHaveBeenCalled()

    await act(async () => root.render(null))
    await renderDoc({ ...status, workspaceId: 'tree', workspacePath: 'F:/private/tree', sessionId: 'task' })
    await click('MEMORY.md'); expect(copyPath).toHaveBeenCalledWith(`F:/base/${PROJECT_MEMORY_RELATIVE_PATH}`)
    const trigger = container.querySelector<HTMLButtonElement>('.project-memory-file-name')!
    await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })) })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(trigger)
    await openFileMenu(); await click('在 VS Code 中打开'); expect(fileAction).toHaveBeenCalledWith(expect.objectContaining({ folderPath: 'F:/private/tree', action: 'open-editor' }))
    await openFileMenu(); await click('在资源管理器中显示'); expect(revealPath).toHaveBeenCalled()

    const storagePath = 'C:/Users/test/AppData/Roaming/HongBaoShu/project-memory/hash.md'
    const writeDoc = vi.fn().mockImplementation(async ({ content: next }: { content: string }) => ({ status: { ...status, status: 'ready' as const, storagePath, sourceVersion: 'sha256:saved' }, exists: true, content: next, absolutePath: storagePath, sourceVersion: 'sha256:saved' }))
    const memoryAction = vi.fn().mockResolvedValue({ ok: true })
    Object.assign(window.workbench, { readProjectMemoryDocument: vi.fn().mockResolvedValue({ status: { ...status, status: 'missing' as const, storagePath }, exists: false, content: '', absolutePath: storagePath }), writeProjectMemoryDocument: writeDoc, projectMemoryFileAction: memoryAction })
    await act(async () => root.render(null)); await renderDoc({ ...status, status: 'missing', storagePath })
    await click('保存'); expect(writeDoc).not.toHaveBeenCalled()
    await typeSource('# Personal preference\n'); await click('保存')
    expect(writeDoc).toHaveBeenCalledWith({ workspaceId: 'base', content: '# Personal preference\n', expectedSourceVersion: null })
    await openFileMenu(); await click('在 VS Code 中打开'); expect(memoryAction).toHaveBeenCalledWith({ workspaceId: 'base', action: 'open-editor' })
  })

  it('handles WorkspaceContextSummarySection, WorkspaceGitTrustSettings, and WorkspaceMemorySettings', async () => {
    const summarySnapshot: WorkspaceContextSummarySnapshot = {
      folders: [
        { key: 'ws-1', workspaceId: 'ws-1', workspacePath: 'F:/SampleProject', folderName: 'HongBaoShu', instructions: { present: true, fileName: 'AGENTS.md', mode: 'inline', totalLines: 45, estimatedTokens: 1_489, budgetTokens: 10_000, excerpt: '# HBS' }, memory: { enabled: true, status: 'ready', estimatedTokens: 320, storedTokens: 320 }, pinnedDocuments: { estimatedTokens: 150, excludedCount: 0, entries: [{ path: 'docs/README.md', title: 'Docs', source: 'file', estimatedTokens: 150 }] }, assets: { skillTokens: 120, skills: [{ id: 'sample-writing', name: 'sample-writing', enabled: true, description: 'Guide', estimatedTokens: 120 }], mcpServers: [] } },
        { key: 'ws-2', workspaceId: 'ws-2', workspacePath: 'F:/SampleProject-Plugins', folderName: 'SampleProject-Plugins', instructions: { present: true, fileName: 'CLAUDE.md', compatibilityFallback: true, mode: 'index', totalLines: 900, estimatedTokens: 600, budgetTokens: 10_000 }, memory: { enabled: false, status: 'disabled', estimatedTokens: 0, storedTokens: 90 }, pinnedDocuments: { estimatedTokens: 0, excludedCount: 0, entries: [] }, assets: { skillTokens: 0, skills: [], mcpServers: [] } },
      ],
    }
    const previewInAgent = vi.fn(), fileAction = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { getLocalePreference: vi.fn().mockResolvedValue('zh-CN'), readWorkspaceContextSummary: vi.fn().mockResolvedValue(summarySnapshot), workspaceUserFileAction: fileAction })
    const targets = [{ key: 'registered:ws-1', label: 'HongBaoShu', path: 'F:/SampleProject', selector: { workspaceId: 'ws-1' } }, { key: 'registered:ws-2', label: 'Plugins', path: 'F:/SampleProject-Plugins', selector: { workspaceId: 'ws-2' } }]
    await act(async () => root.render(<I18nProvider><WorkspaceContextSummarySection targets={targets} memoryChanges={{}} busy={false} onPreviewInAgent={previewInAgent} /></I18nProvider>))
    expect(container.textContent).toContain('~2,089 / 20,000 tok')
    await act(async () => root.render(<I18nProvider><WorkspaceContextSummarySection targets={targets} memoryChanges={{ 'registered:ws-1': false, 'registered:ws-2': true }} busy={false} onPreviewInAgent={previewInAgent} /></I18nProvider>))
    expect(container.textContent).toContain('项目记忆~90 tok')
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label^="工程约定 · 展开 2 项"]')!.click())
    expect(container.textContent).toContain('超 10K 预算 · 已转标题索引')
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '打开文件')!.click())
    await act(async () => { await vi.dynamicImportSettled() })
    const previewDialog = document.querySelector<HTMLDialogElement>('dialog.hbs-file-preview-dialog')
    expect(previewDialog?.textContent).toContain('AGENTS.md')
    await act(async () => previewDialog?.querySelector<HTMLButtonElement>('[aria-label="关闭"]')?.click())
    const select = container.querySelector('select')!
    await act(async () => { select.value = 'ws-1'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(container.textContent).toContain('~1,489 / 10,000 tok')
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('在智能体「上下文」中预览'))!.click())
    expect(previewInAgent).toHaveBeenCalledOnce()

    // WorkspaceGitTrustSettings
    const makeTrust = (v: Partial<WorkspaceGitTrustState> = {}): WorkspaceGitTrustState => ({ directoryPath: 'F:/project', trustPath: 'F:/project', isGitRepository: true, needsTrust: true, configured: false, ...v })
    const readTrust = vi.fn(async () => makeTrust()), prepareTrust = vi.fn(async () => null as (WorkspaceGitTrustState & { changed: boolean }) | null)
    vi.stubGlobal('workbench', { readWorkspaceGitTrust: readTrust, prepareWorkspaceGitTrust: prepareTrust })
    const renderTrust = (workspaceId?: string) => act(async () => root.render(<WorkspaceGitTrustSettings workspaceId={workspaceId} disabled={false} />))
    const clickBtn = (label: string) => act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label)!.click())
    await renderTrust(undefined); expect(readTrust).not.toHaveBeenCalled()
    readTrust.mockRejectedValueOnce(new Error('git_config_locked'))
    await renderTrust('project'); expect(container.querySelector('[role="alert"]')?.textContent).toContain('git_config_locked')
    await clickBtn('刷新 Git 信任状态'); expect(container.textContent).toContain('信任此仓库')
    prepareTrust.mockResolvedValueOnce({ ...makeTrust({ configured: true, needsTrust: false }), changed: true })
    await clickBtn('信任此仓库'); expect(container.textContent).toContain('当前用户已信任')
    let finishStale!: (r: WorkspaceGitTrustState) => void
    readTrust.mockReturnValueOnce(new Promise((r) => { finishStale = r }))
    await renderTrust('first'); readTrust.mockResolvedValueOnce(makeTrust({ needsTrust: false })); await renderTrust('second')
    await act(async () => finishStale(makeTrust())); expect(container.textContent).toBe('')

    // WorkspaceMemorySettings
    const main: WorkspaceMemoryTarget = { key: 'main', label: 'Project B', path: 'F:/project-b', selector: { workspaceId: 'b' } }
    const tree: WorkspaceMemoryTarget = { key: 'tree', label: 'Worktree · Task', path: 'F:/tree', selector: { workspaceId: 'b', sessionId: 'task' } }
    const makeMem = (v: Partial<ProjectMemoryStatus> = {}): ProjectMemoryStatus => ({ workspaceId: 'b', workspacePath: 'F:/project-b', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready', ...v })
    const readMem = vi.fn(async () => makeMem()), createMem = vi.fn(async () => makeMem()), openMem = vi.fn(), changeMem = vi.fn(), selectMem = vi.fn()
    vi.stubGlobal('workbench', { readProjectMemory: readMem, createProjectMemory: createMem })
    const renderMem = (t = [main], selectedKey?: string) => act(async () => root.render(<WorkspaceMemorySettings targets={t} selectedKey={selectedKey} changes={{}} busy={false} onChange={changeMem} onSelect={selectMem} onOpen={openMem} />))
    await renderMem([{ key: 'new', label: 'New', initialEnabled: true }]); await clickBtn('启用记忆'); expect(changeMem).toHaveBeenCalledWith('new', false)
    const missing = makeMem({ status: 'missing', storagePath: 'C:/Users/test/AppData/Roaming/HongBaoShu/project-memory/hash.md' })
    readMem.mockResolvedValue(missing); await renderMem(); await clickBtn('添加记忆'); expect(createMem).not.toHaveBeenCalled(); expect(openMem).toHaveBeenCalledWith(missing)
    readMem.mockResolvedValue(makeMem({ workspacePath: 'F:/tree', sessionId: 'task' }))
    await renderMem([main, tree], 'tree'); await clickBtn('查看和编辑'); expect(openMem).toHaveBeenLastCalledWith(expect.objectContaining({ workspacePath: 'F:/tree', sessionId: 'task' }))
    await renderMem([main], 'tree'); expect(container.textContent).toContain('所选项目目录已不可用')
    readMem.mockRejectedValueOnce(new Error('permission_denied')); readMem.mockResolvedValue(makeMem())
    await renderMem([main], 'main'); expect(container.querySelector('[role="alert"]')?.textContent).toContain('permission_denied')
    await clickBtn('刷新'); await clickBtn('查看和编辑'); expect(createMem).not.toHaveBeenCalled()
  })
})

describe('OnboardingCoachmark and post-welcome state transitions', () => {
  function CoachmarkHarness() {
    const agentRef = useRef<HTMLButtonElement | null>(null)
    const state = useOnboardingCoachmarks()
    return (
      <div>
        <button ref={agentRef} type="button" aria-label="Agent" onClick={dismissAgentConfigOnboardingTip}>
          Agent
        </button>
        <output data-state="">{`${state.agentConfigTip}:${state.predictionTip}`}</output>
        <OnboardingCoachmark
          open={state.agentConfigTip === 'pending'}
          anchorRef={agentRef}
          placement="right"
          coachmarkId="agent-config"
          message="在这里配置 API Key、切换渠道与管理模型"
          dismissLabel="关闭提示"
          onDismiss={dismissAgentConfigOnboardingTip}
        />
      </div>
    )
  }

  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('stays hidden until armed after welcome, dismisses on Agent click or close button, and advances prediction tip on first sent message', async () => {
    await act(async () => { root.render(<CoachmarkHarness />) })
    expect(container.querySelector('[data-state]')?.textContent).toBe('idle:idle')
    expect(document.querySelector('[data-onboarding-coachmark="agent-config"]')).toBeNull()

    await act(async () => { armOnboardingCoachmarks() })
    expect(container.querySelector('[data-state]')?.textContent).toBe('pending:armed')
    const bubble = document.querySelector('[data-onboarding-coachmark="agent-config"]')
    expect(bubble?.textContent).toContain('在这里配置 API Key、切换渠道与管理模型')

    await act(async () => { markOnboardingFirstMessageSent() })
    expect(container.querySelector('[data-state]')?.textContent).toBe('done:ready')
    expect(document.querySelector('[data-onboarding-coachmark="agent-config"]')).toBeNull()

    await act(async () => { dismissPredictionOnboardingTip() })
    expect(container.querySelector('[data-state]')?.textContent).toBe('done:done')

    await act(async () => { armOnboardingCoachmarks() })
    expect(container.querySelector('[data-state]')?.textContent).toBe('done:done')

    await act(async () => { armOnboardingCoachmarks({ reset: true }) })
    expect(container.querySelector('[data-state]')?.textContent).toBe('pending:armed')
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-onboarding-coachmark="agent-config"] button[aria-label="关闭提示"]')!
    await act(async () => { closeBtn.click() })
    expect(container.querySelector('[data-state]')?.textContent).toBe('done:armed')
  })
})

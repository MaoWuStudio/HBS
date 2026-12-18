// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_INSTRUCTION_PREDICTION_SETTINGS, type InstructionPredictionStateSnapshot } from '@shared/agents/instructionPrediction'
import type { PredictionLearningRequest, PredictionLearningReview } from '@shared/agents/predictionLearning'
import type { UserProfile } from '@shared/agents/userProfile'
import type { AccountCreditGrant } from '@shared/app/productBootstrap'
import type { AppShutdownSnapshot } from '@shared/app/appShutdown'
import type { AppUpdateSnapshotDto } from '@shared/app/appUpdates'
import { DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES, type WorkbenchNotificationPreferencesPatch } from '@shared/contracts/workbenchNotifications'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { LocalePreference } from '@shared/i18n/core'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS } from '@shared/permissions/permissionApprovalSettings'
import { parseAuxiliarySettings, type AuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { WorkbenchUiContext, type WorkbenchUi } from '@/components/ui/workbenchUi'
import { useInstructionPredictionState } from '@/features/chat/composer/useInstructionPredictionState'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeFileIcon } from '../content/PrototypeFileIcon'
import { predictionLearningPanel } from './PredictionLearningPanel'
import { ConversationModelSettings, ConversationRoutePreview } from './ConversationModelSettings'
import { PrototypeSettingsPage } from './PrototypeSettingsPage'
import { settingsSection, usePrototypeSettingsNavigation, type PrototypeSettingsSection } from './prototypeSettingsNavigation'

const ui = vi.hoisted(() => ({
  notify: vi.fn(), confirm: vi.fn(), setThemePreset: vi.fn(), setFontScale: vi.fn(), setUiFontFamily: vi.fn(),
  setExtensionTheme: vi.fn(), previewAppearanceColor: vi.fn(), setAppearanceColor: vi.fn(), resetAppearanceColors: vi.fn(),
  previewContrast: vi.fn(), updateAppearancePatch: vi.fn(), resetAppearanceToDefaults: vi.fn(),
}))
const defaultThemeMock = () => ({
  themePreset: 'light' as 'system' | 'light' | 'dark' | 'paper' | 'eink',
  resolvedThemePreset: 'light' as 'light' | 'dark' | 'paper' | 'eink',
  extensionTheme: null as { extensionId: string; themeId: string } | null,
  activeExtensionTheme: null as InstalledExtension['contributes']['themes'][number] | null,
  colorOverrides: null as Record<string, unknown> | null,
  fontScale: 100,
  uiFontFamily: null as string | null, uiFontSize: 14, uiFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  contentFontFamily: null as string | null, contentFontSize: 15, contentFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  codeFontFamily: null as string | null, codeFontSize: 12, codeFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  reducedMotion: 'system' as 'system' | 'on' | 'off',
  separateModeThemes: false, modeThemes: null as Record<string, unknown> | null,
  translucentSidebar: false, contrast: 45, smartPunctuation: false, fullWidthPage: false,
  diffMarkers: 'signs' as 'color' | 'signs',
  composerAttachmentLayout: 'clustered' as 'clustered' | 'collapsed',
  pasteLongTextAsAttachment: true, showTurnEditedFilesSummary: true, pointerCursor: true,
  customizationSafeMode: false, sidebarSide: 'left' as 'left' | 'right', dockSide: 'right' as 'right' | 'bottom',
})
const themeMock = vi.hoisted(() => ({
  themePreset: 'light' as 'system' | 'light' | 'dark' | 'paper' | 'eink',
  resolvedThemePreset: 'light' as 'light' | 'dark' | 'paper' | 'eink',
  extensionTheme: null as { extensionId: string; themeId: string } | null,
  activeExtensionTheme: null as InstalledExtension['contributes']['themes'][number] | null,
  colorOverrides: null as Record<string, unknown> | null,
  fontScale: 100,
  uiFontFamily: null as string | null, uiFontSize: 14, uiFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  contentFontFamily: null as string | null, contentFontSize: 15, contentFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  codeFontFamily: null as string | null, codeFontSize: 12, codeFontStyle: 'normal' as 'normal' | 'medium' | 'semibold',
  reducedMotion: 'system' as 'system' | 'on' | 'off',
  separateModeThemes: false, modeThemes: null as Record<string, unknown> | null,
  translucentSidebar: false, contrast: 45, smartPunctuation: false, fullWidthPage: false,
  diffMarkers: 'signs' as 'color' | 'signs',
  composerAttachmentLayout: 'clustered' as 'clustered' | 'collapsed',
  pasteLongTextAsAttachment: true, showTurnEditedFilesSummary: true, pointerCursor: true,
  customizationSafeMode: false, sidebarSide: 'left' as 'left' | 'right', dockSide: 'right' as 'right' | 'bottom',
}))
const registry = vi.hoisted(() => ({ extensions: [] as InstalledExtension[], refresh: vi.fn() }))
const scopeChoices = vi.hoisted(() => ({ entries: [] as Array<{ id: string; name: string; workspaceIds: string[]; explicit: boolean }> }))

vi.mock('../shell/PrototypeUi', () => ({ usePrototypeUi: () => ui }))
vi.mock('../shell/WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ entries: scopeChoices.entries, open: vi.fn() }) }))
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ ...themeMock, ...ui }) }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({ useInstalledExtensions: () => registry }))
vi.mock('@/features/commands/workbenchCommands', async (original) => ({
  ...await original<typeof import('@/features/commands/workbenchCommands')>(),
  useWorkbenchCommands: () => ({ binding: () => '', setBinding: vi.fn(), resetBindings: vi.fn() }),
}))

describe('PrototypeSettingsPage controls and sections', () => {
  let root: Root
  let container: HTMLDivElement
  let preferences = structuredClone(DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES)
  const write = vi.fn()
  let locale: LocalePreference
  const saveLocale = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    Object.values(ui).forEach((fn) => fn.mockClear())
    registry.extensions = []
    registry.refresh.mockClear()
    Object.assign(themeMock, defaultThemeMock())
    scopeChoices.entries = []
    preferences = structuredClone(DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES)
    locale = 'zh-CN'
    saveLocale.mockReset().mockImplementation(async (value: LocalePreference) => { locale = value })
    write.mockReset().mockImplementation(async (patch: WorkbenchNotificationPreferencesPatch) => {
      preferences = { ...preferences, ...patch, quietHours: { ...preferences.quietHours, ...patch.quietHours } }
      return { preferences, desktopSupported: true }
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getNotificationSettings: async () => ({ preferences, desktopSupported: true }),
        updateNotificationSettings: write,
        getLocalePreference: async () => locale,
        setLocalePreference: saveLocale,
        readPermissionApprovalSettings: vi.fn(async () => ({ ok: true, settings: DEFAULT_PERMISSION_APPROVAL_SETTINGS, revision: 'approval-1', overridden: false })),
      },
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  const mount = async (section: PrototypeSettingsSection, location = '/') => {
    await act(async () =>
      root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={[location]}>
            <PrototypeSettingsPage section={section} />
            <div data-consumer="file"><PrototypeFileIcon path="ContextBar.tsx" /></div>
            <div data-consumer="provider"><ProviderIcon provider="OpenAI" /></div>
          </MemoryRouter>
        </I18nProvider>,
      ),
    )
  }
  const named = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.getAttribute('aria-label') === label || button.textContent?.trim() === label)!
  const setNativeValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  async function editProfileField(label: string, value: string) {
    await act(async () => named(`编辑${label}`).click())
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await setNativeValue(input, value)
    return input
  }

  it('isolates cold reads, reuses warm notification settings, and defers revalidation until a return visit', async () => {
    let settingsChanged: ((event: { keys: string[] }) => void) | undefined
    let configurationChanged: (() => void) | undefined
    const fetch = vi.spyOn(window.workbench, 'getNotificationSettings')
    const unrelatedReads = {
      getAppBuildInfo: vi.fn(), getProductBootstrap: vi.fn(), getUserProfile: vi.fn(),
      getAppUpdateState: vi.fn(), trashList: vi.fn(), loadConfig: vi.fn(),
    }
    Object.assign(window.workbench, unrelatedReads, {
      onSettingsChanged: (handler: typeof settingsChanged) => { settingsChanged = handler; return () => {} },
      onAgentConfigurationChanged: (handler: typeof configurationChanged) => { configurationChanged = handler; return () => {} },
    })
    await mount('hotkeys')
    expect(fetch).toHaveBeenCalledTimes(0)
    await mount('notify')
    expect(fetch).toHaveBeenCalledTimes(1)
    await mount('hotkeys')
    await mount('notify')
    expect(fetch).toHaveBeenCalledTimes(1)
    await mount('hotkeys')
    settingsChanged?.({ keys: ['workbenchNotifications.sound'] })
    expect(fetch).toHaveBeenCalledTimes(1)
    await mount('notify')
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => configurationChanged?.())
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const read of Object.values(unrelatedReads)) expect(read).toHaveBeenCalledTimes(0)
  })

  it('validates local email and identity edits independently of AI profile, keeping failed edits retryable', async () => {
    let account: Record<string, unknown> = { localProfileName: '林一', localProfileUsername: 'lin', mode: 'local', cloudIdentity: { userId: 'old', email: 'private@example.com' } }
    const update = vi.fn(async (patch: { account: Record<string, unknown> }) => {
      account = { ...account, ...patch.account }
      return { account }
    })
    const getUserProfile = vi.fn()
    Object.assign(window.workbench, { getProductBootstrap: async () => ({ account }), updateProductBootstrap: update, getUserProfile })

    await mount('profile', '/settings?section=profile#account.localProfileEmail')
    expect(document.activeElement?.getAttribute('data-setting-key')).toBe('account.localProfileEmail')
    expect(container.textContent).not.toContain('private@example.com')
    const input = await editProfileField('绑定邮箱', 'not-an-email')
    expect(input.type).toBe('email')
    await act(async () => named('保存').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('请输入有效的邮箱地址')
    expect(update).not.toHaveBeenCalled()
    await act(async () => named('取消').click())
    await editProfileField('绑定邮箱', ' lin+test@example.org ')
    await act(async () => named('保存').click())
    expect(update).toHaveBeenCalledWith({ account: { localProfileEmail: 'lin+test@example.org' } })
    expect(named('编辑绑定邮箱').textContent).toContain('未验证')
    await editProfileField('绑定邮箱', '')
    await act(async () => named('保存').click())
    expect(update).toHaveBeenLastCalledWith({ account: { localProfileEmail: '' } })
    expect(named('编辑绑定邮箱').textContent).toBe('未设置')

    update.mockRejectedValueOnce(new Error('write failed'))
    const username = await editProfileField('用户名', '@star')
    await act(async () => username.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(container.textContent).toContain('write failed')
    await mount('hotkeys')
    await mount('profile')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="用户名"]')!.value).toBe('star')
    await act(async () => named('保存').click())
    expect(named('编辑用户名').textContent).toBe('@star')

    const name = await editProfileField('姓名', '放弃')
    await act(async () => name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(named('编辑姓名').textContent).toBe('林一')
    expect(document.activeElement).toBe(named('编辑姓名'))
    await editProfileField('姓名', '林二')
    await act(async () => named('保存').click())
    expect(named('编辑姓名').textContent).toBe('林二')
    expect(getUserProfile).not.toHaveBeenCalled()
  })

  it('filters matching account credits, prints sanitized statements, and keeps distinct transaction IDs in CSV', async () => {
    const account = { localProfileName: '林一', mode: 'cloud', authStatus: 'signed_in', cloudIdentity: { userId: 'me' } }
    const base = { original: 1000, issuedAt: Date.UTC(2026, 11, 1), scope: '对话' }
    const grants: AccountCreditGrant[] = [
      { ...base, id: 'CR-12', name: '包 <img src=x>', source: 'pack', remaining: 900, status: 'available', transactionId: 'TX/001', transactionAt: Date.UTC(2026, 10, 30), paidAmount: 'CNY 20.00' },
      { ...base, id: 'CR-11', name: '十一月', source: 'rollover', remaining: 200, status: 'available' },
      { ...base, id: 'a', name: '十二月', source: 'subscription', remaining: 500, status: 'available' },
      { ...base, id: 'd', name: '轻量包', source: 'pack', remaining: 0, status: 'exhausted' },
      { ...base, id: 'e', name: '十月', source: 'rollover', remaining: 700, status: 'expired', expiresAt: Date.UTC(2026, 11, 10) },
    ]
    let userId = 'other'
    Object.assign(window.workbench, { getProductBootstrap: async () => ({ account, accountCredits: { userId, grants } }) })
    await mount('profile')
    expect(container.textContent).toContain('暂无积分记录')
    expect(container.textContent).not.toContain('1,600')

    userId = 'me'
    await mount('hotkeys')
    await mount('profile')
    expect(container.textContent).toContain('1,600')
    expect(container.textContent).toContain('含往期结转 200 积分')
    expect(container.querySelectorAll('details')).toHaveLength(5)

    const blobs: Blob[] = []
    const names: string[] = []
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:statement' }
      static revokeObjectURL() {}
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download) })
    const read = (blob: Blob) => new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(blob)
    })
    try {
      const [pack, rollover] = container.querySelectorAll('details')
      await act(async () => pack.querySelector('summary')!.click())
      await act(async () => named('复制交易 ID').click())
      expect(writeText).toHaveBeenCalledWith('TX/001')
      await act(async () => named('下载账单').click())
      expect(names[0]).toBe('hbs-statement-TX_001.html')
      const bill = new DOMParser().parseFromString(await read(blobs[0]), 'text/html')
      expect(bill.querySelector('img, script')).toBeNull()
      expect(bill.body.textContent).toContain('包 <img src=x>')
      expect(bill.body.textContent).toContain('交易 IDTX/001')
      await act(async () => rollover.querySelector('summary')!.click())
      await act(async () => rollover.querySelector<HTMLButtonElement>('.hbs-credit-bill > button')!.click())
      expect(names[1]).toBe('hbs-statement-CR-11.html')
      await act(async () => named('下载 CSV').click())
      const csv = await read(blobs[2])
      expect(csv).toContain('"CR-12","TX/001"')
      expect(csv).toContain('"CR-11","","",""')

      const filter = async (label: string, value: string) => {
        const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
        await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
      }
      await filter('全部来源', 'pack')
      await filter('全部状态', 'available')
      expect(container.querySelectorAll('details')).toHaveLength(1)
      await filter('全部状态', 'expired')
      expect(container.textContent).toContain('没有符合筛选条件')
      expect(named('下载 CSV').disabled).toBe(true)
    } finally {
      click.mockRestore()
    }
  })

  it.each([
    [1280, 960, 160, 0, 960, 512],
    [512, 768, 0, 128, 512, 512],
    [160, 240, 0, 40, 160, 160],
  ])('preserves avatar on decode failure and crops %i × %i without upscaling', async (width, height, x, y, side, output) => {
    const previous = 'data:image/png;base64,YQ=='
    const thumbnail = 'data:image/webp;base64,Yg=='
    const bootstrap = { account: { localProfileName: '本地用户', localProfileAvatar: previous } }
    const update = vi.fn(async (patch) => ({ account: { ...bootstrap.account, ...patch.account } }))
    Object.assign(window.workbench, { getProductBootstrap: async () => bootstrap, updateProductBootstrap: update })
    const bitmap = { width, height, close: vi.fn() }
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValueOnce(new Error('decode')).mockResolvedValue(bitmap))
    const drawImage = vi.fn()
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(thumbnail)
    try {
      await mount('profile')
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(input, 'files', { value: [new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })] })
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
      expect(container.textContent).toContain('无法读取这张图片')
      expect(container.querySelector('img')?.src).toBe(previous)
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
      expect(drawImage).toHaveBeenCalledWith(bitmap, x, y, side, side, 0, 0, output, output)
      expect(bitmap.close).toHaveBeenCalled()
      expect(container.querySelector('img')?.src).toBe(thumbnail)
      await act(async () => named('移除头像').click())
      expect(update).toHaveBeenLastCalledWith({ account: { localProfileAvatar: null } })
      expect(container.querySelector('img')).toBeNull()
    } finally {
      context.mockRestore()
      encode.mockRestore()
    }
  })

  it('shows effective models per session, resets to the live workspace, migrates old summaries and rejects stale edits', async () => {
    const initial = useWorkbenchStore.getState()
    const models = ['alpha', 'beta', 'gamma'].map(name => ({
      provider: 'local', modelId: name, name, channel: 'Ollama', supportedTiers: [], local: true,
    }))
    const fixed = (modelId: string) => ({ mode: 'model' as const, target: { provider: 'local', modelId } })
    const workspace = 'workspace:/work'
    const key = 'session:branch'
    let settings = parseAuxiliarySettings({ groups: [], tasks: {}, scopes: {
      [workspace]: { prediction: fixed('alpha'), compaction: fixed('beta') }, [key]: { prediction: fixed('gamma') },
    } })
    let metadata = { runtimeContextPolicyOverride: { compaction: { enabled: true, summaryPrompt: 'preserve',
      summaryModel: { backendType: 'native_agent', apiProvider: 'local', model: 'alpha' } } } }
    const save = vi.fn(async (next: AuxiliarySettings, expected: AuxiliarySettings) => {
      expect(expected).toEqual(settings)
      settings = next
      return { settings, models }
    })
    Object.assign(window.workbench, {
      getAuxiliaryRouting: async () => ({ settings, models }), setAuxiliaryRouting: save,
      getSessionMetadata: async () => metadata,
      patchSessionState: async ({ patch }: { patch: { set: typeof metadata } }) => ({ metadata: metadata = patch.set }),
    })
    const rows = ['branch', 'other'].map(id => ({ id, workspacePath: '/work', title: id, updatedAt: 1, createdAt: 1, messageCount: 3 }))
    const task = (name: string) => container.querySelector('[data-task="' + name + '"]')!
    try {
      useWorkbenchStore.setState({ sessions: rows })
      await act(async () => root.render(<I18nProvider><MemoryRouter>
        <ConversationModelSettings scopeKey={key} sessionId="branch" workspacePath="/work" />
        <ConversationRoutePreview snapshot={{ settings, models }} />
      </MemoryRouter></I18nProvider>))
      expect([...container.querySelectorAll('.hbs-route-preview-row')].map(el => el.textContent?.trim())).toEqual([
        expect.stringContaining('gamma'), expect.stringContaining('alpha'),
      ])
      expect(task('compaction').querySelector('.aux-applied')?.textContent).toBe('alpha')
      await act(async () => named('上下文压缩 · 恢复跟随工作区').click())
      expect(task('compaction').querySelector('.aux-applied')?.textContent).toBe('beta')
      expect(metadata.runtimeContextPolicyOverride.compaction).toEqual({ enabled: true, summaryPrompt: 'preserve' })
      settings = { ...settings, scopes: { ...settings.scopes, [workspace]: { prediction: fixed('beta') } } }
      await act(async () => named('输入预测 · 恢复跟随工作区').click())
      expect(save).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[role=alert]')?.textContent).toContain('配置已更新')
      await act(async () => named('输入预测 · 恢复跟随工作区').click())
      expect(task('prediction').querySelector('.aux-applied')?.textContent).toBe('beta')
      expect(settings.scopes?.[key]).toBeUndefined()
    } finally { await act(async () => useWorkbenchStore.setState(initial)) }
  })

  it('redirects legacy profile/permissions links and manages conversation preferences, custom instructions, and prediction profile', async () => {
    let storedProfile: UserProfile = { schemaVersion: 1, name: '', occupation: '', replyLanguage: '', instructions: '我是鸿宝书的开发者' }
    let predState = {
      settings: { enabled: true, autoTriggerAfterTurn: false, showComposerButton: true, modelSelection: null, profileAutoUpdateEnabled: false, profileAutoUpdateThreshold: 20 },
      profile: { content: '', updatedAt: null as string | null, pendingSignalCount: 5, totalSignalCount: 5 },
    }
    const updateUserProfile = vi.fn(async (patch: Partial<UserProfile>) => { storedProfile = { ...storedProfile, ...patch }; return storedProfile })
    const control = vi.fn(async (request: { type: string; defaultMode?: string }) => ({ ok: true, defaultMode: request.defaultMode ?? 'queue' }))
    const summarizeProfile = vi.fn(async () => {
      predState = { ...predState, profile: { content: '## 表达与句式\n- 中文短句直给', updatedAt: '2026-11-18T06:30:00.000Z', pendingSignalCount: 0, totalSignalCount: 5 } }
      return { ok: true as const, profile: predState.profile }
    })
    const savePredProfile = vi.fn(async (content: string) => { predState = { ...predState, profile: { ...predState.profile, content } }; return predState })

    Object.assign(window.workbench, {
      getUserProfile: async () => storedProfile,
      updateUserProfile,
      chatTurnControl: control,
      getInstructionPredictionState: vi.fn(async () => predState),
      getAuxiliaryRouting: vi.fn(async () => ({
        settings: parseAuxiliarySettings({ groups: [], default: { mode: 'model', target: { provider: 'b', modelId: 'pred' } }, tasks: { prediction: { mode: 'inherit' } } }),
        models: [{ provider: 'b', channel: '本机 B', modelId: 'pred', name: 'Predict', supportedTiers: [], local: true }],
      })),
      updateInstructionPredictionSettings: vi.fn(async (patch) => ({ ...predState, settings: { ...predState.settings, ...patch } })),
      summarizeInstructionPredictionProfile: summarizeProfile,
      saveInstructionPredictionProfile: savePredProfile,
      onInstructionPredictionChanged: vi.fn(() => () => {}),
    })

    function Page() {
      const { search } = useLocation()
      return <PrototypeSettingsPage section={settingsSection(new URLSearchParams(search).get('section'))} />
    }
    expect(settingsSection('permissions')).toBe('conversation')
    await act(async () => root.render(<I18nProvider><MemoryRouter initialEntries={['/settings?section=profile#userProfile.instructions']}>
      <WorkbenchUiContext.Provider value={{ ...ui, tip: vi.fn() }}><Page /></WorkbenchUiContext.Provider>
    </MemoryRouter></I18nProvider>))
    expect(document.activeElement?.getAttribute('data-setting-key')).toBe('userProfile.instructions')
    const modelRow = container.querySelector('[data-setting-key="instructionPrediction.modelSelection"] [data-task="prediction"]')!
    expect(modelRow.querySelector('select')?.value).toBe('inherit')
    expect(modelRow.querySelector('.aux-applied')?.textContent).toBe('Predict')
    expect(modelRow.querySelector('.aux-selection')?.getAttribute('data-hbs-tooltip')).toContain('本机 B')
    expect(container.textContent).toContain('已累积 5 条交互样本')

    const instructionsRow = container.querySelector<HTMLElement>('[data-setting-key="userProfile.instructions"]')!
    const badgeEl = instructionsRow.querySelector<HTMLSpanElement>('span.hbs-config-header-badge')!
    const textarea = instructionsRow.querySelector<HTMLTextAreaElement>('textarea')!
    expect(badgeEl.textContent).toBe('当前占用 约 6 tokens')
    await setNativeValue(textarea, '我是鸿宝书的开发者，回答请先给结论并保持精炼。')
    expect(badgeEl.textContent).toBe('当前占用 约 9 tokens')
    await act(async () => textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(updateUserProfile).toHaveBeenCalledWith({ instructions: '我是鸿宝书的开发者，回答请先给结论并保持精炼。' })

    await act(async () => named('排队').click())
    await act(async () => named('引导').click())
    expect(control).toHaveBeenLastCalledWith({ type: 'preferences', defaultMode: 'steer' })

    await act(async () => named('立即提炼').click())
    expect(summarizeProfile).toHaveBeenCalledTimes(1)
    const predArea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="个人输入风格画像"]')!
    expect(predArea.value).toContain('中文短句直给')
    await setNativeValue(predArea, '## 表达与句式\n- 仅跑定向单测')
    await act(async () => predArea.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(savePredProfile).toHaveBeenCalledWith('## 表达与句式\n- 仅跑定向单测')
  })

  it('retains unsaved edits across sections, handles in-flight/stale profile writes, and waits for async load before focusing', async () => {
    const initial: UserProfile = { schemaVersion: 1, name: 'Original', occupation: '', replyLanguage: '', instructions: '' }
    let finishInitial!: (p: UserProfile) => void
    let refresh!: () => void
    let finishRead!: (p: UserProfile) => void
    let finishFirst!: (p: UserProfile) => void
    let rejectSave!: (err: Error) => void

    const load = vi.fn()
      .mockImplementationOnce(() => new Promise<UserProfile>((done) => { finishInitial = done }))
      .mockImplementation(() => new Promise<UserProfile>((done) => { finishRead = done }))
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise<UserProfile>((_, fail) => { rejectSave = fail }))
      .mockImplementationOnce(() => new Promise<UserProfile>((done) => { finishFirst = done }))
      .mockResolvedValue({ ...initial, name: 'Second' })
    Object.assign(window.workbench, {
      getUserProfile: load,
      updateUserProfile: save,
      onUserProfileChanged: () => () => {},
      onAgentConfigurationChanged: (listener: () => void) => { refresh = listener; return () => {} },
    })

    await mount('conversation', '/settings?section=conversation#userProfile.name')
    expect(container.querySelector('[data-setting-key="userProfile.name"]')).toBeNull()
    await act(async () => finishInitial(initial))
    const field = () => container.querySelector<HTMLInputElement>('[data-setting-key="userProfile.name"] input')!
    expect(document.activeElement?.getAttribute('data-setting-key')).toBe('userProfile.name')

    await setNativeValue(field(), 'Pending')
    await act(async () => field().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    await mount('hotkeys')
    await act(async () => rejectSave(new Error('profile write failed')))
    await mount('conversation')
    expect(field().value).toBe('Pending')
    expect(container.textContent).toContain('profile write failed')

    await act(async () => refresh())
    await setNativeValue(field(), 'First')
    await act(async () => field().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    await mount('hotkeys')
    await mount('conversation')
    await setNativeValue(field(), 'Second')
    await act(async () => field().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(field().value).toBe('Second')
    await act(async () => finishFirst({ ...initial, name: 'First' }))
    await act(async () => finishRead(initial))
    expect(field().value).toBe('Second')
  })

  it('uses the same restart decision and revokes the current plan in About without inventing progress', async () => {
    let advance: ((next: AppUpdateSnapshotDto) => void) | undefined
    let pending: ((next: AppShutdownSnapshot) => void) | undefined
    const restart = vi.fn(async () => ({ status: 'downloaded', currentVersion: '1.0.0' }))
    const idle: AppShutdownSnapshot = { revision: 3, phase: 'idle', intent: 'update', taskCount: 0, approvals: 0, updateReady: true }
    const action = vi.fn(async () => idle)
    Object.assign(window.workbench, {
      getAppBuildInfo: async () => ({ version: '1.0.0' }),
      getAppUpdateState: async () => ({ status: 'available', currentVersion: '1.0.0', availableVersion: '2.0.0' }),
      onAppUpdateStateChanged: (cb: typeof advance) => { advance = cb; return () => {} },
      restartAndInstallAppUpdate: restart,
      getAppShutdownState: async () => ({ ...idle, revision: 1 }),
      onAppShutdownStateChanged: (cb: typeof pending) => { pending = cb; return () => {} },
      appShutdownAction: action,
    })
    await mount('about')
    expect(container.textContent).toContain('正在下载 2.0.0')
    expect(container.textContent).not.toContain('0%')
    await act(async () => advance?.({ status: 'downloaded', currentVersion: '1.0.0', availableVersion: '2.0.0' }))
    expect(container.textContent).not.toContain('原样恢复')
    await act(async () => named('重启并更新').click())
    expect(restart).toHaveBeenCalledOnce()
    await act(async () => pending?.({ ...idle, revision: 2, phase: 'waiting', taskCount: 1 }))
    expect(container.textContent).toContain('等待 1 项任务结束')
    expect(named('重启并更新')).toBeUndefined()
    await act(async () => named('撤销安排').click())
    expect(action).toHaveBeenCalledExactlyOnceWith('cancel', 2)
    expect(named('重启并更新')).toBeDefined()
  })

  it('saves acceleration in Window and only requests a restart when different from the running session', async () => {
    const bootstrap = { hardwareAccelerationAtStartup: true, windowBehavior: { closeAction: 'quit', floatingDockEnabled: true } }
    const update = vi.fn(async patch => ({ ...bootstrap, windowBehavior: { ...bootstrap.windowBehavior, ...patch.windowBehavior } }))
    Object.assign(window.workbench, { getProductBootstrap: async () => bootstrap, updateProductBootstrap: update })
    await mount('window')
    const toggle = () => named('硬件加速')
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    await act(async () => toggle().click())
    expect(update).toHaveBeenCalledWith({ windowBehavior: { hardwareAccelerationEnabled: false } })
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain('完全退出并重新打开工作台')
    await act(async () => toggle().click())
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).not.toContain('完全退出并重新打开工作台')
  })

  it('handles terminal default shell, tray behavior, notifications, language switching, and about version formatting', async () => {
    let terminalDefaultShell = 'auto'
    const saveShell = vi.fn(async (id: string) => { terminalDefaultShell = id; return id })
    const bootstrap = { account: {}, appearance: { themePreset: 'light', fontScale: 100 }, windowBehavior: { closeAction: 'quit', minimizeToTray: false, floatingDockEnabled: true } }
    const updateBootstrap = vi.fn(async (patch) => ({ ...bootstrap, windowBehavior: { ...bootstrap.windowBehavior, ...patch.windowBehavior } }))
    Object.assign(window.workbench, {
      loadConfig: async () => ({ activeMode: 'api', providers: {}, terminalDefaultShell }),
      terminalWorkbenchShells: async () => ({ defaultShellId: terminalDefaultShell, resolvedDefaultShellId: 'pwsh', shells: [{ id: 'pwsh', name: 'PowerShell', version: '7.6.9' }, { id: 'cmd', name: 'Command Prompt', version: '10.0.1' }] }),
      terminalWorkbenchSetDefaultShell: saveShell,
      getProductBootstrap: async () => bootstrap,
      updateProductBootstrap: updateBootstrap,
      getAppBuildInfo: async () => ({ version: '0.2.0', buildDate: '2026-11-20', commit: 'a1b2c3d999' }),
    })

    await mount('window')
    expect(container.querySelector('[data-setting-key="terminalCommandMode"]')).toBeNull()
    await act(async () => named('自动选择 (PowerShell 7.6.9)').click())
    await act(async () => named('Command Prompt 10.0.1').click())
    expect(saveShell).toHaveBeenCalledExactlyOnceWith('cmd')
    await act(async () => named('最小化到托盘').click())
    expect(updateBootstrap).toHaveBeenCalledWith({ windowBehavior: { closeAction: 'hide', minimizeToTray: true, reopenEntryPoint: 'system_tray' } })

    saveShell.mockRejectedValueOnce(new Error('保存失败'))
    await act(async () => named('Command Prompt 10.0.1').click())
    await act(async () => named('PowerShell 7.6.9').click())
    expect(container.textContent).toContain('保存失败')

    // Notifications write + error preservation + deep link without mutating disabled quietHours
    await act(async () => root.render(null))
    await mount('notify', '/settings?section=notify#workbenchNotifications.quietHours.start')
    expect(document.activeElement?.getAttribute('data-setting-key')).toBe('workbenchNotifications.quietHours.enabled')
    expect(write).not.toHaveBeenCalled()
    await act(async () => named('需要我批准').click())
    expect(write).toHaveBeenLastCalledWith({ approval: false })
    await act(async () => named('免打扰时段').click())
    await act(async () => named('23:00').click())
    expect(write).toHaveBeenLastCalledWith({ quietHours: { start: '23:00' } })
    write.mockRejectedValueOnce(new Error('配置无法写入'))
    await act(async () => named('系统通知').click())
    expect(container.textContent).toContain('配置无法写入')
    expect(ui.notify).not.toHaveBeenCalled()

    // About build metadata and fallback
    await mount('about')
    expect(container.textContent).toContain('v0.2.0 (2026-11-20 · a1b2c3d)')
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { ...window.workbench, getAppBuildInfo: undefined, getAppVersion: async () => '0.1.0' },
    })
    await act(async () => root.render(null))
    await mount('about')
    expect(container.textContent).toContain('v0.1.0')

    // Language switching + English sidebar translation
    registry.extensions = [{
      id: 'ext-ctrl', packageId: 'hbs.browser-control', name: 'Browser Control', version: '0.1.0', enabled: true,
      installedAt: '2026-11-19', source: 'local', settings: { showControlOverlay: true }, bundledCapabilities: { skills: true, mcp: true },
      contributes: { apps: [], actions: [], themes: [], settings: [{ id: 'showControlOverlay', label: 'Show glow', type: 'boolean', default: true }] },
    }]
    await mount('language')
    await act(async () => named('简体中文').click())
    await act(async () => named('English').click())
    expect(saveLocale).toHaveBeenLastCalledWith('en-US')
    expect(container.textContent).toContain('Language and region')

    function SidebarProbe() {
      const nav = usePrototypeSettingsNavigation('language', () => {})
      return <nav>{nav.setGroups?.map((g) => `${g.label}:${g.items.map((i) => i.name).join(',')}`).join(' | ')}</nav>
    }
    await act(async () => root.render(<I18nProvider><MemoryRouter><SidebarProbe /><PrototypeSettingsPage section="language" /></MemoryRouter></I18nProvider>))
    expect(container.textContent).toContain('Browser and translation')
    expect(container.textContent).toContain('Browser Control')
  })

  it('controls visual style colors, fonts, file icons, channel layout, advanced Codex settings, theme import/drop, and dark-mode contrast', async () => {
    let clipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async (text: string) => { clipboardText = text }), readText: vi.fn(async () => clipboardText) },
    })
    registry.extensions = [{
      id: 'parchment', packageId: 'parchment', name: '羊皮书页', version: '1', enabled: true, installedAt: '2026-09-08', source: 'local',
      bundledCapabilities: { skills: false, mcp: false }, settings: {},
      contributes: { actions: [], apps: [], settings: [], themes: [{ id: 'parchment-light', label: '羊皮书页', baseTheme: 'paper', tokens: { '--accent': '#9E4726', '--surface-1': '#FAF3E6' } }] },
    }]
    themeMock.themePreset = 'system'
    themeMock.resolvedThemePreset = 'light'
    themeMock.colorOverrides = { composerSendFill: '#0F766E' }
    Object.assign(window.workbench, { listSystemFonts: vi.fn(async () => ['Bahnschrift', 'Georgia', '@Microsoft YaHei']) })
    useWorkbenchStore.setState({ ...initialState, thinkingTier: 'high', thinkingDisplayMode: 'collapsed', currentSessionId: null })

    await mount('appearance')
    expect(named('跟随系统').getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="全局强调色"]')!.value).toBe('#B0542F')
    expect(container.querySelector('[data-setting-key="appearance.colors.composerSendFill"]')).toBeNull()
    expect(container.querySelector('[data-setting-key="appearance.modelSelector.channelBarSide"]')).toBeNull()

    // File icon mode + model selector channel layout
    const providerHtml = container.querySelector('[data-consumer="provider"]')!.innerHTML
    await act(async () => named('单色').click())
    expect(container.querySelector('[data-consumer="file"] [data-hbs-icon-mode]')?.getAttribute('data-hbs-icon-mode')).toBe('mono')
    expect(container.querySelector('[data-consumer="provider"]')!.innerHTML).toBe(providerHtml)
    await act(async () => named('渠道栏').click())
    expect(JSON.parse(window.localStorage.getItem('hbs-model-selector.v1')!)).toMatchObject({ appearance: { channelLayout: 'bar' } })

    // HSV swatch + custom accent hex + lazy system font list + deduplicated extension theme
    await act(async () => named('选择内容背景').click())
    await act(async () => document.querySelector<HTMLElement>('[data-hbs-hsv-hue]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(ui.setAppearanceColor).toHaveBeenCalledWith('surfacePrimary', '#FFFFFF')

    await act(async () => named('强调色').click())
    await act(async () => named('自定义').click())
    const accentInput = container.querySelector<HTMLInputElement>('input[aria-label="全局强调色"]')!
    await setNativeValue(accentInput, '123abc')
    await act(async () => accentInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(ui.setAppearanceColor).toHaveBeenCalledWith('accentPrimary', '#123abc')

    expect(window.workbench.listSystemFonts).not.toHaveBeenCalled()
    await act(async () => named('界面字体').click())
    expect(window.workbench.listSystemFonts).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('@Microsoft YaHei')
    await act(async () => named('Bahnschrift').click())
    expect(ui.setUiFontFamily).toHaveBeenCalledWith('Bahnschrift')

    await act(async () => named('标准白色').click())
    expect(container.textContent).not.toContain('羊皮书页 · 羊皮书页')
    await act(async () => named('羊皮书页').click())
    expect(ui.setExtensionTheme).toHaveBeenCalledWith({ extensionId: 'parchment', themeId: 'parchment-light' })

    // Copy/import clipboard & JSON drop
    await act(async () => named('复制主题配置').click())
    expect(JSON.parse(clipboardText)).toMatchObject({ kind: 'hbs-theme' })
    clipboardText = JSON.stringify({ themePreset: 'paper', colors: { accentPrimary: '#0169CC' }, uiFontFamily: 'Georgia' })
    await act(async () => named('导入主题配置').click())
    expect(ui.updateAppearancePatch).toHaveBeenCalledWith({ themePreset: 'paper', colors: { accentPrimary: '#0169CC' }, uiFontFamily: 'Georgia' })

    const dropPayload = JSON.stringify({ kind: 'hbs-theme', themePreset: 'dark', colors: { accentPrimary: '#2288EE' } })
    const file = new File([dropPayload], 'custom-theme.json', { type: 'application/json' })
    Object.defineProperty(file, 'text', { value: async () => dropPayload })
    await act(async () => {
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropEvent, 'dataTransfer', { value: { types: ['Files'], files: [file] } })
      container.firstElementChild!.dispatchEvent(dropEvent)
    })
    await vi.waitFor(() => expect(ui.updateAppearancePatch).toHaveBeenCalledWith({ themePreset: 'dark', colors: { accentPrimary: '#2288EE' } }))

    // Expand Advanced controls: font size stepper, contrast slider, composer attachments, thinking mode, deep-link
    await act(async () => named('高级').click())
    const uiFontSizeInput = container.querySelector<HTMLInputElement>('input[aria-label="界面字号"]')!
    await act(async () => uiFontSizeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })))
    expect(ui.updateAppearancePatch).toHaveBeenLastCalledWith({ uiFontSize: 15 })

    const contrastSlider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="对比度"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(contrastSlider, '75')
      contrastSlider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(ui.previewContrast).toHaveBeenCalledWith(75)
    await act(async () => contrastSlider.dispatchEvent(new Event('pointerup', { bubbles: true })))
    expect(ui.updateAppearancePatch).toHaveBeenLastCalledWith({ contrast: 75 })

    await act(async () => named('折叠聚合胶囊').click())
    expect(ui.updateAppearancePatch).toHaveBeenLastCalledWith({ composerAttachmentLayout: 'collapsed' })
    await act(async () => container.querySelector<HTMLButtonElement>('[data-setting-key="appearance.pasteLongTextAsAttachment"] [role="switch"]')!.click())
    expect(ui.updateAppearancePatch).toHaveBeenLastCalledWith({ pasteLongTextAsAttachment: false })
    await act(async () => named('展开').click())
    expect(useWorkbenchStore.getState()).toMatchObject({ thinkingDisplayMode: 'expanded', thinkingTier: 'high' })
    await act(async () => named('重置为默认设置').click())
    expect(ui.resetAppearanceToDefaults).toHaveBeenCalledTimes(1)

    // Deep-link auto-expands Advanced and falls back from readingWidth when fullWidthPage is enabled
    themeMock.separateModeThemes = true
    themeMock.fullWidthPage = true
    await act(async () => root.render(null))
    await mount('appearance', '/settings?section=appearance#appearance.readingWidth')
    expect(container.querySelector('[data-setting-key="appearance.readingWidth"]')).toBeNull()
    expect(document.activeElement?.getAttribute('data-setting-key')).toBe('appearance.fullWidthPage')
    expect(named('浅色模式').getAttribute('aria-selected')).toBe('true')

    // Warm clay dark accent + auto-contrast foreground + no extension theme resurrection
    themeMock.separateModeThemes = false
    themeMock.fullWidthPage = false
    themeMock.themePreset = 'dark'
    themeMock.resolvedThemePreset = 'dark'
    themeMock.colorOverrides = null
    await act(async () => root.render(null))
    await mount('appearance')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="全局强调色"]')!.value).toBe('#D97A4E')
    themeMock.themePreset = 'light'
    themeMock.resolvedThemePreset = 'light'
    themeMock.colorOverrides = { surfacePrimary: '#181818' }
    await act(async () => root.render(null))
    await mount('appearance')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="文字颜色"]')!.value).toBe('#FFFFFF')
  })

  it('saves extension settings and consolidated secretary hub settings through native pickers', async () => {
    registry.extensions = [
      {
        id: 'notes', packageId: 'notes', name: '便笺', version: '1', enabled: true, installedAt: '2026-09-08', source: 'local',
        bundledCapabilities: { skills: false, mcp: false }, settings: {},
        contributes: {
          actions: [], apps: [],
          settings: [{ id: 'auto', type: 'boolean', default: false, label: '自动保存' }, { id: 'name', type: 'string', default: '草稿', label: '项目名' }],
          themes: [{ id: 'forest', label: '森林', baseTheme: 'light', tokens: { '--accent': '#229966' } }],
        },
      },
      {
        id: 'ext-secretary', packageId: 'hbs.secretary', name: '秘书', version: '1.0.0', enabled: true, installedAt: '2026-01-01', source: 'local',
        bundledCapabilities: { skills: true, mcp: false }, settings: {},
        contributes: { settingsPage: 'assistantHubV1', settings: [], apps: [], themes: [], actions: [] },
      },
    ]
    const saveExt = vi.fn(async () => ({ ok: true as const, value: registry.extensions[0] }))
    let defaultWorkspacePath: string | null = null
    let approvalMode: 'autonomous' | 'approve_for_me' | 'strict' = 'autonomous'
    let recentMessageCount: number | null = 24
    let dreamPrompt = ''
    let autostart = false
    const secretaryIntent = vi.fn(async (intent: { action: string; request?: { method?: string; input?: Record<string, unknown> } }) => {
      const input = intent.request?.input
      if (intent.request?.method === 'updateProfile' && input) {
        if ('defaultWorkspacePath' in input) defaultWorkspacePath = (input.defaultWorkspacePath as string | null) ?? null
        if (input.approvalMode === 'autonomous' || input.approvalMode === 'approve_for_me' || input.approvalMode === 'strict') approvalMode = input.approvalMode
        if ('recentMessageCount' in input) recentMessageCount = (input.recentMessageCount as number | null) ?? null
        if (typeof input.dreamPrompt === 'string') dreamPrompt = input.dreamPrompt
      }
      if (intent.request?.method === 'setDevice' && input?.device === 'autostart') autostart = Boolean(input.enabled)
      return {
        ok: true as const,
        value: {
          profile: {
            nickname: '阿青', avatar: 'preset:frog', salutation: '', style: '', voice: '', defaultModel: 'api_test::chat',
            executionTarget: 'local' as const, replyHabit: 'assistant' as const, voiceTaskHabit: 'multitask' as const,
            voiceReplyMode: 'off' as const, approvalMode, activityIdleMinutes: null, activityDefaultMinutes: 30, recentActivityCount: 6, historyTokenBudget: 4096, recentMessageCount, dreamPrompt, defaultWorkspacePath,
            diagnosticsEnabled: true, autoDreamEnabled: true,
          },
          autostart,
          dreamPrompt: dreamPrompt.trim() || '默认提炼准则：只保留长期事实与偏好。',
          defaultDreamPrompt: '默认提炼准则：只保留长期事实与偏好。',
          models: [{ id: 'api_test::chat', modelId: 'chat', name: 'Chat model', provider: 'test' }],
          defaultModel: 'api_test::chat',
          voices: [{ id: 'Kore', name: 'Kore · Google' }],
          browser: true, desktop: false, tray: true,
          chiefTools: ['view_image', 'file_read'],
          toolGroups: [{ name: '日常助理核心', description: '日常沟通', tools: [{ id: 'secretary_memory', name: '个人记忆', description: '查阅记忆' }] }],
          workspaces: [{ id: 'ws-default', name: '默认空间', path: 'E:/DefaultSpace', isBuiltinDefault: true }, { id: 'ws-proj', name: 'Project', path: 'E:/Project' }],
          resolvedDefaultWorkspacePath: defaultWorkspacePath ?? 'E:/DefaultSpace',
        },
      }
    })
    Object.assign(window.workbench, { extensionsUpdateSetting: saveExt, secretaryIntent, onSecretaryEvent: () => () => {} })

    await mount('ext:notes')
    await act(async () => named('自动保存').click())
    expect(saveExt).toHaveBeenCalledWith({ extensionId: 'notes', settingId: 'auto', value: true })
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="项目名"]')!
    await act(async () => { nameInput.value = '新便笺'; nameInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(saveExt).toHaveBeenLastCalledWith({ extensionId: 'notes', settingId: 'name', value: '新便笺' })

    await mount('ext:ext-secretary')
    expect(container.textContent).not.toContain('日常助理核心')
    const pickPopup = async (triggerLabel: string, optionText: string) => {
      await act(async () => named(triggerLabel).click())
      const opt = [...document.querySelectorAll<HTMLButtonElement>('[data-anchored-popup] button')].find((b) => b.textContent?.includes(optionText))!
      await act(async () => opt.click())
    }
    await pickPopup('经典', '轻柔')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { ringback: 'gentle' } } })
    await pickPopup('系统/渠道默认', 'Kore · Google')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { voice: 'Kore' } } })
    await act(async () => named('高级声线设置').click())
    await pickPopup('跟随角色主声线', 'Kore · Google')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { ttsVoice: 'Kore' } } })
    await act(async () => named('Chat model').click())
    const follow = [...document.querySelector('[data-configured-model-picker]')!.querySelectorAll<HTMLElement>('button,[role=button]')].find((i) => i.textContent?.trim() === '跟随应用默认对话模型')!
    await act(async () => follow.click())
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { defaultModel: '' } } })

    await pickPopup('内置默认工作区（默认空间）', 'Project · E:/Project')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { defaultWorkspacePath: 'E:/Project' } } })
    await pickPopup('标准高自主（仅高危询问）', '替我批准')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { approvalMode: 'approve_for_me' } } })
    await pickPopup('跟随渠道', '30 分钟')
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { activityIdleMinutes: 30 } } })
    const turnsInput = container.querySelector<HTMLInputElement>('input[aria-label="冷启动消息数"]')!
    await setNativeValue(turnsInput, '36')
    await act(async () => turnsInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { recentMessageCount: 36 } } })
    await act(async () => named('开机自动启动').click())
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'setDevice', input: { device: 'autostart', enabled: true } } })
    await act(async () => named('恢复默认准则').click())
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'settings', request: { method: 'updateProfile', input: { dreamPrompt: '' } } })
  })

  for (const scenario of ['language', 'page', 'managed'] as const) {
    it.each(['outside', 'escape', 'trigger'])(`closes settings ${scenario} popup via %s`, async (action) => {
      if (scenario === 'managed') {
        Object.assign(window.workbench, {
          loadConfig: async () => ({ activeMode: 'api', providers: {}, terminalDefaultShell: 'auto' }),
          terminalWorkbenchShells: async () => ({ defaultShellId: 'auto', resolvedDefaultShellId: 'pwsh', shells: [{ id: 'pwsh', name: 'PowerShell', version: '7.7.0' }] }),
          terminalWorkbenchSetDefaultShell: vi.fn(),
        })
      }
      await mount(scenario === 'managed' ? 'window' : 'language')
      const label = scenario === 'language' ? '简体中文' : scenario === 'page' ? '更多' : '自动选择 (PowerShell 7.7.0)'
      const trigger = named(label)
      await act(async () => trigger.click())
      expect(container.querySelector('[data-anchored-popup]')).not.toBeNull()
      await act(async () => {
        if (action === 'trigger') trigger.click()
        else if (action === 'escape') (document.activeElement ?? document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        else for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) document.body.dispatchEvent(new MouseEvent(type, { bubbles: true }))
      })
      expect(container.querySelector('[data-anchored-popup]')).toBeNull()
    })
  }
})

describe('PredictionLearningPanel scope isolation, versioning, and preview dialog', () => {
  let root: Root
  let container: HTMLDivElement
  const listeners = new Set<(state: InstructionPredictionStateSnapshot) => void>()
  const confirm = vi.fn<WorkbenchUi['confirm']>()
  const panelUi = { confirm, notify: vi.fn(), tip: vi.fn() }
  const review = vi.fn<(input: PredictionLearningRequest) => Promise<PredictionLearningReview>>()
  const profile = { content: '全局画像', pendingSignalCount: 1, totalSignalCount: 3, updatedAt: null }
  const settings = DEFAULT_INSTRUCTION_PREDICTION_SETTINGS
  const makePanel = (scope: string, content: string): PredictionLearningReview => ({
    scope, version: scope + content, profile: { ...profile, content }, batchSize: 1, active: true, target: '本机模型',
  })

  function SettingsHarness() {
    const prediction = useInstructionPredictionState()
    return (
      <WorkbenchUiContext.Provider value={panelUi}>
        <output>{prediction.state.profile.content}</output>
        {predictionLearningPanel(prediction)}
      </WorkbenchUiContext.Provider>
    )
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState({ currentSessionId: 'abc', sessions: [], currentWorkspace: null, availableModels: [] })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getInstructionPredictionState: async () => ({ profile, settings }),
        onInstructionPredictionChanged: (fn: (state: InstructionPredictionStateSnapshot) => void) => { listeners.add(fn); return () => listeners.delete(fn) },
        reviewPredictionLearning: review,
      },
    })
    review.mockImplementation(async (input) => (input.kind === 'global' ? makePanel('global', '全局画像') : makePanel('session:abc', '会话画像')))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    listeners.clear()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  const button = (label: string) => [...container.querySelectorAll('button')].find((node) => node.textContent === label)!
  const selectScope = async (value: string) => {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="查看画像"]')!
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  it('aborts delayed clear confirmation on scope change and keeps scoped broadcasts out of global cache', async () => {
    let approve!: (answer: boolean) => void
    confirm.mockImplementation(() => new Promise((resolve) => { approve = resolve }))
    await act(async () => root.render(<SettingsHarness />))
    await act(async () => button('清理…').click())
    await selectScope('session')
    await act(async () => approve(true))
    expect(confirm.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    expect(review.mock.calls.some(([call]) => call.action === 'clear')).toBe(false)
    await act(async () => { for (const listener of listeners) listener({ scope: 'session:abc', settings, profile: { ...profile, content: '会话画像' } }) })
    expect(container.querySelector('output')?.textContent).toBe('全局画像')
    expect(container.querySelector('textarea')?.value).toBe('会话画像')
  })

  it('checks edited version across host broadcasts, identifies workspace scope, and opens scope-bound preview dialog', async () => {
    await act(async () => root.render(<SettingsHarness />))
    const textarea = container.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '新画像')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    review.mockImplementationOnce(async (input) => {
      expect(input).toMatchObject({ kind: 'global', action: 'save', content: '新画像', version: 'global全局画像' })
      for (const listener of listeners) listener({ settings: { ...settings }, profile: { ...profile, content: '新画像' } })
      return makePanel('global', '新画像')
    })
    await act(async () => button('保存画像').click())
    expect(container.querySelector('output')?.textContent).toBe('新画像')
    expect(button('保存画像')).toBeUndefined()

    review.mockResolvedValueOnce({
      ...makePanel('global', '新画像'),
      records: [
        { userMessage: '历史输入', inBatch: false },
        { userMessage: '先核实', inBatch: true, feedback: { outcome: 'accepted_edited', suggestedText: '马上做' } },
      ],
      preview: { systemPrompt: '摘要规则', userPrompt: '原始输入' },
    })
    const trigger = button('记录与提炼预览')
    trigger.focus()
    await act(async () => trigger.click())
    const dialog = container.querySelector('dialog[open]')!
    expect(dialog.querySelector('ol')?.textContent).toContain('马上做')
    expect(dialog.querySelector('ol')?.textContent).not.toContain('历史输入')
    await act(async () => button('本机保留 · 2').click())
    expect(dialog.querySelectorAll('li')).toHaveLength(2)
    await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })))
    expect(document.activeElement).toBe(trigger)

    useWorkbenchStore.setState({ currentSessionId: null, currentWorkspace: { id: 'ref', branch: 'main', name: '参考项目', path: 'E:/refs' } })
    await act(async () => root.render(null))
    await act(async () => root.render(<SettingsHarness />))
    review.mockResolvedValueOnce({ ...makePanel('workspace:reference', ''), active: false, batchSize: 0 })
    await selectScope('workspace')
    expect(container.textContent).toContain('工作区 · 参考项目')
    expect(container.textContent).toContain('学习目标 · 全局')
    expect(review.mock.calls.at(-1)?.[0]).toMatchObject({ action: 'inspect', kind: 'workspace', workspacePath: 'E:/refs' })
  })
})

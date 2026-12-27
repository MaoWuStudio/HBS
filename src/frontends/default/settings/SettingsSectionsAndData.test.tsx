// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { SessionArchiveBatchRequest, TrashItemDto } from '@shared/chat/workbenchProtocol'
import type { DictationRecordingItemDto, ModalitySettingsSnapshotDto, ModalitySettingsUpdatePayload } from '@shared/contracts/modalityRouting'
import type { StorageUsageSnapshotDto } from '@shared/contracts/storageManagement'
import {
  exportRegexRulesJson,
  mergeRegexRulesUpdate,
  readRegexRulesSettings,
  validateRegexRulesImport,
  type RegexRulesSettings,
  type RegexRulesUpdate,
  type RegexRulesWorkbenchApi,
} from '@shared/regex'
import type { WorktreeManagementSnapshot, WorktreePreferences } from '@shared/workspace/worktreeManagement'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'
import { WorkbenchCommandsProvider } from '@/features/commands/workbenchCommands'
import { normBlocks } from '@/features/configuration/prototypeFormModel'
import { buildSettingSearchEntries } from '@/features/configuration/settingsSearch'
import { getRegexRulesStoreSnapshot, resetRegexRulesStoreForTests, saveRegexRulesUpdate } from '@/features/regex/regexRulesStore'
import { useDisplayRegexProjection } from '@/features/regex/useDisplayRegexProjection'
import { toggleReplySpeech } from '@/features/voice/speechPlayback'
import { __resetVoicePersonalPreferencesForTests } from '@/features/voice/voicePersonalPreferences'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { settingsSection, usePrototypeSettingsNavigation } from './prototypeSettingsNavigation'
import { RegexSettingsSection } from './RegexSettingsSection'
import { StorageSettingsSection } from './StorageSettingsSection'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { createIdleComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import { useArchiveSettings } from './usePrototypeSettingsData'
import { useExtensionSettings } from './useExtensionSettings'
import type { SettingsSectionForm } from './settingsSectionForm'
import { usePrototypeWorktrees } from './usePrototypeWorktrees'
import { VoiceSettingsSection } from './VoiceSettingsSection'

const ui = vi.hoisted(() => ({
  notify: vi.fn(),
  confirm: vi.fn(async () => true),
}))

vi.mock('../shell/PrototypeUi', () => ({ usePrototypeUi: () => ui }))
vi.mock('../shell/WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ entries: [] }) }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({ useInstalledExtensions: () => ({ extensions: [], refresh: vi.fn() }) }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => undefined }))
vi.mock('@/theme/ThemeProvider', () => ({ useThemeOptional: () => ({ customizationSafeMode: false }) }))
vi.mock('@/features/voice/liveAudioBridge', () => ({
  listAudioMediaDevices: vi.fn(async () => ({
    inputs: [{ deviceId: 'default', label: '默认麦克风' }, { deviceId: 'usb-mic-1', label: 'Shure MV7 USB' }],
    outputs: [{ deviceId: 'default', label: '默认扬声器' }],
  })),
}))

function LocationProbe({ testId = 'location-probe' }: { testId?: string }) {
  const location = useLocation()
  return <div data-testid={testId}>{`${location.pathname}${location.search}`}</div>
}

const setInputValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const findButton = (label: string, scope: ParentNode) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.getAttribute('aria-label') === label || btn.textContent?.trim() === label)

describe('RegexSettingsSection and frontend regex projections', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    resetRegexRulesStoreForTests()
    ui.notify.mockClear()
    ui.confirm.mockReset().mockResolvedValue(true)
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { getLocalePreference: async () => 'zh-CN', synthesizeSpeech: vi.fn(async () => ({ ok: false, error: 'mock_stop' })) },
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    window.localStorage.clear()
    resetRegexRulesStoreForTests()
    vi.unstubAllGlobals()
  })

  const mountRegex = async () => {
    await act(async () => root.render(<I18nProvider><MemoryRouter><RegexSettingsSection /></MemoryRouter></I18nProvider>))
  }

  it('registers search metadata, opens on-demand sandbox presets, creates packs, and guards against ReDoS', async () => {
    expect(settingsSection('regex')).toBe('regex')
    const regexEntry = buildSettingSearchEntries((s) => s, []).find((entry) => entry.id === 'regex.rules')
    expect(regexEntry).toMatchObject({ section: 'regex', address: 'hongbaoshu://settings/regex' })
    expect(regexEntry?.keywords).toContain('脱敏')

    await mountRegex()
    expect(container.textContent).toContain('语音朗读净化')
    expect(container.querySelector('[data-testid="regex-sandbox-output"]')).toBeNull()

    await act(async () => findButton('启用规则组 基础证件与联系方式双向脱敏', container)!.click())
    await act(async () => findButton('试运行', container)!.click())
    const sandbox = container.querySelector('[role="dialog"]')!
    expect(sandbox.querySelector('[data-testid="regex-sandbox-output"]')).toBeNull()

    await act(async () => findButton('示例：Markdown 朗读', sandbox)!.click())
    expect(sandbox.querySelector('[data-testid="regex-sandbox-output"]')?.textContent).toContain('（代码片段已略过）')

    await act(async () => findButton('示例：证件与联系方式', sandbox)!.click())
    const cloudView = sandbox.querySelector('[data-testid="regex-sandbox-output"]')?.textContent ?? ''
    expect(cloudView).toContain('⟦手机号#1⟧')
    expect(cloudView).not.toContain('13812345678')
    expect(sandbox.querySelector('[data-testid="regex-sandbox-rehydrated"]')?.textContent).toContain('13812345678')

    // Close sandbox and create custom pack with ReDoS check + inline rule tester
    await act(async () => findButton('关闭', sandbox)?.click())
    await act(async () => findButton('新建规则组', container)!.click())
    const packDialog = container.querySelector('[role="dialog"]')!
    await setInputValue(packDialog.querySelector<HTMLInputElement>('input')!, '小说净化组')
    await act(async () => findButton('保存规则组', packDialog)!.click())
    expect(container.textContent).toContain('小说净化组')

    await act(async () => findButton('添加规则', container)!.click())
    const ruleDialog = container.querySelector('[role="dialog"]')!
    const inputs = [...ruleDialog.querySelectorAll<HTMLInputElement>('input')]
    await setInputValue(inputs[0]!, '清理催票')
    await setInputValue(inputs[1]!, '(a+)+')
    expect(ruleDialog.textContent).toContain('ReDoS')
    expect(findButton('保存规则', ruleDialog)!.disabled).toBe(true)

    await setInputValue(inputs[1]!, '求月票[^。]*')
    expect(findButton('保存规则', ruleDialog)!.disabled).toBe(false)
    await setInputValue(ruleDialog.querySelector<HTMLTextAreaElement>('[data-testid="regex-rule-inline-test-input"]')!, '本章完，求月票求订阅。')
    expect(ruleDialog.querySelector('[data-testid="regex-rule-inline-test-output"]')?.textContent).toBe('本章完，。')
    await act(async () => findButton('保存规则', ruleDialog)!.click())
    expect(container.textContent).toContain('清理催票')
  })

  it('keeps scope separators while typing and saves parsed lists across tier and chip changes', async () => {
    await mountRegex()
    await act(async () => findButton('新建规则组', container)!.click())
    const dialog = container.querySelector('[role="dialog"]')!
    const click = async (name: string) => act(async () => findButton(name, dialog)!.click())
    const append = async (field: HTMLInputElement | HTMLTextAreaElement, ...parts: string[]) => {
      await act(async () => field.focus())
      for (const part of parts) {
        const expected = field.value + part
        await setInputValue(field, expected)
        expect(field.value).toBe(expected)
      }
    }
    await setInputValue(dialog.querySelector<HTMLInputElement>('input')!, '多项范围')
    await click('场景')
    const scenes = dialog.querySelector<HTMLInputElement>('input[placeholder^="chat,"]')!
    await append(scenes, 'chat', '，', 'secretary')
    await act(async () => scenes.blur())
    await click('常规对话 (chat)')
    expect(scenes.value).toBe('secretary')
    await click('指定工作区')
    await append(dialog.querySelector<HTMLTextAreaElement>('textarea')!, 'D:/项目', '\n', 'E:/Team', ' ', 'B')
    await click('指定文件')
    await append(dialog.querySelector<HTMLTextAreaElement>('textarea')!, '*.md', '\n', '*.txt')
    const advanced = dialog.querySelector('details')!
    await act(async () => advanced.querySelector('summary')!.click())
    const models = advanced.querySelector<HTMLInputElement>('input:not([type="number"])')!
    await append(models, 'old-*')
    await setInputValue(models, '')
    expect(advanced.open).toBe(true)
    await append(models, 'a-*', ',', ' ', 'b-*', '，')
    await click('保存规则组')
    expect(getRegexRulesStoreSnapshot().settings.packs.find(pack => pack.name === '多项范围')?.scope).toEqual({
      tier: 'files',
      sceneMatchers: ['secretary'],
      workspacePaths: ['D:/项目', 'E:/Team B'],
      fileGlobs: ['*.md', '*.txt'],
      modelMatchers: ['a-*', 'b-*'],
    })
  })

  it('purifies Pre-TTS speech text and projects display-only text', async () => {
    await saveRegexRulesUpdate({
      upsertPacks: [{
        id: 'pack-display', name: '显示美化', enabled: true, source: 'user', scope: { tier: 'global' },
        rules: [{ id: 'hide-status', name: '隐藏状态块', enabled: true, matchMode: 'regex', pattern: '<status>[\\s\\S]*?<\\/status>', flags: 'gu', stages: ['display'], action: { type: 'replace', replacement: '' }, skipCodeBlocks: true }],
      }],
    })
    let rendered = ''
    function Probe() { rendered = useDisplayRegexProjection('正文内容<status>隐藏</status> `code <status>keep</status>`'); return <div>{rendered}</div> }
    await act(async () => root.render(<Probe />))
    expect(rendered).toBe('正文内容 `code <status>keep</status>`')

    const synthMock = vi.fn(async (_input: { text: string }) => ({ ok: false, error: 'done' }))
    Object.defineProperty(window, 'workbench', { configurable: true, value: { synthesizeSpeech: synthMock } })
    await toggleReplySpeech({ replyId: 'r-1', text: '## 标题\n点击 [这里](https://example.com) 查看\n```ts\nconst x = 1\n```' })
    const sentText = synthMock.mock.calls[0]?.[0]?.text ?? ''
    expect(sentText).toContain('（代码片段已略过）')
    expect(sentText).not.toContain('https://example.com')
  })

  it('connects to Host preload RegexRulesWorkbenchApi, supports builtin scope overrides/cloning, aligns vault stages, and syncs broadcasts', async () => {
    let hostSettings: RegexRulesSettings = readRegexRulesSettings({
      packs: [{ id: 'host-pack', name: '宿主保密规则组', enabled: true, source: 'user', scope: { tier: 'global' }, rules: [] }],
    })
    let broadcastListener: ((settings: RegexRulesSettings) => void) | null = null
    const hostBridge: RegexRulesWorkbenchApi = {
      getRegexRules: vi.fn(async () => hostSettings),
      updateRegexRules: vi.fn(async (patch: RegexRulesUpdate) => { hostSettings = readRegexRulesSettings(mergeRegexRulesUpdate(hostSettings.document, patch)); return hostSettings }),
      validateRegexRulesImport: vi.fn(async (json: string) => validateRegexRulesImport(json)),
      importRegexRules: vi.fn(async (json: string) => validateRegexRulesImport(json)),
      exportRegexRules: vi.fn(async (ids?: readonly string[]) => exportRegexRulesJson(hostSettings, ids)),
      onRegexRulesChanged: vi.fn((listener) => { broadcastListener = listener; return () => { if (broadcastListener === listener) broadcastListener = null } }),
    }
    resetRegexRulesStoreForTests()
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getLocalePreference: async () => 'zh-CN', ...hostBridge } })
    await mountRegex()
    expect(container.textContent).toContain('宿主保密规则组')

    await act(async () => findButton('调整规则组范围 基础证件与联系方式双向脱敏', container)!.click())
    const scopeDialog = container.querySelector('[role="dialog"]')!
    await act(async () => findButton('指定工作区', scopeDialog)!.click())
    await setInputValue(scopeDialog.querySelector<HTMLTextAreaElement>('textarea')!, 'D:/政务材料')
    await act(async () => findButton('保存适用范围', scopeDialog)!.click())
    expect(hostSettings.builtinOverrides['builtin.privacy-vault-basic']?.scope).toEqual({ tier: 'workspace', workspacePaths: ['D:/政务材料'] })

    await act(async () => findButton('调整规则组范围 基础证件与联系方式双向脱敏', container)!.click())
    await act(async () => findButton('恢复默认范围', container.querySelector('[role="dialog"]')!)!.click())
    expect(hostSettings.builtinOverrides['builtin.privacy-vault-basic']?.scope).toBeUndefined()

    await act(async () => findButton('复制为自定义规则组 公文国标标点归正', container)!.click())
    expect(container.textContent).toContain('公文国标标点归正（副本）')

    await act(async () => findButton('添加规则', container)!.click())
    const ruleDialog = container.querySelector('[role="dialog"]')!
    await act(async () => findButton('双向脱敏保管箱', ruleDialog)!.click())
    expect(findButton('发往模型前', ruleDialog)?.getAttribute('aria-pressed')).toBe('true')
    expect(findButton('仅界面显示', ruleDialog)?.getAttribute('aria-pressed')).toBe('false')
    const inputs = [...ruleDialog.querySelectorAll<HTMLInputElement>('input')]
    await setInputValue(inputs[0]!, '姓名脱敏')
    await setInputValue(inputs[1]!, '王建国')
    await act(async () => {
      findButton('发往模型前', ruleDialog)!.click()
      findButton('读取文件与工具时', ruleDialog)!.click()
      findButton('仅界面显示', ruleDialog)!.click()
    })
    expect(ruleDialog.textContent).toContain('双向脱敏保管箱需至少勾选')
    expect(findButton('保存规则', ruleDialog)!.disabled).toBe(true)
    await act(async () => { findButton('发往模型前', ruleDialog)!.click(); findButton('仅界面显示', ruleDialog)!.click() })
    await act(async () => findButton('保存规则', ruleDialog)!.click())
    expect(hostSettings.packs[0]?.rules[0]).toMatchObject({ name: '姓名脱敏', stages: ['prompt_projection'], action: { type: 'vault', category: '人名', remoteOnly: true } })

    const broadcasted = readRegexRulesSettings(mergeRegexRulesUpdate(hostSettings.document, {
      upsertPacks: [{ id: 'agent-created-pack', name: '智能体同步规则组', enabled: true, source: 'user', scope: { tier: 'global' }, rules: [] }],
    }))
    await act(async () => broadcastListener?.(broadcasted))
    expect(container.textContent).toContain('智能体同步规则组')
  })
})

describe('StorageSettingsSection and VoiceSettingsSection', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    __resetVoicePersonalPreferencesForTests()
    ui.notify.mockReset()
    ui.confirm.mockReset().mockResolvedValue(true)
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

  const makeStorageSnapshot = (overrides: Partial<StorageUsageSnapshotDto> = {}): StorageUsageSnapshotDto => ({
    scannedAt: 1700000000000, totalBytes: 120 * 1024 * 1024,
    appDataPath: 'C:\\Users\\example\\AppData\\Roaming\\HongBaoShu', appDataBytes: 100 * 1024 * 1024,
    categories: [
      { id: 'chats', bytes: 60 * 1024 * 1024, items: [{ id: 'activeChats', bytes: 30 * 1024 * 1024, itemCount: 12 }, { id: 'subagents', bytes: 10 * 1024 * 1024, itemCount: 5 }, { id: 'archivedChats', bytes: 5 * 1024 * 1024, itemCount: 3 }, { id: 'chatAttachments', bytes: 6 * 1024 * 1024 }, { id: 'generativeUi', bytes: 2 * 1024 * 1024 }, { id: 'sharedDatabase', bytes: 7 * 1024 * 1024 }] },
      { id: 'voiceMedia', bytes: 15 * 1024 * 1024, items: [{ id: 'ttsCache', bytes: 9 * 1024 * 1024 }, { id: 'liveVoiceRecordings', bytes: 4 * 1024 * 1024 }, { id: 'dictationRecordings', bytes: 2 * 1024 * 1024, itemCount: 6 }] },
      { id: 'worktrees', bytes: 20 * 1024 * 1024 },
      { id: 'browserExtensions', bytes: 8 * 1024 * 1024, items: [{ id: 'installedExtensions', bytes: 5 * 1024 * 1024 }, { id: 'authoredPluginSources', bytes: 1 * 1024 * 1024 }, { id: 'browserRuntimeData', bytes: 2 * 1024 * 1024 }] },
      { id: 'other', bytes: 17 * 1024 * 1024 },
    ],
    directories: [
      { target: 'app_data', path: 'C:\\Users\\example\\AppData\\Roaming\\HongBaoShu', bytes: 100 * 1024 * 1024, exists: true },
      { target: 'extensions_root', path: 'C:\\Users\\example\\AppData\\Roaming\\HongBaoShu\\extensions', bytes: 5 * 1024 * 1024, exists: true },
      { target: 'authoring_plugins_root', path: 'C:\\Users\\example\\AppData\\Roaming\\HongBaoShu\\authoring\\plugins', bytes: 1 * 1024 * 1024, exists: true },
      { target: 'worktrees_root', path: 'C:\\Users\\example\\Documents\\HongBaoShu\\Workspaces\\.hongbaoshu-worktrees', bytes: 20 * 1024 * 1024, exists: true },
    ],
    counts: { activeSessionCount: 12, subagentSessionCount: 5, archivedSessionCount: 3, trashedSessionCount: 1, managedWorktreeCount: 2, worktreeSnapshotCount: 2, dictationRecordingCount: 6 },
    issues: [],
    ...overrides,
  })

  it('renders StorageSettingsSection breakdown, folder browse actions, cache cleanup, and governance links', async () => {
    let currentSnapshot = makeStorageSnapshot({ sessionStorage: { historyBytes: 4096, rewindBytes: 0, textBytes: 100, imageBytes: 22, compressionSavingsBytes: 8192 } })
    const openStorageDirectory = vi.fn(async ({ target }: { target: string }) => ({ ok: true, path: target }))
    const clearStorageCache = vi.fn(async ({ target }: { target: string }) => {
      const zeroVoice = target === 'voice_recordings'
      currentSnapshot = makeStorageSnapshot({
        totalBytes: (zeroVoice ? 105 : 111) * 1024 * 1024,
        categories: currentSnapshot.categories.map((cat) =>
          cat.id === 'voiceMedia'
            ? { ...cat, bytes: zeroVoice ? 0 : 6 * 1024 * 1024, items: [{ id: 'ttsCache', bytes: 0 }, { id: 'liveVoiceRecordings', bytes: zeroVoice ? 0 : 4 * 1024 * 1024 }, { id: 'dictationRecordings', bytes: zeroVoice ? 0 : 2 * 1024 * 1024, itemCount: zeroVoice ? 0 : 6 }] }
            : cat,
        ),
      })
      return { ok: true, target, deletedFiles: zeroVoice ? 8 : 14, freedBytes: (zeroVoice ? 6 : 9) * 1024 * 1024, snapshot: currentSnapshot }
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { getLocalePreference: vi.fn(async () => 'zh-CN'), exportDiagnostics: vi.fn(async () => 'saved'), inspectStorageUsage: vi.fn(async () => currentSnapshot), openStorageDirectory, clearStorageCache },
    })

    await act(async () => root.render(<I18nProvider><MemoryRouter initialEntries={['/settings?section=storage']}><StorageSettingsSection /><LocationProbe /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-diagnostic-export')!.click())
    expect(window.workbench.exportDiagnostics).toHaveBeenCalledWith({ kind: 'recent' })
    expect(container.textContent).toContain('鸿宝书 占用 120 MB')
    expect(container.textContent).toContain('正文压缩已节省8.0 KB')
    expect(container.textContent).not.toContain('回收站')
    expect(container.querySelectorAll('.hbs-storage-bar-segment')).toHaveLength(5)

    for (const [label, target] of [['浏览应用数据文件夹', 'app_data'], ['浏览扩展与插件文件夹', 'extensions_root'], ['浏览自建插件源码文件夹', 'authoring_plugins_root']] as const) {
      await act(async () => findButton(label, container)!.click())
      expect(openStorageDirectory).toHaveBeenCalledWith({ target })
    }

    await act(async () => findButton('清理缓存', container)!.click())
    expect(ui.confirm).toHaveBeenCalledTimes(1)
    expect(ui.notify).toHaveBeenCalledWith('已清理语音朗读缓存，释放 9.0 MB。', 'info')
    expect(findButton('清理缓存', container)!.disabled).toBe(true)

    await act(async () => findButton('清理录音缓存', container)!.click())
    expect(clearStorageCache).toHaveBeenCalledWith({ target: 'voice_recordings' })
    expect(findButton('清理录音缓存', container)!.disabled).toBe(true)

    for (const [label, route] of [['管理扩展与插件', '/plugins?tab=installed'], ['管理工作树', '/settings?section=worktrees'], ['管理已归档对话', '/settings?section=archive']] as const) {
      await act(async () => findButton(label, container)!.click())
      expect(container.querySelector('[data-testid="location-probe"]')?.textContent).toBe(route)
    }
    expect(container.querySelector('button[aria-label="管理回收站与文件恢复历史"]')).toBeNull()
  })

  it('manages VoiceSettingsSection devices, hotkeys, retranscription, dictionary IME guard, corrections, and routing link', async () => {
    let modalityState: ModalitySettingsSnapshotDto = {
      imageGeneration: { execution: 'auto', preferenceRecognized: true, googleModel: 'gemini-image', openaiModel: 'gpt-image-2.6' },
      voice: {
        microphoneDeviceId: 'default',
        speechToText: { execution: 'auto', preferenceRecognized: true, streaming: false, effectiveStreaming: false, recognitionLanguage: 'auto', dictationBufferEnabled: true, vocabulary: ['鸿宝书'], googleModel: 'gemini-3.5-transcribe', openaiModel: 'gpt-transcribe' },
        textToSpeech: { execution: 'auto', preferenceRecognized: true, cacheMode: 'persistent', googleModel: 'gemini-3.1-flash-tts', openaiModel: 'gpt-realtime-2.1-mini', deepseekVoice: 'stella', googleVoice: 'Kore', openaiVoice: 'marin' },
        live: { execution: 'openai', preferenceRecognized: true, transcriptMode: 'card', recordingScope: 'both', recordingMode: 'persistent', googleModel: 'gemini-3.8-live', openaiModel: 'gpt-realtime-2.1', videoModel: 'gpt-live-1.2', googleVoice: 'Kore', openaiVoice: 'marin' },
        channels: { 'google-vertex': { channelId: 'google-vertex', configured: true, hasEnabledApiKey: true, protocol: 'google_vertex_native', supportsSpeechToText: true, supportsStreamingStt: true, supportsTextToSpeech: true, supportsLiveVoice: true } } as unknown as NonNullable<ModalitySettingsSnapshotDto['voice']>['channels'],
      },
      channels: {} as ModalitySettingsSnapshotDto['channels'],
    }
    let recordingsState: DictationRecordingItemDto[] = [
      { id: 'dict-failed-1', createdAt: 1_700_000_000_000, durationMs: 5200, byteLength: 166_400, mimeType: 'audio/wav', status: 'failed', error: 'API 429 rate limited' },
    ]
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: vi.fn(async () => 'zh-CN'),
        getModalitySettings: vi.fn(async () => modalityState),
        setModalitySettings: vi.fn(async (patch: ModalitySettingsUpdatePayload) => {
          const prevVoice = modalityState.voice!
          const sttPatch = patch.voice?.speechToText
          const livePatch = patch.voice?.live
          modalityState = {
            ...modalityState,
            voice: {
              ...prevVoice,
              microphoneDeviceId: patch.voice?.microphoneDeviceId === null ? 'default' : patch.voice?.microphoneDeviceId ?? prevVoice.microphoneDeviceId,
              cameraDeviceId: patch.voice?.cameraDeviceId === null ? 'default' : patch.voice?.cameraDeviceId ?? prevVoice.cameraDeviceId,
              speechToText: {
                ...prevVoice.speechToText,
                ...(sttPatch?.dictationPolicy && { dictationPolicy: sttPatch.dictationPolicy }),
                ...(sttPatch?.recognitionLanguage !== undefined ? { recognitionLanguage: sttPatch.recognitionLanguage } : {}),
                ...(sttPatch?.dictationBufferEnabled !== undefined ? { dictationBufferEnabled: sttPatch.dictationBufferEnabled } : {}),
                ...(sttPatch?.vocabulary !== undefined ? { vocabulary: sttPatch.vocabulary } : {}),
              },
              live: prevVoice.live ? {
                ...prevVoice.live,
                ...(livePatch?.videoModel !== undefined ? { videoModel: livePatch.videoModel ?? undefined } : {}),
                ...(livePatch?.recordVideo !== undefined ? { recordVideo: livePatch.recordVideo } : {}),
                ...(livePatch?.videoSharePolicy !== undefined ? { videoSharePolicy: livePatch.videoSharePolicy } : {}),
                ...(livePatch?.interactionReasoningMode !== undefined ? { interactionReasoningMode: livePatch.interactionReasoningMode } : {}),
              } : prevVoice.live,
            },
          }
          return modalityState
        }),
        voiceMediaPermissions: vi.fn(async () => ({
          platform: 'win32',
          microphone: 'granted',
          camera: 'granted',
          screen: 'granted',
        })),
        listDictationRecordings: vi.fn(async () => ({ ok: true, items: recordingsState, totalBytes: 166_400 })),
        retranscribeDictationRecording: vi.fn(async ({ id }: { id: string }) => {
          recordingsState = recordingsState.map((r) => (r.id === id ? { ...r, status: 'transcribed', transcript: '重转写成功的段落文本', error: undefined } : r))
          return { ok: true, text: '重转写成功的段落文本', item: recordingsState[0] }
        }),
        deleteDictationRecording: vi.fn(async () => ({ ok: true, deletedCount: 1 })),
      },
    })

    await act(async () =>
      root.render(
        <I18nProvider>
          <WorkbenchCommandsProvider>
            <MemoryRouter initialEntries={['/settings?section=voice']}>
              <WorkbenchUiContext.Provider value={{ ...ui, tip: () => ({ enter: vi.fn(), leave: vi.fn() }) }}>
                <VoiceSettingsSection />
              </WorkbenchUiContext.Provider>
              <LocationProbe testId="route-probe" />
            </MemoryRouter>
          </WorkbenchCommandsProvider>
        </I18nProvider>,
      ),
    )

    expect(container.textContent).toContain('Shure MV7 USB')
    expect(container.textContent).toContain('API 429 rate limited')
    const selects = [...container.querySelectorAll<HTMLSelectElement>('select')]
    await act(async () => { selects[0]!.value = 'usb-mic-1'; selects[0]!.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { selects[1]!.value = 'zh-CN'; selects[1]!.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(modalityState.voice?.microphoneDeviceId).toBe('usb-mic-1')
    expect(modalityState.voice?.speechToText.recognitionLanguage).toBe('zh-CN')
    expect(container.textContent).toContain('设备与画面权限')
    expect(container.textContent).toContain('画面共享确认')
    expect(container.textContent).toContain('GPT Live 1.2')
    await act(async () => { selects[3]!.value = 'always_allow'; selects[3]!.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(container.textContent).toContain('实时交互推理策略')
    expect(selects[4]!.value).toBe('inherit')
    const reasoningInfoBtn = container.querySelector<HTMLButtonElement>('button[aria-label="实时交互推理策略说明"]')!
    expect(reasoningInfoBtn.getAttribute('data-hbs-tooltip')).toContain('Prompt Cache')
    expect(reasoningInfoBtn.getAttribute('title')).toBeNull()
    await act(async () => { selects[4]!.value = 'adaptive_high'; selects[4]!.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(modalityState.voice?.live?.interactionReasoningMode).toBe('adaptive_high')
    const record = container.querySelector<HTMLButtonElement>('button[aria-label="本地录制通话共享画面"]')!
    expect(record.getAttribute('aria-checked')).toBe('false')
    await act(async () => record.click())
    expect(modalityState.voice?.live?.recordVideo).toBe(true)
    expect(modalityState.voice?.live?.videoSharePolicy).toBe('always_allow')
    await act(async () => findButton('前往语音能力路由 ›', container)!.click())
    expect(container.querySelector('[data-testid="route-probe"]')?.textContent).toBe('/agent?section=route&tab=voice')

    await act(async () => findButton('高级', container)!.click())
    const holdBtn = findButton('听写快捷键', container)!
    await act(async () => holdBtn.click())
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', altKey: true, bubbles: true })))
    expect(holdBtn.textContent).toContain('Alt+M')

    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('重转写'))!.click())
    expect(container.textContent).toContain('重转写成功的段落文本')

    // Dictionary modal with IME composing guard
    await act(async () => findButton('管理', container)!.click())
    const dictInput = container.querySelector<HTMLInputElement>('dialog .hbs-voice-dict-input')!
    await setInputValue(dictInput, 'PromptEnvelope, Worktree')
    await act(async () => dictInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })))
    expect(modalityState.voice?.speechToText.vocabulary).toEqual(['鸿宝书'])
    await act(async () => dictInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true })))
    expect(modalityState.voice?.speechToText.vocabulary).toEqual(['鸿宝书', 'PromptEnvelope', 'Worktree'])
    await act(async () => findButton('关闭', container.querySelector('dialog')!)?.click())

    // Explicit corrections remain separate from personal vocabulary
    const selectByName = async (name: string, value: string) => {
      const field = [...container.querySelectorAll('select')].find((item) => item.getAttribute('aria-label') === name || item.closest('label')?.textContent?.startsWith(name))!
      await act(async () => { field.value = value; field.dispatchEvent(new Event('change', { bubbles: true })) })
    }
    const inputByLabel = async (name: string, value: string) => {
      const field = [...container.querySelectorAll('input')].find((item) => item.closest('label')?.textContent?.startsWith(name))!
      await setInputValue(field, value)
    }
    await selectByName('听写模式', 'natural')
    await act(async () => findButton('使用术语与纠正', container)!.click())
    await act(async () => findButton('记录明确纠正', container)!.click())
    await selectByName('来源', 'correction')
    await inputByLabel('原词', '宏文制读')
    await inputByLabel('目标词', '鸿文智读')
    await act(async () => findButton('添加词条', container)!.click())
    expect(modalityState.voice?.speechToText.dictationPolicy?.terms).toEqual([{ from: '宏文制读', to: '鸿文智读', source: 'correction', kind: 'context', pending: true }])
    await act(async () => findButton('确认加入', container)!.click())
    expect(modalityState.voice?.speechToText.dictationPolicy?.terms[0]?.pending).toBe(false)
    await act(async () => findButton('撤回', container)!.click())
    expect(modalityState.voice?.speechToText.dictationPolicy?.terms[0]?.pending).toBe(true)
    await act(async () => findButton('删除词条', container)!.click())
    expect(modalityState.voice?.speechToText.dictationPolicy?.terms).toEqual([])
    expect(modalityState.voice?.speechToText.vocabulary).toEqual(['鸿宝书', 'PromptEnvelope', 'Worktree'])

    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('前往语音能力路由'))!.click())
    expect(container.querySelector('[data-testid="route-probe"]')?.textContent).toBe('/agent?section=route&tab=voice')
  })
})

describe('useArchiveSettings and usePrototypeWorktrees', () => {
  const workspace = { id: 'ws', name: 'Workspace', path: 'F:/workspace', branch: '' }
  const createdAt = '2026-11-07T12:00:00Z'

  function ArchiveHarness() {
    const model = useArchiveSettings()
    return <ConfigurationTemplate values={{ v: { isFormView: true, isSettings: true, setShowBody: true, setBlocks: normBlocks(model.blocks) } }} />
  }

  function NavProbe() {
    const nav = usePrototypeSettingsNavigation('storage', () => {})
    return <div>{nav.setGroups.flatMap((group) => group.items.map((item) => item.name)).join(' | ')}</div>
  }

  afterEach(() => vi.unstubAllGlobals())

  async function withArchive(
    test: (input: {
      container: HTMLElement
      findToolbarButton: (label: string) => HTMLButtonElement | undefined
      clickToolbarButton: (label: string) => Promise<void>
      clickRowCheckbox: (title: string, shiftKey?: boolean) => Promise<void>
      trashSession: ReturnType<typeof vi.fn>
      removePermanent: ReturnType<typeof vi.fn>
      changeSessionArchives: ReturnType<typeof vi.fn>
      trashList: ReturnType<typeof vi.fn>
      listSessions: ReturnType<typeof vi.fn>
      addArchivedSession: (session: SessionInfo) => void
    }) => Promise<void>,
    options: { failDeleteId?: string; failRestoreId?: string } = {},
  ) {
    let storeSessions: SessionInfo[] = [
      { id: 's1', title: 'Session One', createdAt: 10, updatedAt: 100, archivedAt: 300, archiveReason: 'manual', workspacePath: workspace.path, messageCount: 4 },
      { id: 's2', title: 'Session Two', createdAt: 20, updatedAt: 200, archivedAt: 200, archiveReason: 'auto', workspacePath: workspace.path, messageCount: 2 },
      { id: 'active-chat', title: 'Active Session', createdAt: 30, updatedAt: 400, workspacePath: workspace.path, messageCount: 6 },
    ]
    let trashedItems: TrashItemDto[] = [
      { id: 'session:s3', entityId: 's3', title: 'Session Three', kind: 'session', deletedAt: '1970-01-01T00:00:00.100Z', projectPath: workspace.path, metadata: { messageCount: 8 } },
      { id: 'session:internal-1', entityId: 'internal-1', title: 'Internal Ephemeral', kind: 'session', deletedAt: createdAt, metadata: { sessionVisibility: 'internal' } },
    ]
    const trashList = vi.fn(async () => ({ items: trashedItems }))
    const trashSession = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      const found = storeSessions.find((session) => session.id === sessionId)
      if (found) {
        trashedItems = [...trashedItems.filter((item) => item.entityId !== sessionId), { id: `session:${sessionId}`, entityId: sessionId, title: found.title, kind: 'session', deletedAt: new Date(found.archivedAt ?? 100).toISOString() }]
      }
      return { item: null, items: trashedItems }
    })
    const removePermanent = vi.fn(async ({ itemId }: { itemId: string }) => {
      const normalized = itemId.replace(/^session:/u, '')
      if (normalized === options.failDeleteId || itemId === options.failDeleteId) throw new Error('session busy')
      trashedItems = trashedItems.filter((item) => item.id !== itemId && item.entityId !== normalized)
      return { item: null, items: trashedItems }
    })
    const changeSessionArchives = vi.fn(async (request: SessionArchiveBatchRequest) => {
      const changedIds: string[] = [], restoredSessions: SessionInfo[] = [], failures: { sessionId: string; message: string }[] = []
      for (const { sessionId, trashItemId } of request.entries) {
        if (sessionId === options.failRestoreId) { failures.push({ sessionId, message: 'restore failed' }); continue }
        const item = trashedItems.find((entry) => entry.id === trashItemId)
        if (item) {
          restoredSessions.push({ id: sessionId, title: item.title, createdAt: 1, updatedAt: 500, messageCount: 8 })
          trashedItems = trashedItems.filter((entry) => entry !== item)
        }
        changedIds.push(sessionId)
      }
      return { changedAt: 600, changedIds, restoredSessions, failures }
    })
    const listSessions = vi.fn(async () => storeSessions)
    const removeSession = vi.fn(async (sessionId: string) => {
      await trashSession({ sessionId })
      storeSessions = storeSessions.filter((session) => session.id !== sessionId)
      useWorkbenchStore.setState({ sessions: storeSessions })
    })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', trashList, trashSession, trashDeletePermanent: removePermanent, changeSessionArchives, listSessions })
    ui.confirm.mockReset().mockResolvedValue(true)
    ui.notify.mockReset()
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: workspace, workspaces: [workspace], sessions: storeSessions, removeSession })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const findToolbarButton = (label: string) => {
      const toolbar = container.querySelector('[role="toolbar"]')
      return toolbar ? [...toolbar.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label) : undefined
    }
    const clickToolbarButton = async (label: string) => {
      const button = findToolbarButton(label)
      expect(button).toBeDefined()
      await act(async () => button!.click())
    }
    const clickRowCheckbox = async (title: string, shiftKey = false) => {
      const checkbox = container.querySelector<HTMLButtonElement>(`button[role="checkbox"][aria-label="${title}"]`)!
      await act(async () => { checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey })) })
    }
    try {
      await act(async () => root.render(<I18nProvider><MemoryRouter><ArchiveHarness /></MemoryRouter></I18nProvider>))
      await test({
        container, findToolbarButton, clickToolbarButton, clickRowCheckbox, trashSession, removePermanent, changeSessionArchives, trashList, listSessions,
        addArchivedSession: (session) => { storeSessions = [...storeSessions, session]; useWorkbenchStore.setState({ sessions: storeSessions }) },
      })
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  }

  it('redirects legacy trash links, filters archived/trashed rows, and supports batch delete/restore with range select and failure isolation', async () => {
    expect(settingsSection('trash')).toBe('storage')
    expect(settingsSection('archive')).toBe('archive')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN' })
    const navHost = document.createElement('div')
    document.body.append(navHost)
    const navRoot = createRoot(navHost)
    try {
      await act(async () => navRoot.render(<I18nProvider><NavProbe /></I18nProvider>))
      expect(navHost.textContent).toContain('存储')
      expect(navHost.textContent).toContain('已归档对话')
      expect(navHost.textContent).not.toContain('回收站')
    } finally {
      await act(async () => navRoot.unmount())
      navHost.remove()
    }

    // Batch permanent delete + concurrent new archive preservation
    await withArchive(async ({ container, findToolbarButton, clickToolbarButton, clickRowCheckbox, trashSession, removePermanent, addArchivedSession }) => {
      expect(container.textContent).not.toContain('Active Session')
      expect(container.textContent).not.toContain('Internal Ephemeral')
      expect(findToolbarButton('恢复')?.getAttribute('aria-disabled')).toBe('true')
      await clickRowCheckbox('Session One')
      await clickRowCheckbox('Session Three')
      ui.confirm.mockImplementationOnce(async () => {
        addArchivedSession({ id: 's4', title: 'Unseen Archived', createdAt: 40, updatedAt: 500, archivedAt: 500, workspacePath: workspace.path, messageCount: 1 })
        return true
      })
      await clickToolbarButton('永久删除（2）')
      expect(trashSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1' })
      expect(removePermanent).toHaveBeenCalledTimes(2)
      expect(container.textContent).toContain('Session Two')
      expect(container.textContent).toContain('Unseen Archived')
    })

    // Batch restore with cancel, authoritative trash dedup, single store commit, and origin labels
    await withArchive(async ({ container, findToolbarButton, clickToolbarButton, clickRowCheckbox, changeSessionArchives, trashList, listSessions, addArchivedSession }) => {
      await act(async () => addArchivedSession({ id: 's3', title: 'Stale archive title', messageCount: 0, createdAt: 2, updatedAt: 3, archivedAt: 4, archiveReason: 'manual' }))
      expect(container.textContent).not.toContain('Stale archive title')
      for (const [title, label] of [['Session One', '手动归档'], ['Session Two', '自动归档'], ['Session Three', '回收站']]) {
        expect(container.querySelector(`[aria-label="${title}"]`)?.closest('.hbs-configuration-check-row')?.textContent).toContain(label)
      }
      await clickRowCheckbox('Session One')
      await clickRowCheckbox('Session Three')
      ui.confirm.mockResolvedValueOnce(false)
      await clickToolbarButton('恢复（2）')
      expect(changeSessionArchives).not.toHaveBeenCalled()
      ui.confirm.mockResolvedValueOnce(true)
      const commits = vi.fn()
      const unsub = useWorkbenchStore.subscribe((state, prev) => { if (state.sessions !== prev.sessions) commits() })
      try { await clickToolbarButton('恢复（2）') } finally { unsub() }
      expect(changeSessionArchives).toHaveBeenCalledExactlyOnceWith({ operation: 'restore', entries: [{ sessionId: 's1' }, { sessionId: 's3', trashItemId: 'session:s3' }] })
      expect(commits).toHaveBeenCalledOnce()
      expect(trashList).toHaveBeenCalledOnce()
      expect(listSessions).not.toHaveBeenCalled()
      expect(ui.notify).toHaveBeenCalledWith('已恢复 2 个会话', 'success')
      expect(findToolbarButton('恢复')?.getAttribute('aria-disabled')).toBe('true')
    })

    // Row click, Shift-range select, toolbar arrow roving focus, select-all
    await withArchive(async ({ container, findToolbarButton, clickToolbarButton, clickRowCheckbox, removePermanent }) => {
      const restoreBtn = findToolbarButton('恢复')!
      const deleteBtn = findToolbarButton('永久删除')!
      await act(async () => { restoreBtn.focus(); restoreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
      expect(document.activeElement).toBe(deleteBtn)
      const titleSpan = (title: string) => [...container.querySelectorAll<HTMLSpanElement>('span')].find((s) => s.textContent === title)!
      await act(async () => titleSpan('Session One').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
      await act(async () => titleSpan('Session Three').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })))
      expect(findToolbarButton('恢复（3）')).toBeDefined()
      await clickRowCheckbox('Session One')
      expect(findToolbarButton('恢复（2）')).toBeDefined()
      await clickToolbarButton('全选')
      await clickToolbarButton('永久删除（3）')
      expect(removePermanent).toHaveBeenCalledTimes(3)
      expect(container.textContent).toContain('没有已归档对话')
    })

    // Per-session failure isolation on delete and restore
    await withArchive(async ({ container, findToolbarButton, clickToolbarButton, clickRowCheckbox }) => {
      await clickRowCheckbox('Session One')
      await clickRowCheckbox('Session Two')
      await clickToolbarButton('永久删除（2）')
      expect(container.textContent).toContain('已删除 1 个会话，1 个会话未删除。')
      expect(container.textContent).toContain('session busy')
      expect(findToolbarButton('永久删除（1）')).toBeDefined()
    }, { failDeleteId: 's2' })

    await withArchive(async ({ container, findToolbarButton, clickToolbarButton, clickRowCheckbox }) => {
      await clickRowCheckbox('Session One')
      await clickRowCheckbox('Session Three')
      await clickToolbarButton('恢复（2）')
      expect(container.textContent).toContain('已恢复 1 个会话，1 个会话未恢复。')
      expect(container.textContent).toContain('restore failed')
      expect(findToolbarButton('恢复（1）')).toBeDefined()
    }, { failRestoreId: 's3' })
  })

  it('manages Worktrees settings: empty/non-git/error states, retention, creation, removal, and save failure isolation', async () => {
    const base = { id: 'base', name: 'Repository', path: 'F:/repo', branch: 'main', kind: 'main' as const }
    let prefs: WorktreePreferences = { rootPath: null, fetchBeforeCreate: false, autoCleanup: false, keepCount: 15 }
    let snapshot: WorktreeManagementSnapshot = {
      preferences: prefs, resolvedRootPath: 'F:/trees', isGitRepo: true,
      worktrees: [
        { ...base, basePath: base.path, main: true, managed: false, dirtyCount: 0, createdAt: 1 },
        { id: 'tree', name: 'Task worktree', path: 'F:/trees/task', branch: 'feature/task', basePath: base.path, baseWorkspaceId: 'base', main: false, managed: true, dirtyCount: 2, createdAt: 2 },
      ],
    }
    const read = vi.fn(async () => snapshot)
    const readPreferences = vi.fn(async () => ({ ...prefs, resolvedRootPath: prefs.rootPath ?? 'F:/trees' }))
    const save = vi.fn(async (patch: Partial<WorktreePreferences>) => { prefs = { ...prefs, ...patch }; return { ...prefs, resolvedRootPath: prefs.rootPath ?? 'F:/trees' } })
    const remove = vi.fn(async () => { snapshot = { ...snapshot, worktrees: snapshot.worktrees.filter((e) => e.main) }; return { items: [] } })
    const create = vi.fn().mockResolvedValue(snapshot.worktrees[1])
    const openConfig = vi.fn().mockResolvedValue(undefined)
    ui.confirm.mockReset().mockResolvedValue(true)
    ui.notify.mockReset()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: base, workspaces: [base], sessions: [] })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: async () => 'zh-CN', getWorktreePreferences: readPreferences, readWorkspaceWorktrees: read,
        setWorktreePreferences: save, onWorktreesChanged: () => () => undefined, openWorktreeConfiguration: openConfig,
        loadWorkspaces: async () => [base], removeWorkspaceWorktree: remove, createWorkspaceWorktree: create,
      },
    })

    function WorktreesHarness() {
      const model = usePrototypeWorktrees(true)
      return <ConfigurationTemplate values={{ v: { isFormView: true, isSettings: true, setShowBody: true, setBlocks: normBlocks(model.blocks), ...model.values } }} />
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const click = async (label: string) => {
      const btn = findButton(label, container)
      expect(btn, label).toBeDefined()
      await act(async () => btn!.click())
    }
    try {
      await act(async () => root.render(<I18nProvider><MemoryRouter><WorktreesHarness /></MemoryRouter></I18nProvider>))

      // Retention stays hidden until autoCleanup enabled, reports write failure inline, then saves acknowledged keepCount
      expect(container.querySelector('input[aria-label="保留数量"]')).toBeNull()
      save.mockRejectedValueOnce(new Error('写入失败'))
      await click('自动清理旧工作树')
      expect(container.querySelector('input[aria-label="保留数量"]')).toBeNull()
      expect(container.textContent).toContain('写入失败')
      expect(ui.notify).not.toHaveBeenCalled()

      await click('自动清理旧工作树')
      expect(save).toHaveBeenCalledWith({ autoCleanup: true })
      const keepInput = container.querySelector<HTMLInputElement>('input[aria-label="保留数量"]')!
      await setInputValue(keepInput, '22')
      await act(async () => keepInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
      expect(save).toHaveBeenLastCalledWith({ keepCount: 22 })

      // Create & remove worktree
      await click('＋ 新建')
      await setInputValue(container.querySelector<HTMLInputElement>('input[placeholder="现有分支或新分支名称"]')!, 'feature/new')
      await click('创建')
      expect(create).toHaveBeenCalledWith({ workspacePath: 'F:/repo', branch: 'feature/new', baseRef: 'HEAD' })
      await click('移除')
      expect(remove).toHaveBeenCalledWith({ workspacePath: 'F:/repo', worktreeId: 'tree' })
      expect(container.textContent).not.toContain('F:/trees/task')

      // Non-git folder empty state, missing workspace, real read errors, and preference error resilience
      snapshot = { ...snapshot, isGitRepo: false, worktrees: [] }
      await act(async () => useWorkbenchStore.setState({ currentWorkspace: { ...base, id: 'notes', path: 'F:/notes' } }))
      expect(container.textContent).toContain('这个工作区不是 Git 仓库')
      await click('打开配置文件 ↗')
      expect(openConfig).toHaveBeenCalledOnce()

      await act(async () => useWorkbenchStore.setState({ currentWorkspace: null, workspaces: [] }))
      expect(container.textContent).toContain('请先选择工作区')

      read.mockRejectedValueOnce(new Error('fatal: bad config line 4'))
      await act(async () => useWorkbenchStore.setState({ currentWorkspace: base, workspaces: [base] }))
      expect(container.textContent).toContain('fatal: bad config line 4')

      readPreferences.mockRejectedValueOnce(new Error('worktree_state_unreadable'))
      snapshot = { ...snapshot, isGitRepo: true, metadataIssues: ['worktree_state_unreadable'], worktrees: [{ id: 'tree', name: 'Task worktree', path: 'F:/trees/task', branch: 'feature/task', basePath: base.path, baseWorkspaceId: 'base', main: false, managed: true, dirtyCount: null, createdAt: 2 }] }
      await act(async () => useWorkbenchStore.setState({ currentWorkspace: { ...base, path: 'F:/repo/nested' } }))
      expect(container.textContent).toContain('变更状态不可用')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('renders Windows UAC elevation controls under Desktop Control when matched by packageId rather than opaque extension.id', async () => {
    const extension: InstalledExtension = {
      id: 'ext-install-opaque-cu-1',
      packageId: 'hbs.computer-use',
      name: '桌面控制',
      version: '0.1.0',
      enabled: true,
      installedAt: '2026-12-20T00:00:00.000Z',
      source: 'local',
      bundledCapabilities: { skills: false, mcp: false },
      settings: { showTargetBorder: true },
      contributes: {
        actions: [],
        apps: [],
        settings: [{ id: 'showTargetBorder', label: '显示操控边框提示', description: '', type: 'boolean', default: true }],
        themes: [],
        tools: [],
      },
    }
    const baseSnapshot = createIdleComputerUseStatusSnapshot({ supported: true, pluginReady: true, elevated: false, elevationSupported: true })
    const elevatedSnapshot = { ...baseSnapshot, elevated: true, elevationPersistent: true, elevationInstalled: true }
    let onStateChange!: (snapshot: typeof baseSnapshot) => void
    const computerUseGetState = vi.fn(async () => baseSnapshot)
    const computerUseControl = vi.fn(async ({ action }: { action: string }) => ({
      snapshot: action === 'request-elevation' ? elevatedSnapshot : baseSnapshot,
      requiresContinuationTurn: false,
    }))

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      computerUseGetState,
      computerUseControl,
      onComputerUseStateChanged: (listener: typeof onStateChange) => {
        onStateChange = listener
        return () => {}
      },
    })

    function ComputerUseExtensionHarness() {
      const form = {
        uiText: (text: string) => text,
        busy: false,
        run: async (task: () => Promise<void>) => { await task() },
        toggle: (label: string, on: boolean, click: () => void, desc = '') => ({ label, desc, isToggle: true, toggleOn: on, click }),
        dropdown: (label: string, value: string) => ({ label, value, isSelect: true }),
      } as unknown as SettingsSectionForm
      const model = useExtensionSettings(form, { extension })
      return <ConfigurationTemplate values={{ v: { isFormView: true, isSettings: true, setShowBody: true, setBlocks: normBlocks(model.blocks) } }} />
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<I18nProvider><MemoryRouter><ComputerUseExtensionHarness /></MemoryRouter></I18nProvider>))
      expect(computerUseGetState).toHaveBeenCalledOnce()
      expect(container.textContent).toContain('管理员窗口控制')
      expect(container.textContent).toContain('按需授权')
      expect(container.textContent).toContain('普通窗口无需管理员权限')
      expect(computerUseControl).not.toHaveBeenCalled()

      const grantBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '开启长期授权')
      expect(grantBtn).toBeDefined()
      await act(async () => grantBtn!.click())
      expect(computerUseControl).toHaveBeenCalledWith({ action: 'request-elevation' })
      expect(container.textContent).toContain('已长期授权')
      expect(container.textContent).not.toContain('开启长期授权')

      const revokeBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '撤销授权')
      expect(revokeBtn).toBeDefined()
      await act(async () => revokeBtn!.click())
      expect(computerUseControl).toHaveBeenCalledWith({ action: 'revoke-elevation' })
      expect(container.textContent).toContain('按需授权')

      await act(async () => onStateChange({ ...baseSnapshot, elevated: true }))
      expect(container.textContent).toContain('临时授权中')
      expect(container.textContent).not.toContain('已长期授权')

      await act(async () => onStateChange({ ...baseSnapshot, elevationInstalled: true }))
      expect(container.textContent).toContain('长期授权待更新')
      expect(container.textContent).toContain('更新授权')
      expect(container.textContent).toContain('撤销授权')
      await act(async () => onStateChange({ ...baseSnapshot, elevationSupported: false }))
      expect(container.textContent).not.toContain('管理员窗口控制')
      expect(computerUseControl).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

// SPDX-License-Identifier: MPL-2.0
import { act, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, vi } from 'vitest'

export type PublicModel = {
  id: string
  name: string
  description?: string
  source: { id: string; name: string; kind?: 'api' | 'subscription' | 'local' }
}

export const defaultComposerModels: PublicModel[] = [
  { id: 'native::model-a', name: 'Model A', source: { id: 'channel-a', name: 'Provider A' } },
  { id: 'native::model-b', name: 'Model B', source: { id: 'channel-b', name: 'Provider B' } },
]

const composerMocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendRich: vi.fn(),
  select: vi.fn(),
  stop: vi.fn(),
  permission: vi.fn(),
  setDefaultPermission: vi.fn(),
  readPermission: vi.fn(),
  catalog: vi.fn(),
  command: vi.fn(),
  compact: vi.fn(),
  quotas: vi.fn(),
}))
const composerLocale = vi.hoisted(() => ({ value: 'zh-CN' as 'zh-CN' | 'en-US', translateKeys: false }))
const composerRenders = vi.hoisted(() => vi.fn())
const composerConversationState = vi.hoisted(() => ({ activity: 'idle' as 'idle' | 'in_progress' }))
const composerPublicModels = vi.hoisted(() => ({ items: [] as PublicModel[] }))

export {
  composerConversationState,
  composerLocale,
  composerMocks,
  composerPublicModels,
  composerRenders,
}

vi.mock('@/app/workbenchBridge', async (original) => ({
  ...await original<typeof import('@/app/workbenchBridge')>(),
  sendChatMessage: composerMocks.sendRich,
  compactContext: composerMocks.compact,
}))
vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  return {
    useI18n: () => ({
      locale: composerLocale.value,
      t: composerLocale.value === 'zh-CN' && !composerLocale.translateKeys
        ? (key: string) => key
        : createTranslator(composerLocale.value),
    }),
  }
})
vi.mock('@hongbaoshu/frontend-api/experimental', async () => {
  const { useWorkbenchStore } = await import('@/store')
  return {
    useHbsFrontendClient: () => ({
      capabilities: {},
      conversation: {
        subscribe: useWorkbenchStore.subscribe,
        getSnapshot: () => ({ sessionId: useWorkbenchStore.getState().currentSessionId, activity: composerConversationState.activity }),
      },
    }),
    useHbsConversation: () => ({
      sessionId: useWorkbenchStore((state) => state.currentSessionId),
      activity: composerConversationState.activity,
      items: [],
    }),
    useHbsConversationActions: () => {
      composerRenders()
      return { send: composerMocks.send, stop: composerMocks.stop }
    },
    useHbsModels: () => ({
      selectedModelId: useWorkbenchStore((state) => state.selectedModel) || null,
      items: composerPublicModels.items,
    }),
    useHbsModelActions: () => ({ select: composerMocks.select }),
  }
})

import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { normalizeProviderMessageMetadata, type ProviderCredentialRoutingMetadata, type ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import type { ExtensionSlashCommandContribution, ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import type { LiveVoiceEventDto } from '@shared/contracts/modalityRouting'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { initialState, useWorkbenchStore } from '@/store'
import { NativeSurfaceVisibilityProvider, useNativeSurfaceVisible } from '@/features/workbench/nativeSurfaceVisibility'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { PrototypeComposer, PrototypeComposerSurface } from '../PrototypeComposer'
import { usePrototypeComposerModel, type PrototypeComposerOptions } from '../prototypeComposerModel'
import type { ChatComposerDraft } from '../../history/useChatHistoryRewindDraft'

export const digest = (value: string) => `sha256:${value.repeat(64)}` as const
export const noop = () => undefined

export function skillAsset(id: string, slots: string[], enabled = true): AssetInventoryEntry<SkillAsset> {
  return {
    kind: 'skill',
    scope: 'profile',
    manifestPath: `skills/${id}/asset.json`,
    asset: {
      kind: 'skill',
      id,
      name: id,
      schemaVersion: 1,
      version: '1',
      source: 'local',
      scope: 'global',
      enabled,
      slots,
      entry: 'SKILL.md',
      description: `Description ${id}`,
      metadata: { body: 'Actual body' },
    },
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

export function SubmissionProbe(props: PrototypeComposerOptions) {
  const model = usePrototypeComposerModel(props)
  return (
    <>
      <PrototypeComposerSurface model={model} />
      <output data-submitting={String(model.draft.submitting)} />
    </>
  )
}

export const requestUsage: ProviderUsageMetadata = {
  scope: 'request',
  source: 'api',
  rawInputTokenSemantics: 'includes_cache_read_and_creation',
  rawOutputTokenSemantics: 'includes_reasoning',
  totalTokenSemantics: 'input_plus_output',
}

export const quotaSnapshot = (provider = 'channel-a', amount = '19.38'): ProviderQuotaSnapshot => ({
  generatedAt: 1,
  channels: [{
    id: provider,
    provider,
    name: `${provider} account`,
    source: 'deepseek_balance',
    status: 'ready',
    checkedAt: 1,
    observedAt: 1,
    reading: { windows: [], balances: [{ id: 'CNY', currency: 'CNY', amount }] },
  }],
})

export const routedMessage = (
  id: string,
  credentialId: string,
  reason: ProviderCredentialRoutingMetadata['reason'],
  provider = 'channel-a',
) => ({
  id,
  role: 'assistant' as const,
  content: '',
  timestamp: 1,
  isComplete: true,
  meta: normalizeProviderMessageMetadata({ providerCredentialRouting: { provider, credentialId, reason } }),
})

export const identityQuota = (...identities: [string, string][]): ProviderQuotaSnapshot => ({
  generatedAt: 1,
  channels: identities.map(([id, name]) => ({
    id: `channel-a:key:${id}`,
    provider: 'channel-a',
    name,
    source: 'none',
    status: 'not_integrated',
    checkedAt: 1,
  })),
})

export const originalEditDraft = (): ChatComposerDraft => ({
  text: 'Original message',
  quotes: [],
  expandedQuotes: {},
  attachments: [{ id: 'kept', type: 'file', name: 'kept.txt', content: 'aGk=', mimeType: 'text/plain', size: 2 }],
})

export interface DictationFixture {
  getModalitySettings: ReturnType<typeof vi.fn>
  startLiveVoiceCall: ReturnType<typeof vi.fn>
  stopLiveVoiceCall: ReturnType<typeof vi.fn>
  finishDictation: ReturnType<typeof vi.fn>
  sendLiveVoiceAudio: ReturnType<typeof vi.fn>
  transcribeSpeech: ReturnType<typeof vi.fn>
  onLiveVoiceEvent: (cb: (event: LiveVoiceEventDto) => void) => () => void
  mockTrack: { enabled: boolean; stop: ReturnType<typeof vi.fn> }
  getUserMedia: ReturnType<typeof vi.fn>
  ghost: () => string | null | undefined
  pcm: (value?: number) => Promise<void>
  transcript: (text: string, final?: boolean) => Promise<void>
}

export interface ComposerHarness {
  readonly container: HTMLDivElement
  readonly root: Root
  readonly sessionId: string
  readonly mocks: typeof composerMocks
  readonly locale: typeof composerLocale
  readonly conversationState: typeof composerConversationState
  readonly publicModels: typeof composerPublicModels
  readonly composerRenders: typeof composerRenders
  readonly browserVisibility: boolean[]
  input: () => HTMLTextAreaElement
  render: (props?: Partial<ComponentProps<typeof PrototypeComposer>>, tooltip?: boolean) => Promise<void>
  renderRaw: (node: ReactNode) => Promise<void>
  edit: (value: string) => Promise<void>
  click: (label: string, scope?: ParentNode) => Promise<void>
  key: (value: string, extra?: KeyboardEventInit) => Promise<void>
  renderPluginCommands: (
    commands: readonly ExtensionSlashCommandContribution[],
    props?: Partial<PrototypeComposerOptions>,
  ) => Promise<{ plugin: InstalledExtension; publish: (snapshot: ExtensionsSnapshot) => void }>
  pasteText: (value: string) => Promise<void>
  quotaPopup: () => HTMLElement
  setContextUsage: (used: number, content?: string, knownWindow?: boolean) => void
  openQuota: () => Promise<void>
  refreshQuota: () => Promise<void>
  setupDictation: () => DictationFixture
}

let sequence = 0

export function useComposerHarness(): ComposerHarness {
  let container!: HTMLDivElement
  let root!: Root
  let sessionId = ''
  const browserVisibility: boolean[] = []

  function NativeVisibilityProbe() {
    const frame = useRef<HTMLDivElement>(null)
    const visible = useNativeSurfaceVisible(frame)
    useLayoutEffect(() => { browserVisibility.push(visible) }, [visible])
    return (
      <>
        <span hidden data-native-visible={String(useNativeSurfaceVisible())} />
        <div ref={frame} data-browser-probe data-browser-visible={String(visible)} />
      </>
    )
  }

  beforeEach(() => {
    window.localStorage.clear()
    window.location.hash = ''
    composerLocale.value = 'zh-CN'
    composerLocale.translateKeys = false
    browserVisibility.length = 0
    composerConversationState.activity = 'idle'
    composerPublicModels.items = defaultComposerModels
    sessionId = `prototype-${++sequence}`

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 16))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))

    composerRenders.mockReset()
    Object.values(composerMocks).forEach((mock) => mock.mockReset())
    composerMocks.send.mockResolvedValue({ ok: true, value: { sessionId, messageId: 'accepted' } })
    composerMocks.sendRich.mockResolvedValue(undefined)
    composerMocks.select.mockResolvedValue({ ok: true })
    composerMocks.stop.mockResolvedValue({ ok: true })
    composerMocks.command.mockResolvedValue(undefined)
    composerMocks.quotas.mockResolvedValue({ generatedAt: 1, channels: [] })
    composerMocks.catalog.mockResolvedValue({
      roots: { profileRoot: 'F:/profile', workspaceRoot: null },
      assets: [skillAsset('mounted', ['chat.composer']), skillAsset('unmounted', []), skillAsset('disabled', [], false)],
      errors: [],
    })

    const selection = {
      schemaVersion: 1,
      sessionId,
      profileId: ':workspace',
      approvalPolicy: 'on-request',
      approvalReviewer: 'user',
      modeId: 'request',
      revision: 7,
      source: 'session-metadata',
    }
    composerMocks.readPermission.mockResolvedValue({
      ok: true,
      selection,
      catalogDigest: digest('a'),
      catalogGeneration: 1,
      profiles: [
        { profileId: ':workspace', kind: 'built-in', selectable: true, profileDigest: digest('b'), compilerVersion: 'v1', diagnostics: [] },
        { profileId: ':danger-full-access', kind: 'built-in', selectable: true, profileDigest: digest('c'), compilerVersion: 'v1', diagnostics: [] },
      ],
    })
    composerMocks.permission.mockResolvedValue({
      ok: true,
      outcome: 'updated',
      selection: { ...selection, modeId: 'approve_for_me', approvalReviewer: 'reviewer', revision: 8 },
    })

    vi.stubGlobal('workbench', {
      getHbsSessionPermissionProfile: composerMocks.readPermission,
      getHbsDefaultPermissionProfile: composerMocks.readPermission,
      requestHbsSessionPermissionProfileChange: composerMocks.permission,
      setHbsDefaultPermissionProfile: composerMocks.setDefaultPermission,
      listAssetManifests: composerMocks.catalog,
      readProviderQuotas: composerMocks.quotas,
    })

    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: sessionId,
      connectionStatus: 'connected',
      selectedModel: 'native::model-a',
      selectedBackendType: 'native_agent',
      availableModels: [{
        id: 'native::model-a',
        name: 'Model A',
        modelId: 'model-a',
        provider: 'openai',
        providerId: 'channel-a',
        channelName: 'Provider A',
        channelType: 'api',
        backendType: 'native_agent',
        available: true,
      }],
    })

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const input = () => container.querySelector('textarea')!

  const render = async (props: Partial<ComponentProps<typeof PrototypeComposer>> = {}, tooltip = false) => {
    const body = (
      <>
        <PrototypeComposer
          onCommand={composerMocks.command}
          onOpenPermissions={noop}
          onOpenLedger={noop}
          onOpenSource={noop}
          renderPreview={(content) => <div data-preview>{content}</div>}
          {...props}
        />
        <NativeVisibilityProbe />
      </>
    )
    await act(async () => root.render(
      <NativeSurfaceVisibilityProvider visible>
        {tooltip ? <PrototypeUiProvider>{body}</PrototypeUiProvider> : body}
      </NativeSurfaceVisibilityProvider>,
    ))
  }

  const edit = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const click = async (label: string, scope: ParentNode = document) => {
    const button = scope.querySelector<HTMLElement>(`[aria-label="${label}"]`)
    expect(button, label).not.toBeNull()
    await act(async () => button!.click())
    await act(async () => { await vi.dynamicImportSettled() })
  }

  const key = async (value: string, extra: KeyboardEventInit = {}) => {
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra })))
  }

  const renderPluginCommands = async (
    commands: readonly ExtensionSlashCommandContribution[],
    props: Partial<PrototypeComposerOptions> = {},
  ) => {
    const plugin: InstalledExtension = {
      id: 'installed-helper',
      packageId: 'helper',
      name: 'Editor tools',
      enabled: true,
      source: 'local',
      version: '1',
      installedAt: '',
      iconUrl: 'data:image/png;base64,Zg==',
      bundledCapabilities: { skills: false, mcp: false },
      settings: {},
      contributes: { slashCommands: commands, themes: [], actions: [], settings: [], apps: [{ id: 'notes', entry: 'notes.html', title: 'Notes' }] },
    }
    let publish!: (snapshot: ExtensionsSnapshot) => void
    Object.assign(window.workbench, {
      extensionsList: async () => ({ ok: true, value: { extensions: [plugin] } }),
      onExtensionsChanged: (listener: typeof publish) => { publish = listener; return noop },
    })
    await act(async () => root.render(
      <MemoryRouter>
        <ExtensionRegistryProvider>
          <NativeSurfaceVisibilityProvider visible>
            <PrototypeComposer onCommand={composerMocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} {...props} />
          </NativeSurfaceVisibilityProvider>
        </ExtensionRegistryProvider>
      </MemoryRouter>,
    ))
    return { plugin, publish }
  }

  const pasteText = async (value: string) => {
    await act(async () => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => value } })
      input().dispatchEvent(event)
    })
    await edit(value)
  }

  const quotaPopup = () => document.querySelector<HTMLElement>('[data-screen-label="上下文估算浮层"]')!

  const setContextUsage = (used: number, content = '', knownWindow = true) => {
    const identity = {
      provider: 'channel-a',
      backendType: 'native_agent',
      productRoute: 'openai',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'model-a',
      modelVersion: 'model-a',
    }
    const windowTokens = knownWindow ? 475_000 : 0
    useWorkbenchStore.setState((state) => ({
      thinkingTier: 'off',
      planMode: false,
      availableModels: state.availableModels.map((model) => ({
        ...model,
        contextWindow: windowTokens,
        contextWindowStatus: knownWindow ? 'known' : 'unknown',
        contextWindowSource: knownWindow ? 'provider_catalog' : 'unknown',
        contextWindowIdentity: identity,
      })),
      messages: [
        ...(content ? [{ id: 'context-history', role: 'user' as const, content, timestamp: 0 }] : []),
        {
          id: 'context-usage',
          role: 'assistant',
          content: '',
          timestamp: 1,
          isComplete: true,
          meta: {
            runtimeContextBudget: {
              version: 1,
              source: 'chat_handler',
              contextWindowTokens: windowTokens,
              contextWindowStatus: knownWindow ? 'known' : 'unknown',
              contextWindowSource: knownWindow ? 'provider_catalog' : 'unknown',
              contextWindowIdentity: identity,
              availableHistoryBudgetTokens: Math.max(0, windowTokens - 4_200),
              overheadTokens: 4_200,
              estimatedHistoryTokens: 1_800,
              estimatedPromptTokens: 6_000,
              systemPromptTokenEstimate: 1_200,
              liveToolsSchemaTokenEstimate: 3_000,
              reasoningTier: 'off',
              toolSurfacePlanMode: false,
            },
            contextAccounting: {
              source: 'chat_handler',
              stage: 'usage',
              anchorTokens: used,
              requestId: 'context-request',
              model: 'model-a',
              backendType: 'native_agent',
              contextWindowIdentity: identity,
              assistantDeltaCoverage: 'whole_message',
            },
          },
        },
      ],
    }))
  }

  const openQuota = async () => {
    const button = container.querySelector<HTMLButtonElement>('[aria-label^="上下文占用："]')!
    await act(async () => button.click())
    await act(async () => { await vi.dynamicImportSettled() })
    await click('账户额度', quotaPopup())
  }

  const refreshQuota = async () => {
    await click('刷新额度', quotaPopup())
  }

  const setupDictation = (): DictationFixture => {
    let listener: ((event: LiveVoiceEventDto) => void) | undefined
    let processor!: { onaudioprocess: ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null }
    const mockTrack = { enabled: true, stop: vi.fn() }
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [mockTrack], getAudioTracks: () => [mockTrack] })
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: { getUserMedia } }))
    if (!Uint8Array.prototype.toBase64) {
      vi.stubGlobal('Uint8Array', class extends Uint8Array {
        toBase64() { return btoa(String.fromCharCode(...this)) }
      })
    }
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      sampleRate = 16_000
      destination = {}
      close = vi.fn().mockResolvedValue(undefined)
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor() {
        const node = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }
        processor = node
        return node
      }
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }))
    })
    const bridge = {
      getModalitySettings: vi.fn().mockResolvedValue({ voice: { speechToText: { effectiveStreaming: true } } }),
      startLiveVoiceCall: vi.fn().mockResolvedValue({ ok: true, callId: 'dict-call-1', provider: 'google' }),
      stopLiveVoiceCall: vi.fn().mockResolvedValue({ ok: true }),
      finishDictation: vi.fn().mockResolvedValue({ status: 'complete', text: '准确终稿' }),
      sendLiveVoiceAudio: vi.fn(),
      transcribeSpeech: vi.fn().mockResolvedValue({ ok: true, text: '批量终稿' }),
      onLiveVoiceEvent: (cb: (event: LiveVoiceEventDto) => void) => {
        listener = cb
        return () => { if (listener === cb) listener = undefined }
      },
    }
    Object.assign(window.workbench, bridge)
    return {
      ...bridge,
      mockTrack,
      getUserMedia,
      ghost: () => container.querySelector('.hbs-composer-prediction-ghost')?.textContent,
      pcm: (value = 0.1) => act(async () => {
        processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(value) } })
      }),
      transcript: (text: string, final = false) => act(async () => {
        listener?.({ type: 'transcript', callId: 'dict-call-1', itemId: 'a', role: 'user', text, final })
      }),
    }
  }

  return {
    get container() { return container },
    get root() { return root },
    get sessionId() { return sessionId },
    mocks: composerMocks,
    locale: composerLocale,
    conversationState: composerConversationState,
    publicModels: composerPublicModels,
    composerRenders,
    browserVisibility,
    input,
    render,
    renderRaw: async (node) => { await act(async () => root.render(node)) },
    edit,
    click,
    key,
    renderPluginCommands,
    pasteText,
    quotaPopup,
    setContextUsage,
    openQuota,
    refreshQuota,
    setupDictation,
  }
}

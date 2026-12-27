// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_BUILD_INFO_CHANNEL } from '@shared/app/appBuildInfo'
import { AGENT_MANAGEMENT_CHANGED_CHANNEL } from '@shared/contracts/agentManagement'
import { MODEL_TUNING_CHANNELS } from '@shared/prompts/modelTuning'
import type { EndpointScopedContextWindowOverrides } from '@shared/providers/contextWindowOverrides'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import type { ProviderOAuthDeviceCodeNotice } from '@shared/providers/providerOAuth'
import { PROVIDER_RESPONSE_RECORDING_CHANNELS } from '@shared/providers/providerResponseRecording'
import type { EndpointScopedProviderVisionOverrides, ProviderVisionOverride } from '@shared/providers/providerVisionOverrides'
import { DRAFT_PROMPT_PREVIEW_CHANNEL } from '@shared/runtime/runtimeContextLedgerContract'
import { createAgentsPreloadApi } from '../../preload/api-agents'
import type { PreloadBridgeContext } from '../../preload/preload-ipc-cache'
import { createProvidersPreloadApi } from '../../preload/api-providers'
import type { AppConfig } from '../../services/config/config-store'
import { encodeFixture } from '../../services/providers/assets/test-support/image-fixtures.mts'
import type { ProviderOAuthCredentials } from '../../services/providers/auth/provider-oauth'
import { ProviderResponseRecordingService } from '../../services/providers/diagnostics/provider-response-recording'
import { projectConfigForRenderer, registerConfigHandlers } from './config-handler'

const mocks = vi.hoisted(() => ({
  previewDraft: vi.fn(),
  getVersion: vi.fn(() => '2.3.4'),
  assertHostPinnedMainFrame: vi.fn(),
  withConfigAfterPendingWrites: vi.fn(),
  writeClipboard: vi.fn(),
  loadConfig: vi.fn<() => unknown>(() => ({
    activeMode: 'api',
    providers: {
      xai: {
        authType: 'oauth',
      },
    },
  })),
  getProviderApiKeyEntries: vi.fn((provider: unknown) => {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return []
    const value = provider as Record<string, unknown>
    if (Array.isArray(value.apiKeys) && value.apiKeys.length > 0) {
      return value.apiKeys.filter((entry) => (
        entry
        && typeof entry === 'object'
        && typeof (entry as Record<string, unknown>).apiKey === 'string'
        && Boolean(((entry as Record<string, unknown>).apiKey as string).trim())
      ))
    }
    if (typeof value.apiKey !== 'string' || !value.apiKey.trim()) return []
    return [{
      id: typeof value.activeApiKeyId === 'string' ? value.activeApiKeyId : 'legacy',
      name: 'Default API Key',
      apiKey: value.apiKey.trim(),
      enabled: true,
      lastStatus: 'unknown',
    }]
  }),
  hasProviderOAuthCredentials: vi.fn<(provider: string) => boolean>(() => false),
  listCredentials: vi.fn<() => ProviderOAuthCredentials[]>(() => []),
  loadCredentials: vi.fn<() => ProviderOAuthCredentials | null>(() => null),
  removeCredentials: vi.fn(),
  saveCredentials: vi.fn(),
  saveConfigOrThrow: vi.fn(),
  updateConfig: vi.fn(),
  saveAgentProfiles: vi.fn((value: unknown) => value),
  saveLastSessionId: vi.fn(),
  updateProductBootstrap: vi.fn<() => unknown>(),
  onProductBootstrapChanged: vi.fn(),
  saveArchiveSettings: vi.fn((value: unknown) => value),
  savePlanProjectPath: vi.fn((value: unknown) => value),
  sendToRenderer: vi.fn(),
  testWebSearchConnection: vi.fn(async () => ({ success: true })),
  readWebSearchApiKey: vi.fn(() => 'saved-search-secret'),
  loginProviderOAuth: vi.fn(async (_provider?: unknown, _input?: { method?: string; signal?: AbortSignal; onDeviceCode?: (notice: ProviderOAuthDeviceCodeNotice) => void }) => ({
    provider: 'xai',
    credentialId: 'credential-1',
    accountId: 'account-1',
    expires: 1234,
  })),
}))

vi.mock('../../services/harness/prompts/draft-prompt-context', () => ({ previewDraftPromptContext: mocks.previewDraft }))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: { getVersion: mocks.getVersion, isPackaged: false },
    clipboard: { writeText: mocks.writeClipboard },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../runtime/host-pinned-app-trust', () => ({
  assertHostPinnedMainFrame: mocks.assertHostPinnedMainFrame,
}))

vi.mock('../../services/config/config-store', () => ({
  getProviderApiKeyEntries: mocks.getProviderApiKeyEntries,
  loadAgentProfiles: vi.fn(() => []),
  loadArchiveSettings: vi.fn(() => ({})),
  loadConfig: mocks.loadConfig,
  withConfigAfterPendingWrites: mocks.withConfigAfterPendingWrites,
  loadLocalePreference: vi.fn(() => 'system'),
  loadPlanProjectPath: vi.fn(() => null),
  loadPlanProjectPathHistory: vi.fn(() => []),
  loadProductBootstrap: vi.fn(() => ({})),
  loadRuntimeContextPolicy: vi.fn(() => ({})),
  loadWebSearchSettings: vi.fn(() => ({})),
  readWebSearchApiKey: mocks.readWebSearchApiKey,
  removePlanProjectPathHistoryEntry: vi.fn(),
  saveAgentProfiles: mocks.saveAgentProfiles,
  saveArchiveSettings: mocks.saveArchiveSettings,
  saveConfigOrThrow: mocks.saveConfigOrThrow,
  registerRuntimeConfigurationListener: () => () => {},
  saveLocalePreference: vi.fn(),
  savePlanProjectPath: mocks.savePlanProjectPath,
  saveRuntimeContextPolicy: vi.fn(),
  saveWebSearchSettings: vi.fn(),
  testWebSearchConnection: mocks.testWebSearchConnection,
  updateConfig: mocks.updateConfig,
  saveLastSessionId: mocks.saveLastSessionId,
  updateProductBootstrap: mocks.updateProductBootstrap,
}))

vi.mock('../../services/extensions/extension-modality-provider', async original => ({
  ...await original<typeof import('../../services/extensions/extension-modality-provider')>(),
  modalityProviderCandidates: vi.fn(() => []),
}))

vi.mock('../../services/providers/auth/openai-codex-oauth', () => ({
  OPENAI_CODEX_PROVIDER_ID: 'openai-codex',
}))

vi.mock('../../services/providers/auth/provider-oauth-service', () => ({
  hasProviderOAuthCredentials: mocks.hasProviderOAuthCredentials,
  loginProviderOAuth: mocks.loginProviderOAuth,
}))

vi.mock('../../services/providers/auth/provider-auth-store', () => ({
  listProviderOAuthCredentials: mocks.listCredentials,
  loadProviderOAuthCredentials: mocks.loadCredentials,
  removeProviderOAuthCredentials: mocks.removeCredentials,
  saveProviderOAuthCredentials: mocks.saveCredentials,
}))

vi.mock('../../services/providers/auth/provider-oauth', () => ({
  isProviderOAuthId: (value: unknown) => value === 'xai' || value === 'openai-codex',
  PROVIDER_OAUTH_IDS: ['xai', 'openai-codex'],
}))

const windowGetter = () => ({
  webContents: {
    send: mocks.sendToRenderer,
  },
}) as unknown as import('electron').BrowserWindow
const hostPinnedAppLocation = {
  kind: 'development-origin' as const,
  origin: 'http://127.0.0.1:5173',
}

function handler(channel: string) {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

describe('config OAuth renderer projection', () => {
  it('projects key edges, typed terminal preference, and masked short/structured credentials', () => {
    const secrets = ['sk-abcdef-secret-middle-wxyz', 'short-key', JSON.stringify({ private_key: 'fixture-private-key' })]
    const config: AppConfig = {
      activeMode: 'api',
      terminalDefaultShell: 'pwsh',
      providers: { custom: { apiKeys: secrets.map((apiKey, index) => ({ id: String(index), name: `Key ${index}`, apiKey })) } },
    }
    const projected = projectConfigForRenderer(config, () => false, () => [])
    expect(projected.terminalDefaultShell).toBe('pwsh')
    expect(projected.providers.custom.apiKeys.map(key => key.maskedKey)).toEqual(['sk-abc••••••••wxyz', '••••••••', '••••••••'])
    for (const secret of secrets) expect(JSON.stringify(projected)).not.toContain(secret)
    expect(JSON.stringify(projected)).not.toContain('secret-middle')
  })

  it('projects OAuth account order, auth-store credential truth, and stored-only provider records without leaking tokens', () => {
    const ordered = projectConfigForRenderer(
      { activeMode: 'api', providers: { xai: { authType: 'oauth', activeOAuthCredentialId: 'b', oauthAccounts: [{ id: 'b', name: 'Backup', enabled: false }] } } } as AppConfig,
      provider => provider === 'xai',
      provider => provider === 'xai' ? [
        { provider: 'xai', credentialId: 'a', access: 'private-a', refresh: 'refresh-a', expires: 123, accountId: 'account-a' },
        { provider: 'xai', credentialId: 'b', access: 'private-b', refresh: 'refresh-b', expires: 456, accountId: 'account-b' },
      ] : [],
    )
    expect(ordered.providers.xai.oauthAccounts).toEqual([
      { id: 'b', name: 'Backup', enabled: false, expires: 456, accountId: 'account-b' },
      { id: 'a', name: 'account-a', enabled: true, expires: 123, accountId: 'account-a' },
    ])
    expect(JSON.stringify(ordered)).not.toContain('private-')
    expect(JSON.stringify(ordered)).not.toContain('refresh-')

    const truth = projectConfigForRenderer(
      { activeMode: 'api', providers: { xai: { authType: 'oauth' }, 'openai-codex': { authType: 'oauth', oauthAccountId: 'stale-display-only-account' } } } as AppConfig,
      provider => provider === 'xai',
      () => [],
    )
    expect(truth.providers.xai).toMatchObject({ authType: 'oauth', oauthConfigured: true })
    expect(truth.providers.xai.oauthAccountId).toBeUndefined()
    expect(truth.providers['openai-codex']).toMatchObject({
      authType: 'oauth',
      oauthAccountId: 'stale-display-only-account',
      oauthConfigured: false,
    })

    const storedOnly = projectConfigForRenderer({ activeMode: 'api', providers: {} } as AppConfig, provider => provider === 'xai', () => [])
    expect(storedOnly.providers.xai).toEqual({
      apiKeys: [],
      legacyContextWindowOverridesPresent: false,
      oauthConfigured: true,
      oauthAccounts: [],
    })
    expect(storedOnly.providers['openai-codex']).toBeUndefined()
  })
})

describe('config IPC Host-pinned boundary', () => {
  const island = windowGetter()
  beforeAll(() => {
    registerConfigHandlers(windowGetter, hostPinnedAppLocation, {
      liveIslandWindow: () => island,
      onProductBootstrapChanged: mocks.onProductBootstrapChanged,
      workspaceAuthority: {
        loadWorkspaces: () => [{
          id: 'workspace-1',
          name: 'Workspace',
          path: process.cwd(),
          branch: 'main',
        }],
      },
    })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.withConfigAfterPendingWrites.mockReset()
    mocks.withConfigAfterPendingWrites.mockImplementation((_fields: unknown, observe: (config: unknown) => unknown) => observe(mocks.loadConfig()))
    mocks.listCredentials.mockReturnValue([])
    mocks.loadCredentials.mockReturnValue(null)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
  })

  it('refreshes tool previews and media review settings once after a successful profile save', () => {
    const save = handler('config:agent-profiles:save')
    const profiles = [{ id: 'default', tools: { 'media_read:openai': false } }]
    mocks.saveAgentProfiles.mockImplementationOnce(() => { throw new Error('test write failure') })
    expect(() => save({}, profiles)).toThrow('test write failure')
    expect(mocks.sendToRenderer).not.toHaveBeenCalled()
    expect(save({}, profiles)).toEqual(profiles)
    expect(mocks.sendToRenderer).toHaveBeenCalledExactlyOnceWith(AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'profile' })
  })

  it('pins the two locale reads to the registered island only, keeping writes main-only', () => {
    const event = { sender: island.webContents }
    for (const channel of ['config:system-languages:get', 'config:locale-preference:get', 'config:locale-preference:set']) {
      mocks.assertHostPinnedMainFrame.mockImplementationOnce((_event: unknown, get: () => unknown) => {
        expect(get()).toEqual(channel.endsWith(':get') ? island : windowGetter())
        expect(get === windowGetter).toBe(channel.endsWith(':set'))
        throw new Error('pin-checked')
      })
      expect(() => handler(channel)(event)).toThrow('pin-checked')
    }
  })

  it('connects tuning and draft inputs through the typed preload and trusted Main handlers', async () => {
    const previous = mocks.loadConfig()
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => handler(channel)({}, ...args))
    const api = createAgentsPreloadApi({ ipcRenderer: { invoke }, clearCachedInvokes: vi.fn() } as unknown as PreloadBridgeContext)
    const current = { modelTuning: { rules: [] } }
    mocks.loadConfig.mockReturnValue(current)
    mocks.updateConfig.mockImplementation(patch => Object.assign(current, typeof patch === 'function' ? patch(current) : patch))
    try {
      expect((await api.getModelTuning()).rules).toEqual([])
      await api.updateModelTuning({ rules: [{ id: 'specific', modelMatchers: ['office::gpt-5'] }] })
      const json = await api.exportModelTuning()
      expect(await api.validateModelTuningImport(json)).toMatchObject({ ok: true })
      expect(await api.importModelTuning(json)).toMatchObject({ ok: true, settings: { rules: [{ id: 'specific' }] } })
      mocks.previewDraft.mockResolvedValue({
        route: { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' },
        modelTuning: { family: 'gpt', builtinFamilyEnabled: true, matchedRules: [], traits: [], disabledPromptBlockIds: [], content: 'Tune' },
        effectivePromptSegments: [], estimatedSystemPromptTokens: 0, pendingPromptBlockIds: ['runtime-permissions'], diagnostics: [],
      })
      expect((await api.previewDraftPromptContext({ model: 'gpt-5' })).route.model).toBe('gpt-5')
      expect(mocks.previewDraft).toHaveBeenCalledWith({ model: 'gpt-5' })
      expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledTimes(6)
    } finally { mocks.loadConfig.mockReturnValue(previous); mocks.updateConfig.mockReset() }
  })

  it('previews automatic model IDs for the active chat provider without changing saved routes', async () => {
    const config = { activeMode: 'api', providers: { openai: { apiKey: 'private-key' }, google: { apiKey: 'google-secret' } },
      voiceSettings: { live: { execution: 'off' } }, imageGenerationSettings: { execution: 'google', googleModel: 'saved-id' } }
    const before = JSON.stringify(config)
    mocks.loadConfig.mockReturnValueOnce(config).mockReturnValueOnce(config).mockReturnValueOnce({ activeMode: 'api', providers: {} })
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => handler(channel)({}, ...args))
    const api = createProvidersPreloadApi({ ipcRenderer: { invoke }, clearCachedInvokes: vi.fn() } as unknown as PreloadBridgeContext)
    const openai = await api.previewAutomaticModalityModels(null, 'openai')
    const google = await api.previewAutomaticModalityModels(null, 'google')
    expect(openai.stt).toEqual({ channelId: 'openai', model: expect.stringMatching(/^gpt-/) })
    expect(google.stt).toEqual({ channelId: 'google', model: expect.stringMatching(/^gemini-/) })
    expect(google.live).toEqual({ channelId: 'google', model: 'gemini-live-1' })
    expect(openai.image).toEqual({ channelId: 'openai', model: expect.stringMatching(/^gpt-image-/) })
    expect(google.image).toEqual({ channelId: 'google', model: expect.stringMatching(/^gemini-/) })
    expect(JSON.stringify([openai, google])).not.toMatch(/private-key|google-secret|saved-id/)
    expect(await api.previewAutomaticModalityModels(null, 'openai')).toEqual({})
    mocks.loadConfig.mockReturnValueOnce({ ...config, providers: { ...config.providers, google: {
      ...config.providers.google, modelAllowlistMode: 'explicit', modelAllowlist: ['gemini-helium', 'gemini-4-live'],
    } }, voiceSettings: { live: { execution: 'openai', videoModel: 'gemini-4-live' } } })
    const restricted = await api.previewAutomaticModalityModels(null, 'google')
    expect([restricted.live, restricted.stt, restricted.tts]).toEqual([undefined, undefined, undefined])
    expect(restricted.unavailable).toMatchObject({
      live: { reason: 'not_enabled', preset: 'gemini-live-1' },
      image: { reason: 'not_enabled', preset: 'gemini-nano-banana-3' },
      video: { reason: 'not_enabled', preset: 'gemini-omni-1.2-flash' },
    })
    mocks.loadConfig.mockReturnValueOnce({ ...config, providers: { ...config.providers, deepseek: {
      apiKey: 'deepseek-test', baseUrl: 'https://api.deepseek.com', modelAllowlistMode: 'explicit',
      modelAllowlist: ['deepseek-flash', 'deepseek-asr', 'deepseek-tts'],
    } } })
    const deepseek = await api.previewAutomaticModalityModels(null, 'deepseek')
    expect(deepseek.stt).toEqual({ channelId: 'deepseek', model: 'deepseek-asr' })
    expect(deepseek.tts).toEqual({ channelId: 'deepseek', model: 'deepseek-tts' })
    expect([deepseek.live, deepseek.image, deepseek.video]).toEqual([undefined, undefined, undefined])
    expect(deepseek.unavailable?.live?.reason).toBe('unsupported')
    const enabled = { ...config, providers: {
      google: { apiKey: 'google-test', modelAllowlistMode: 'explicit',
        modelAllowlist: ['gemini-helium', 'gemini-transcribe-1', 'gemini-live-1', 'gemini-3.8-flash-tts', 'gemini-nano-banana-3', 'gemini-omni-1.2-flash'] },
      openai: { apiKey: 'openai-test', modelAllowlistMode: 'explicit',
        modelAllowlist: ['gpt-6.1-terra', 'gpt-transcribe', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-image-2.6-flare', 'sora-2'] },
    } }
    for (const channelId of ['google', 'openai']) {
      mocks.loadConfig.mockReturnValueOnce(enabled)
      const preview = await api.previewAutomaticModalityModels(null, channelId)
      for (const slot of ['stt', 'live', 'tts', 'image', 'video'] as const) {
        expect(preview[slot], channelId + ' ' + slot).toMatchObject({ channelId, model: expect.any(String) })
      }
    }
    expect(JSON.stringify(config)).toBe(before)
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('binds desktop local preferences to one loopback channel through the preload and preserves credentials', async () => {
    const provider = 'local-11434', baseUrl = 'http://127.0.0.1:11434/v1'
    const config = { activeMode: 'api', providers: { [provider]: { baseUrl, apiKeys: [{ id: 'a', name: 'A', apiKey: 'private-token' }] } } }
    mocks.loadConfig.mockReturnValue(config)
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => handler(channel)({}, ...args))
    const api = createProvidersPreloadApi({ ipcRenderer: { invoke }, clearCachedInvokes: vi.fn() } as unknown as PreloadBridgeContext)
    const localRuntime = { engine: 'ollama', startup: 'manual' } as const
    const saved = await api.updateConfig({ provider, baseUrl, localRuntime })
    expect(saved.localRuntime).toEqual(localRuntime)
    expect(JSON.stringify(saved)).not.toContain('private-token')
    const write = { provider, baseUrl, action: 'saveOptions', model: 'demo', options: { seed: 0, numCtx: 8192, keepAlive: -1 } } as const
    await api.localRuntime(write)
    expect(await api.updateConfig({ provider, localRuntime, displayName: 'Local' })).toMatchObject({
      localRuntime: { models: { demo: write.options } },
    })
    await api.localRuntime({ ...write, model: 'demo:latest', options: {} })
    expect((await api.updateConfig({ provider })).localRuntime?.models).toEqual({})
    expect(config.providers[provider].apiKeys[0].apiKey).toBe('private-token')
    mocks.saveConfigOrThrow.mockClear()
    await expect(api.localRuntime({ ...write, baseUrl: 'http://127.0.0.1:2222/v1' })).rejects.toThrow('local_endpoint_changed')
    await expect(api.localRuntime({ ...write, options: { keepAlive: 0, preload: true } })).rejects.toThrow('local_preload_requires_residency')
    await expect(api.localRuntime({ ...write, options: { seed: NaN } })).rejects.toThrow('local_model_options_invalid')
    await expect(api.localRuntime({ action: 'detect', baseUrl: 'https://example.com' })).rejects.toThrow('local_endpoint_invalid')
    await expect(api.updateConfig({ provider, baseUrl: 'https://example.com', localRuntime })).rejects.toThrow('local_endpoint_invalid')
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
    expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalled()
  })

  it('persists request mode by endpoint and rejects unsupported subscription intent without saving', () => {
    const config = { activeMode: 'api', providers: { custom: { apiKey: 'key', baseUrl: 'https://first.test/v1' }, 'openai-codex': { authType: 'oauth' } } }
    mocks.loadConfig.mockReturnValue(config)
    const update = handler('config:update')
    update({}, { provider: 'custom', requestMode: 'non_streaming' })
    update({}, { provider: 'custom', baseUrl: 'https://second.test/v1', requestMode: 'streaming' })
    const reloaded = JSON.parse(JSON.stringify(mocks.saveConfigOrThrow.mock.calls.at(-1)?.[0]))
    mocks.loadConfig.mockReturnValue(reloaded)
    expect(update({}, { provider: 'custom', baseUrl: 'https://first.test/v1', displayName: 'Renamed' })).toMatchObject({
      requestModesByEndpoint: { [fingerprintProviderEndpoint('https://first.test/v1')]: 'non_streaming', [fingerprintProviderEndpoint('https://second.test/v1')]: 'streaming' },
    })
    mocks.saveConfigOrThrow.mockClear()
    expect(() => update({}, { provider: 'openai-codex', requestMode: 'non_streaming' })).toThrow('provider_requires_streaming')
    expect(() => update({}, { provider: 'custom', requestMode: 'invalid' })).toThrow('provider_request_mode_invalid')
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
  })

  it('preserves all endpoint and model overrides through save, reload and unrelated updates', async () => {
    const previousConfig = mocks.loadConfig()
    const endpoint = 'ep_0000000000000000'
    const contextOverrides: EndpointScopedContextWindowOverrides = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [
      'ep_' + index.toString(16).padStart(16, '0'), { model: 200_000 },
    ]))
    const visionSelection: ProviderVisionOverride = { capability: 'supported', mediaTypes: ['image/png'] }
    const visionOverrides: EndpointScopedProviderVisionOverrides = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [
      'ep_' + index.toString(16).padStart(16, '0'), { model: visionSelection },
    ]))
    contextOverrides[endpoint] = Object.fromEntries(Array.from({ length: 513 }, (_, index) => ['model-' + index, 200_000 + index]))
    visionOverrides[endpoint] = Object.fromEntries(Array.from({ length: 513 }, (_, index) => ['model-' + index, visionSelection]))
    try {
      mocks.loadConfig.mockReturnValue({ activeMode: 'api', providers: { anthropic: { apiKey: 'fixture-key' } } })
      const event = { sender: 'host-renderer' }
      const expected = { contextWindowOverridesByEndpoint: contextOverrides, visionOverridesByEndpoint: visionOverrides }
      const saved = await handler('config:update')(event, { provider: 'anthropic', ...expected })
      expect(saved).toMatchObject(expected)
      expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledWith(event, windowGetter, hostPinnedAppLocation)
      const reloaded = JSON.parse(JSON.stringify(mocks.saveConfigOrThrow.mock.calls.at(-1)?.[0]))
      mocks.loadConfig.mockReturnValue(reloaded)
      expect(await handler('config:load')(event)).toMatchObject({ providers: { anthropic: expected } })
      expect(await handler('config:update')(event, { provider: 'anthropic', displayName: 'Renamed' }))
        .toMatchObject({ ...expected, displayName: 'Renamed' })
      expect(mocks.saveConfigOrThrow.mock.calls.at(-1)?.[0]).toMatchObject({ providers: { anthropic: expected } })
    } finally {
      mocks.loadConfig.mockReturnValue(previousConfig)
    }
  })

  it('saves one context selection atomically and restores default without deleting other model or endpoint settings', () => {
    const endpoint = fingerprintProviderEndpoint('https://chatgpt.com/backend-api')
    const other = fingerprintProviderEndpoint('https://other.test/v1')
    const config = {
      activeMode: 'api',
      providers: {
        'openai-codex': {
          authType: 'oauth',
          baseUrl: 'https://chatgpt.com/backend-api',
          contextWindowOverridesByEndpoint: {
            [endpoint]: { sibling: 800_000, 'gpt-6-luna': 600_000, 'gpt-6-luna@v1': 700_000 },
            [other]: { 'gpt-6-luna': 500_000 },
          },
        },
      },
    }
    mocks.loadConfig.mockReturnValue(config)
    const update = handler('config:update')
    const saved = update({ sender: 'host-renderer' }, { provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: endpoint, model: 'gpt-6-luna', modelVersion: 'v1', value: { mode: 'maximum' } } })
    expect(saved).toMatchObject({ contextWindowOverridesByEndpoint: { [endpoint]: { sibling: 800_000, 'gpt-6-luna': { mode: 'maximum' } }, [other]: { 'gpt-6-luna': 500_000 } } })
    update({ sender: 'host-renderer' }, { provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: endpoint, model: 'gpt-6-luna', value: null } })
    expect(config.providers['openai-codex'].contextWindowOverridesByEndpoint).toEqual({ [endpoint]: { sibling: 800_000 }, [other]: { 'gpt-6-luna': 500_000 } })
    mocks.saveConfigOrThrow.mockClear()
    expect(() => update({}, { provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: other, model: 'gpt-6-luna', value: { mode: 'maximum' } } })).toThrow('context_window_endpoint_changed')
    expect(() => update({}, { provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: endpoint, model: 'gpt-6-luna', value: { mode: 'custom', tokens: -1 } } })).toThrow('context_window_selection_invalid')
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
  })

  it.each([
    [MODEL_TUNING_CHANNELS.get, [], mocks.loadConfig],
    [MODEL_TUNING_CHANNELS.update, [{}], mocks.updateConfig],
    [MODEL_TUNING_CHANNELS.import, ['{}'], mocks.updateConfig],
    [DRAFT_PROMPT_PREVIEW_CHANNEL, [{}], mocks.previewDraft],
    ['app:version', [], mocks.getVersion],
    [APP_BUILD_INFO_CHANNEL, [], mocks.getVersion],
    ['config:load', [], mocks.loadConfig],
    ['config:api-key:copy', [{ provider: 'openai', keyId: 'primary' }], mocks.writeClipboard],
    ['config:last-session:set', ['session-2'], mocks.saveLastSessionId],
    ['config:web-search-settings:test-connection', [], mocks.testWebSearchConnection],
    ['config:web-search-settings:read-api-key', ['brave'], mocks.readWebSearchApiKey],
    ['oauth:provider:login', ['xai'], mocks.loginProviderOAuth],
    ['oauth:provider:cancel-login', ['openai-codex', 'attempt'], mocks.loginProviderOAuth],
    ['oauth:provider:remove-account', ['xai', 'credential-1'], mocks.removeCredentials],
    ['models:capability-governance', [{ action: 'inspect' }], mocks.saveConfigOrThrow],
  ] as const)(
    'rejects an untrusted sender before %s reaches business code',
    (channel, args, businessOperation) => {
      mocks.assertHostPinnedMainFrame.mockImplementation(() => {
        throw new Error('runtime_privileged_ipc_sender_untrusted')
      })
      const event = { sender: 'untrusted-renderer' }

      expect(() => handler(channel)(event, ...args)).toThrow('runtime_privileged_ipc_sender_untrusted')
      expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledWith(event, windowGetter, hostPinnedAppLocation)
      expect(businessOperation).not.toHaveBeenCalled()
    },
  )

  it('returns the durable navigation save promise and propagates a failed save', async () => {
    let resolve!: () => void
    const pending = new Promise<void>(complete => { resolve = complete })
    mocks.saveLastSessionId.mockReturnValueOnce(pending)
    const result = handler('config:last-session:set')({ sender: 'host-renderer' }, 'session-2')
    expect(result).toBe(pending)
    expect(mocks.saveLastSessionId).toHaveBeenCalledWith('session-2', expect.any(Function))
    resolve(); await result
    mocks.saveLastSessionId.mockRejectedValueOnce(new Error('disk full'))
    await expect(handler('config:last-session:set')({ sender: 'host-renderer' }, 'session-3')).rejects.toThrow('disk full')
  })

  it('preserves trusted config reads, writes, version, and build metadata', () => {
    const event = { sender: 'host-renderer' }

    const config = handler('config:load')(event) as { activeMode?: string }
    const saved = handler('config:archive-settings:set')(event, { enabled: true })
    expect(config.activeMode).toBe('api')
    expect(saved).toEqual({ enabled: true })
    expect(mocks.loadConfig).toHaveBeenCalledTimes(1)
    expect(mocks.saveArchiveSettings).toHaveBeenCalledWith({ enabled: true })
    expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledTimes(3)

    expect(handler('app:version')(event)).toBe('2.3.4')
    expect(handler(APP_BUILD_INFO_CHANNEL)(event)).toMatchObject({ version: '2.3.4', packaged: false })
    expect(mocks.getVersion).toHaveBeenCalledTimes(2)
  })

  it('returns healthy settings rows from the pinned frame when an OAuth projection is unreadable', () => {
    mocks.loadConfig.mockReturnValueOnce({
      activeMode: 'api',
      localePreference: 'zh-CN',
      providers: {
        xai: { authType: 'oauth', activeOAuthCredentialId: 'fixed-account' },
        deepseek: { apiKeys: [{ id: 'healthy', name: 'Healthy', apiKey: 'secret-not-for-renderer' }] },
      },
    })
    mocks.hasProviderOAuthCredentials.mockImplementationOnce(() => { throw new Error('private filesystem details') })
    const result = handler('config:load')({ sender: 'host-renderer' })
    expect(result).toMatchObject({
      localePreference: 'zh-CN',
      providers: {
        xai: { oauthConfigured: null, activeOAuthCredentialId: 'fixed-account' },
        deepseek: { apiKeys: [{ id: 'healthy', configured: true }] },
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/private filesystem details|secret-not-for-renderer/u)
  })

  it('projects fresh settings after a navigation flush and rechecks trust before exposing or copying secrets', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    mocks.withConfigAfterPendingWrites.mockImplementationOnce((_fields: unknown, observe: (config: unknown) => unknown) => pending.then(() => observe({
      activeMode: 'api', providers: {}, lastSessionId: 'latest-session',
    })))
    const event = { sender: 'host-renderer' }
    const operation = handler('config:load')(event)
    expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledTimes(1)
    release()
    await expect(operation).resolves.toMatchObject({ lastSessionId: 'latest-session' })
    expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledTimes(2)

    let releaseLoad!: () => void
    const pendingLoad = new Promise<void>(resolve => { releaseLoad = resolve })
    mocks.withConfigAfterPendingWrites.mockImplementationOnce((_fields: unknown, observe: (config: unknown) => unknown) => pendingLoad.then(() => observe(mocks.loadConfig())))
    const lostLoad = handler('config:load')(event)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    releaseLoad()
    await expect(lostLoad).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')

    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    let releaseCopy!: () => void
    const pendingCopy = new Promise<void>(resolve => { releaseCopy = resolve })
    mocks.withConfigAfterPendingWrites.mockImplementationOnce((_fields: unknown, observe: (config: unknown) => unknown) => pendingCopy.then(() => observe({ providers: {} })))
    const lostCopy = handler('config:api-key:copy')({}, { provider: 'custom', keyId: 'a' })
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    releaseCopy()
    await expect(lostCopy).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    expect(mocks.writeClipboard).not.toHaveBeenCalled()
  })

  it.each(['get', 'set', 'open'] as const)('pins response recording %s before calling its owner', method => {
    const operation = vi.spyOn(ProviderResponseRecordingService.prototype, method).mockRejectedValue(new Error('unexpected owner call'))
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    try {
      expect(() => handler(PROVIDER_RESPONSE_RECORDING_CHANNELS[method])({ sender: 'untrusted' }, { sessionId: 'target', enabled: true })).toThrow('runtime_privileged_ipc_sender_untrusted')
      expect(operation).not.toHaveBeenCalled()
    } finally { operation.mockRestore() }
  })

  it('reads one search provider key and copies a requested saved key without leaking across IPC', () => {
    const event = { sender: 'host-renderer' }
    expect(handler('config:web-search-settings:read-api-key')(event, 'brave')).toBe('saved-search-secret')
    expect(mocks.readWebSearchApiKey).toHaveBeenCalledExactlyOnceWith('brave')

    mocks.loadConfig.mockReturnValueOnce({
      providers: {
        custom: {
          apiKeys: [
            { id: 'a', name: 'First', apiKey: 'sk-first-secret-1234' },
            { id: 'b', name: 'Second', apiKey: 'sk-second-secret-5678', enabled: false },
          ],
        },
      },
    })
    expect(handler('config:api-key:copy')({}, { provider: 'custom', keyId: 'b' })).toBeUndefined()
    expect(mocks.writeClipboard).toHaveBeenCalledExactlyOnceWith('sk-second-secret-5678')
    expect(mocks.sendToRenderer).not.toHaveBeenCalled()
  })

  it.each([null, {}, { provider: 'custom', keyId: 12 }, { provider: 'missing', keyId: 'a' }, { provider: '__proto__', keyId: 'a' }, { provider: 'custom', keyId: 'missing' }])(
    'rejects invalid or missing copy targets without touching the clipboard: %j',
    input => {
      mocks.loadConfig.mockReturnValueOnce({ providers: { custom: { apiKeys: [{ id: 'a', name: 'First', apiKey: 'sk-first-secret-1234' }] } } })
      expect(() => handler('config:api-key:copy')({}, input)).toThrow()
      expect(mocks.writeClipboard).not.toHaveBeenCalled()
    },
  )

  it('applies the saved appearance and launcher preference through the Main window owner', () => {
    const snapshot = { appearance: { themePreset: 'dark', fontScale: 110 }, windowBehavior: { floatingDockEnabled: true } }
    mocks.updateProductBootstrap.mockReturnValue(snapshot)
    const patch = { appearance: { fontScale: 110 }, windowBehavior: { floatingDockEnabled: true } }
    expect(handler('config:product-bootstrap:update')({ sender: 'host-renderer' }, patch)).toBe(snapshot)
    expect(mocks.updateProductBootstrap).toHaveBeenCalledWith(patch)
    expect(mocks.onProductBootstrapChanged).toHaveBeenCalledWith(snapshot)
  })

  it.each([[512, 512, true], [96, 96, true], [513, 512, false], [512, 513, false]] as const)(
    'checks the encoded avatar dimensions before saving %i × %i',
    async (width, height, accepted) => {
      const bytes = await encodeFixture({ create: { width, height, channels: 3, background: 'white' } }, { format: 'webp' })
      const patch = { account: { localProfileAvatar: `data:image/webp;base64,${bytes.toString('base64')}` } }
      const operation = handler('config:product-bootstrap:update')({ sender: 'host-renderer' }, patch)
      if (accepted) {
        await operation
        expect(mocks.updateProductBootstrap).toHaveBeenCalledWith(patch)
      } else {
        await expect(operation).rejects.toThrow('invalid_local_avatar')
        expect(mocks.updateProductBootstrap).not.toHaveBeenCalled()
        expect(mocks.onProductBootstrapChanged).not.toHaveBeenCalled()
      }
    },
  )

  it.each([[256, 256, true], [96, 96, true], [257, 256, false], [256, 257, false]] as const)(
    'checks the encoded channel icon dimensions before saving %i × %i',
    async (width, height, accepted) => {
      mocks.loadConfig.mockReturnValue({ activeMode: 'api', providers: { custom: { displayName: 'Relay' } } })
      const bytes = await encodeFixture({ create: { width, height, channels: 4, background: { r: 24, g: 32, b: 48, alpha: 1 } } }, { format: 'webp' })
      const customIcon = `data:image/webp;base64,${bytes.toString('base64')}`
      const operation = handler('config:update')({ sender: 'host-renderer' }, { provider: 'custom', customIcon })
      if (accepted) {
        await expect(operation).resolves.toMatchObject({ displayName: 'Relay', customIcon })
        expect(mocks.saveConfigOrThrow).toHaveBeenCalledOnce()
      } else {
        await expect(operation).rejects.toThrow('provider_custom_icon_invalid')
        expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
      }
    },
  )

  it('invalidates model discovery only for provider and CLI catalog changes', () => {
    const event = { sender: 'host-renderer' }

    handler('config:runtime-context-policy:set')(event, {})
    expect(mocks.sendToRenderer).toHaveBeenLastCalledWith('config:ack', {
      success: true,
      message: '配置成功',
      modelCatalogInvalidated: false,
    })

    handler('config:update-cli')(event, { modelAllowlist: { codex: ['gpt-5'] } })
    expect(mocks.updateConfig).toHaveBeenLastCalledWith({ cli: { modelAllowlist: { codex: ['gpt-5'] } } })
    expect(mocks.sendToRenderer).toHaveBeenLastCalledWith('config:ack', {
      success: true,
      message: '配置成功',
      modelCatalogInvalidated: true,
    })

    mocks.loadConfig.mockReturnValueOnce({ activeMode: 'api', providers: { openai: {} } })
    handler('config:update')(event, { provider: 'openai', model: 'gpt-5' })
    expect(mocks.sendToRenderer).toHaveBeenLastCalledWith('config:ack', {
      success: true,
      message: '配置成功',
      modelCatalogInvalidated: true,
    })
  })

  it('projects only non-secret provider metadata to Renderer', () => {
    mocks.hasProviderOAuthCredentials.mockImplementationOnce((provider) => provider === 'xai')
    mocks.loadConfig.mockReturnValueOnce({
      activeMode: 'api',
      providers: {
        openai: { apiKey: 'legacy-provider-secret', activeApiKeyId: 'legacy-key' },
        anthropic: {
          apiKeys: [{ id: 'multi-key', name: 'Primary', apiKey: 'multi-provider-secret', enabled: true, lastStatus: 'ok' }],
          contextWindowOverrides: { legacy: 8_192 },
          futureSecret: 'future-provider-secret',
        },
        xai: { authType: 'oauth' },
      },
    })

    const projected = handler('config:load')({ sender: 'host-renderer' }) as {
      providers: Record<string, Record<string, unknown>>
    }
    const serialized = JSON.stringify(projected)

    expect(serialized).not.toContain('legacy-provider-secret')
    expect(serialized).not.toContain('multi-provider-secret')
    expect(serialized).not.toContain('future-provider-secret')
    expect(projected.providers.openai).not.toHaveProperty('apiKey')
    expect(projected.providers.anthropic).not.toHaveProperty('futureSecret')
    expect(projected.providers.anthropic).not.toHaveProperty('contextWindowOverrides')
    expect(projected.providers.anthropic.legacyContextWindowOverridesPresent).toBe(true)
    expect(projected.providers.openai.apiKeys).toEqual([expect.objectContaining({ id: 'legacy-key', configured: true, enabled: true })])
    expect(projected.providers.anthropic.apiKeys).toEqual([expect.objectContaining({ id: 'multi-key', name: 'Primary', configured: true, lastStatus: 'ok' })])
    expect(projected.providers.xai).toMatchObject({
      authType: 'oauth',
      apiKeys: [],
      legacyContextWindowOverridesPresent: false,
      oauthConfigured: true,
    })
  })

  it('preserves, replaces, adds, and explicitly deletes provider keys atomically', () => {
    const persistedConfig = {
      activeMode: 'api',
      providers: {
        openai: {
          apiKey: 'legacy-duplicate-secret',
          apiKeys: [
            { id: 'keep', name: 'Keep', apiKey: 'keep-secret', enabled: true },
            { id: 'replace', name: 'Replace', apiKey: 'replace-old-secret', enabled: true },
            { id: 'delete', name: 'Delete', apiKey: 'delete-secret', enabled: true },
            { id: 'untouched', name: 'Untouched', apiKey: 'untouched-secret', enabled: true },
          ],
          activeApiKeyId: 'delete',
          baseUrl: 'https://old.example.test',
        },
      },
    }
    mocks.loadConfig.mockReturnValueOnce(persistedConfig)

    const projected = handler('config:update')({ sender: 'host-renderer' }, {
      provider: 'openai',
      apiKeyMutations: [
        { action: 'preserve', id: 'keep', name: 'Kept and renamed', enabled: true },
        { action: 'replace', id: 'replace', name: 'Replaced', enabled: false, apiKey: 'replace-new-secret' },
        { action: 'replace', id: 'new', name: 'New', enabled: true, apiKey: 'new-secret' },
      ],
      deletedApiKeyIds: ['delete'],
      activeApiKeyId: 'new',
      baseUrl: 'https://new.example.test',
    }) as Record<string, unknown>

    expect(mocks.saveConfigOrThrow).toHaveBeenCalledOnce()
    const saved = mocks.saveConfigOrThrow.mock.calls[0][0] as typeof persistedConfig
    const savedProvider = saved.providers.openai
    expect(savedProvider.apiKey).toBeUndefined()
    expect(savedProvider.baseUrl).toBe('https://new.example.test')
    expect(savedProvider.activeApiKeyId).toBe('new')
    expect(savedProvider.apiKeys).toEqual([
      expect.objectContaining({ id: 'keep', name: 'Kept and renamed', apiKey: 'keep-secret' }),
      expect.objectContaining({ id: 'replace', apiKey: 'replace-new-secret', enabled: false }),
      expect.objectContaining({ id: 'untouched', apiKey: 'untouched-secret' }),
      expect.objectContaining({ id: 'new', apiKey: 'new-secret', enabled: true }),
    ])
    expect(savedProvider.apiKeys.some((entry) => entry.id === 'delete')).toBe(false)
    expect(JSON.stringify(projected)).not.toContain('secret')
    expect(projected.apiKeys).toEqual([
      expect.objectContaining({ id: 'keep', configured: true }),
      expect.objectContaining({ id: 'replace', configured: true }),
      expect.objectContaining({ id: 'untouched', configured: true }),
      expect.objectContaining({ id: 'new', configured: true }),
    ])
  })

  it('handles non-secret updates, key reordering, pausing, duplicate rejection, and final legacy key deletion', () => {
    mocks.loadConfig.mockReturnValueOnce({
      activeMode: 'api',
      providers: {
        openai: {
          apiKey: 'legacy-secret',
          apiKeys: [{ id: 'key-1', name: 'Key 1', apiKey: 'multi-secret', enabled: true }],
          activeApiKeyId: 'key-1',
          defaultModel: 'old-model',
        },
      },
    })
    handler('config:update')({ sender: 'host-renderer' }, { provider: 'openai', model: 'new-model' })
    expect((mocks.saveConfigOrThrow.mock.calls[0][0] as { providers: { openai: unknown } }).providers.openai).toMatchObject({
      apiKey: 'legacy-secret',
      apiKeys: [{ id: 'key-1', apiKey: 'multi-secret' }],
      activeApiKeyId: 'key-1',
      defaultModel: 'new-model',
    })

    mocks.loadConfig.mockReturnValueOnce({
      providers: {
        deepseek: {
          activeApiKeyId: 'a',
          apiKeys: [
            { id: 'a', name: 'A', apiKey: 'private-a', enabled: true },
            { id: 'b', name: 'B', apiKey: 'private-b', enabled: true },
          ],
        },
      },
    })
    const reordered = handler('config:update')({ sender: 'host-renderer' }, { provider: 'deepseek', activeApiKeyId: 'b', apiKeyOrder: ['b', 'a'] }) as { activeApiKeyId: string; apiKeys: { id: string }[] }
    expect(reordered.activeApiKeyId).toBe('b')
    expect(reordered.apiKeys.map(item => item.id)).toEqual(['b', 'a'])
    expect(JSON.stringify(reordered)).not.toContain('private-')

    mocks.loadConfig.mockReturnValueOnce({
      providers: {
        deepseek: {
          activeApiKeyId: 'a',
          keyRotationMode: 'manual',
          apiKeys: [
            { id: 'a', name: 'A', apiKey: 'private-a', enabled: true },
            { id: 'b', name: 'B', apiKey: 'private-b', enabled: true },
          ],
        },
      },
    })
    const paused = handler('config:update')({ sender: 'host-renderer' }, {
      provider: 'deepseek',
      activeApiKeyId: 'a',
      apiKeyMutations: [{ action: 'preserve', id: 'a', name: 'A', enabled: false }],
    }) as { activeApiKeyId: string; apiKeys: { id: string; enabled: boolean }[] }
    expect(paused.activeApiKeyId).toBe('a')
    expect(paused.apiKeys.find(key => key.id === 'a')?.enabled).toBe(false)

    mocks.saveConfigOrThrow.mockClear()
    mocks.loadConfig.mockReturnValueOnce({ providers: { deepseek: { apiKeys: [{ id: 'a', name: 'A', apiKey: 'same-secret', enabled: true }] } } })
    expect(() => handler('config:update')({ sender: 'host-renderer' }, {
      provider: 'deepseek',
      apiKeyMutations: [{ action: 'replace', id: 'b', name: 'B', apiKey: 'same-secret', enabled: true }],
    })).toThrow('config_api_key_duplicate_credential')
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()

    mocks.loadConfig.mockReturnValueOnce({ activeMode: 'api', providers: { openai: { apiKey: 'last-secret', activeApiKeyId: 'legacy' } } })
    handler('config:update')({ sender: 'host-renderer' }, { provider: 'openai', apiKeyMutations: [], deletedApiKeyIds: ['legacy'] })
    const cleared = mocks.saveConfigOrThrow.mock.calls[0][0] as { providers: { openai: { apiKey?: string; apiKeys?: unknown[]; activeApiKeyId?: string } } }
    expect(cleared.providers.openai.apiKey).toBeUndefined()
    expect(cleared.providers.openai.apiKeys).toEqual([])
    expect(cleared.providers.openai.activeApiKeyId).toBeUndefined()
  })

  it('removes one OAuth identity and keeps the fixed account when signing into another', async () => {
    const first: ProviderOAuthCredentials = { provider: 'xai', credentialId: 'first', accountId: 'account-a', access: 'private-first', refresh: 'first-refresh', expires: 1000 }
    const second: ProviderOAuthCredentials = { ...first, credentialId: 'second', accountId: 'account-b', access: 'private-second' }
    let accounts = [first, second]
    mocks.listCredentials.mockImplementation(() => accounts)
    mocks.loadCredentials.mockReturnValue(first)
    mocks.removeCredentials.mockImplementationOnce(() => { accounts = [second] })
    mocks.loadConfig.mockReturnValueOnce({ providers: { xai: { authType: 'oauth', keyRotationMode: 'round_robin', activeOAuthCredentialId: 'first', oauthAccounts: [{ id: 'first', name: 'Main', enabled: true }, { id: 'second', name: 'Backup', enabled: true }] } } })
    const removed = handler('oauth:provider:remove-account')({ sender: 'host-renderer' }, 'xai', 'first') as { oauthAccounts: { id: string }[]; activeOAuthCredentialId: string; keyRotationMode: string }
    expect(removed.oauthAccounts.map(account => account.id)).toEqual(['second'])
    expect(removed.activeOAuthCredentialId).toBe('second')
    expect(removed.keyRotationMode).toBe('round_robin')
    expect(mocks.removeCredentials).toHaveBeenCalledWith('xai', 'first')
    expect(JSON.stringify(removed)).not.toContain('private-')

    mocks.loginProviderOAuth.mockResolvedValueOnce({ provider: 'xai', credentialId: 'second', accountId: 'account-b', expires: 2000 })
    mocks.loadConfig.mockReturnValueOnce({ providers: { xai: { authType: 'oauth', keyRotationMode: 'manual', activeOAuthCredentialId: 'first' } } })
    const signedIn = await handler('oauth:provider:login')({ sender: 'host-renderer' }, 'xai')
    expect(signedIn).toMatchObject({ success: true, accountId: 'account-b', credentialId: 'second' })
    expect(mocks.saveConfigOrThrow).toHaveBeenLastCalledWith(
      expect.objectContaining({ providers: { xai: expect.objectContaining({ activeOAuthCredentialId: 'first', oauthAccountId: 'account-a', keyRotationMode: 'manual' }) } }),
      { id: 'xai', persistApiKeys: false },
    )
  })

  it('propagates a strict persistence failure and preserves keys beyond the former count limit', () => {
    mocks.loadConfig.mockReturnValueOnce({
      activeMode: 'api',
      providers: {
        openai: {
          apiKeys: [{ id: 'key-1', name: 'Key 1', apiKey: 'old-secret', enabled: true }],
          activeApiKeyId: 'key-1',
        },
      },
    })
    mocks.saveConfigOrThrow.mockImplementationOnce(() => { throw new Error('disk_full') })
    expect(() => handler('config:update')({ sender: 'host-renderer' }, {
      provider: 'openai',
      apiKeyMutations: [{ action: 'replace', id: 'key-1', name: 'Key 1', enabled: true, apiKey: 'new-secret' }],
      deletedApiKeyIds: [],
      activeApiKeyId: 'key-1',
    })).toThrow('disk_full')
    expect(mocks.saveConfigOrThrow).toHaveBeenCalledOnce()

    const existingKeys = Array.from({ length: 64 }, (_, index) => ({
      id: `key-${index}`,
      name: `Key ${index}`,
      apiKey: `secret-${index}`,
      enabled: true,
    }))
    mocks.loadConfig.mockReturnValueOnce({ activeMode: 'api', providers: { openai: { apiKeys: existingKeys, activeApiKeyId: 'key-0' } } })
    const result = handler('config:update')({ sender: 'host-renderer' }, {
      provider: 'openai',
      apiKeyMutations: [{ action: 'replace', id: 'added-key', name: 'Added key', enabled: true, apiKey: 'new-secret' }],
      deletedApiKeyIds: [],
    }) as { apiKeys: unknown[]; activeApiKeyId: string }
    expect(result.apiKeys).toHaveLength(65)
    expect(result.activeApiKeyId).toBe('key-0')
    expect(JSON.stringify(result)).not.toContain('new-secret')
    expect(mocks.saveConfigOrThrow).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: { openai: expect.objectContaining({ apiKeys: [...existingKeys, expect.objectContaining({ id: 'added-key', apiKey: 'new-secret' })] }) },
    }), { id: 'openai', persistApiKeys: true })
  })

  it.each([
    { apiKeyMutations: [{ action: 'preserve', id: 'unknown', name: 'Unknown', enabled: true }], deletedApiKeyIds: [] },
    {
      apiKeyMutations: [
        { action: 'preserve', id: 'known', name: 'Known', enabled: true },
        { action: 'replace', id: 'known', name: 'Duplicate', enabled: true, apiKey: 'new-secret' },
      ],
      deletedApiKeyIds: [],
    },
    { apiKeyMutations: [{ action: 'preserve', id: 'known', name: 'Known', enabled: true }], deletedApiKeyIds: [], activeApiKeyId: 'unknown' },
  ])('rejects malformed key mutation intent without partially saving: %#', (intent) => {
    mocks.loadConfig.mockReturnValueOnce({
      activeMode: 'api',
      providers: { openai: { apiKeys: [{ id: 'known', name: 'Known', apiKey: 'known-secret', enabled: true }], activeApiKeyId: 'known' } },
    })
    expect(() => handler('config:update')({ sender: 'host-renderer' }, { provider: 'openai', ...intent })).toThrow(/config_(?:api_key|active_api_key)/)
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
  })

  it('validates Plan project path and web search test inputs before forwarding', async () => {
    const event = { sender: 'host-renderer' }
    expect(handler('config:plan-project-path:set')(event, process.cwd())).toBe(process.cwd())
    expect(mocks.savePlanProjectPath).toHaveBeenCalledWith(process.cwd())
    expect(() => handler('config:plan-project-path:set')(event, 'Z:\\not-registered'))
      .toThrow(/workspace_selector_not_registered|workspace_selector_invalid/)

    await handler('config:web-search-settings:test-connection')(event, { providerId: 'exa' })
    expect(mocks.testWebSearchConnection).toHaveBeenCalledExactlyOnceWith({ providerId: 'exa' })
    mocks.testWebSearchConnection.mockClear()
    for (const invalid of [null, [], 'exa', { providerId: 'unknown' }, { providerId: null }, { providerId: 'exa', apiKey: 'untrusted' }]) {
      expect(() => handler('config:web-search-settings:test-connection')(event, invalid)).toThrow(/web_search_/)
    }
    expect(mocks.testWebSearchConnection).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()

    await expect(handler('config:web-search-settings:test-connection')(event)).resolves.toEqual({ success: true })
    await expect(handler('oauth:provider:login')(event, 'xai')).resolves.toMatchObject({ success: true, provider: 'xai', accountId: 'account-1' })
  })

  it('correlates device-code notices, rejects malformed logins, and retains callback failure reasons', async () => {
    mocks.loginProviderOAuth.mockImplementationOnce(async (_provider, input) => {
      expect(input?.method).toBe('device_code')
      expect(input?.signal?.aborted).toBe(false)
      input?.onDeviceCode?.({ provider: 'openai-codex', userCode: 'TEST-CODE', verificationUri: 'https://auth.openai.com/codex/device', expiresAt: 12345 })
      return { provider: 'openai-codex', credentialId: 'device-login', accountId: 'account', expires: 1234, access: 'private-access', refresh: 'private-refresh' }
    })
    const result = await handler('oauth:provider:login')({ sender: 'trusted' }, 'openai-codex', { method: 'device_code', operationId: 'attempt-one' })
    expect(result).toMatchObject({ success: true, provider: 'openai-codex', credentialId: 'device-login' })
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('oauth:device-code', { provider: 'openai-codex', operationId: 'attempt-one', userCode: 'TEST-CODE', verificationUri: 'https://auth.openai.com/codex/device', expiresAt: 12345 })
    expect(JSON.stringify(result)).not.toContain('private-')

    mocks.loginProviderOAuth.mockClear()
    mocks.saveConfigOrThrow.mockClear()
    for (const options of [null, [], 'device_code', { method: 'unsupported' }, { operationId: '' }, { operationId: 12 }]) {
      await expect(handler('oauth:provider:login')({ sender: 'trusted' }, 'openai-codex', options)).resolves.toMatchObject({ success: false })
    }
    await expect(handler('oauth:provider:login')({ sender: 'trusted' }, 'unknown')).resolves.toMatchObject({ success: false })
    expect(mocks.loginProviderOAuth).not.toHaveBeenCalled()

    mocks.loginProviderOAuth.mockRejectedValueOnce(Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:1455'), { code: 'EACCES', errorCode: 'callback_unavailable' }))
    await expect(handler('oauth:provider:login')({ sender: 'trusted' }, 'openai-codex')).resolves.toMatchObject({ success: false, errorCode: 'callback_unavailable', message: 'listen EACCES: permission denied 127.0.0.1:1455' })
    expect(mocks.loginProviderOAuth).toHaveBeenCalledTimes(1)
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
  })

  it('cancels only the selected attempt and aborts pending login on renderer destruction', async () => {
    let finish!: () => void
    let input!: NonNullable<Parameters<typeof mocks.loginProviderOAuth>[1]>
    mocks.loginProviderOAuth.mockImplementationOnce((_provider, options) => {
      input = options!
      return new Promise(resolve => { finish = () => resolve({ provider: 'openai-codex', credentialId: 'late', accountId: 'account', expires: 1234 }) })
    })
    const pending = handler('oauth:provider:login')({ sender: 'trusted' }, 'openai-codex', { method: 'device_code', operationId: 'active-attempt' })
    handler('oauth:provider:cancel-login')({}, 'openai-codex', 'other-attempt')
    expect(input.signal?.aborted).toBe(false)
    handler('oauth:provider:cancel-login')({}, 'openai-codex', 'active-attempt')
    expect(input.signal?.aborted).toBe(true)
    input.onDeviceCode?.({ provider: 'openai-codex', userCode: 'STALE', verificationUri: 'https://auth.openai.com/codex/device' })
    finish()
    await expect(pending).resolves.toMatchObject({ success: false, cancelled: true })
    expect(mocks.sendToRenderer).not.toHaveBeenCalled()
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()

    const sender = new EventEmitter()
    let finishDestroyed!: () => void
    let signal: AbortSignal | undefined
    mocks.loginProviderOAuth.mockImplementationOnce((_provider, options) => {
      signal = options?.signal
      return new Promise(resolve => { finishDestroyed = () => resolve({ provider: 'xai', credentialId: 'late', accountId: 'account', expires: 1234 }) })
    })
    const pendingDestroyed = handler('oauth:provider:login')({ sender }, 'xai', { operationId: 'destroyed-attempt' })
    sender.emit('destroyed')
    expect(signal?.aborted).toBe(true)
    finishDestroyed()
    await expect(pendingDestroyed).resolves.toMatchObject({ cancelled: true, success: false })
    expect(sender.listenerCount('destroyed')).toBe(0)
    expect(sender.listenerCount('render-process-gone')).toBe(0)
    expect(mocks.saveConfigOrThrow).not.toHaveBeenCalled()
  })
})

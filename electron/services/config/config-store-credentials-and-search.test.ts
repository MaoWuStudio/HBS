// SPDX-License-Identifier: MPL-2.0
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronHarness = vi.hoisted(() => ({
  userDataPath: '',
  appPath: '',
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: vi.fn((name: string) => {
      if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
      return electronHarness.userDataPath
    }),
    getAppPath: vi.fn(() => electronHarness.appPath),
  },
}).electronMock)

import {
  isUnreadableProviderRouteEndpoint,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  resolveProviderRouteBaseUrl,
} from '@shared/providers/providerDefaults'
import { providerRequestEndpointKey, resolveProviderRequestMode } from '@shared/providers/providerRequestMode'
import {
  getActiveProviderApiKeyEntry,
  getProviderApiKeyEntries,
  loadAgentProfiles,
  loadConfig,
  loadProductBootstrap,
  loadRuntimeWebSearchProviderSettingsFromConfig,
  loadWebSearchSettings,
  lookupRuntimeWebSearchSecretFromConfig,
  preparePublicWebSearchSettings,
  readWebSearchApiKey,
  saveAgentProfiles,
  saveWebSearchSettings,
  testWebSearchConnection,
  updateConfig,
} from './config-store'
import { applyProviderConfiguration, projectConfigForRenderer } from './provider-configuration-store'
import {
  loadOwnerWebSearchSecretStore,
  replaceOwnerWebSearchSecretStore,
} from '../persistence/web-search-secret-store'
import {
  loadProviderApiKeySecrets,
  providerAuthStoreTestHooks,
  saveProviderApiKeySecrets,
  saveProviderOAuthCredentials,
} from '../providers/auth/provider-auth-store'
import { selectProviderCredential } from '../providers/auth/provider-credential-pool-service'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

function createHarness(prefix: string) {
  mkdirSync(ARTIFACT_ROOT, { recursive: true })
  const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, prefix))
  electronHarness.appPath = path.join(runDirectory, 'workspace')
  electronHarness.userDataPath = path.join(runDirectory, 'user-data')
  mkdirSync(electronHarness.appPath, { recursive: true })
  mkdirSync(electronHarness.userDataPath, { recursive: true })
  const configDirectory = path.join(electronHarness.userDataPath, '.config')
  const settingsPath = path.join(configDirectory, 'settings.json')
  const authPath = path.join(configDirectory, 'auth.json')
  providerAuthStoreTestHooks.setAuthStorePath(authPath)
  providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  return { runDirectory, configDirectory, settingsPath, backupPath: `${settingsPath}.bak`, authPath }
}

function cleanupHarness(runDirectory: string) {
  providerAuthStoreTestHooks.setWriteFailure()
  providerAuthStoreTestHooks.setWindowsAclHardener()
  providerAuthStoreTestHooks.setAuthStorePath()
  if (runDirectory && path.dirname(runDirectory) === ARTIFACT_ROOT) {
    rmSync(runDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

function expectProviderSecretsRedacted(filePath: string, secrets: readonly string[]): void {
  const contents = readFileSync(filePath, 'utf8')
  for (const secret of secrets) expect(contents).not.toContain(secret)
  const parsed = JSON.parse(contents) as {
    providers?: Record<string, { apiKey?: unknown; apiKeys?: Array<{ apiKey?: unknown }> }>
  }
  for (const provider of Object.values(parsed.providers ?? {})) {
    expect(provider).not.toHaveProperty('apiKey')
    for (const entry of provider.apiKeys ?? []) expect(entry).not.toHaveProperty('apiKey')
  }
}

function expectWebSearchSecretsRedacted(filePath: string, secrets: readonly string[]): void {
  const contents = readFileSync(filePath, 'utf8')
  for (const secret of secrets) expect(contents).not.toContain(secret)
  const parsed = JSON.parse(contents) as {
    webSearchSettings?: {
      providerConfigs?: Array<{ apiKey?: unknown }>
      providers?: Array<{ apiKey?: unknown }>
    }
  }
  for (const entry of [
    ...(parsed.webSearchSettings?.providerConfigs ?? []),
    ...(parsed.webSearchSettings?.providers ?? []),
  ]) expect(entry).not.toHaveProperty('apiKey')
}

describe('ConfigStore provider secrets, allowlists, prompt cache TTLs, and endpoint routing', () => {
  let harness: ReturnType<typeof createHarness>

  beforeEach(() => {
    harness = createHarness('config-provider-secrets-')
  })

  afterEach(() => {
    cleanupHarness(harness.runDirectory)
  })

  it('persists provider API keys only in the owner auth store, hydrates on reload, and fails closed when missing', () => {
    const primarySecret = 'restart-primary-secret'
    const fallbackSecret = 'restart-fallback-secret'
    updateConfig({
      providers: {
        deepseek: {
          displayName: 'DeepSeek',
          apiKeys: [
            { id: 'primary', name: 'Primary', apiKey: primarySecret, enabled: true },
            { id: 'fallback', name: 'Fallback', apiKey: fallbackSecret, enabled: true },
          ],
          activeApiKeyId: 'primary',
        },
      },
    })
    updateConfig({ localePreference: 'zh-CN' })

    expect(existsSync(harness.authPath)).toBe(true)
    expectProviderSecretsRedacted(harness.settingsPath, [primarySecret, fallbackSecret])
    expectProviderSecretsRedacted(harness.backupPath, [primarySecret, fallbackSecret])
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({ primary: primarySecret, fallback: fallbackSecret })
    expect(getProviderApiKeyEntries(loadConfig().providers.deepseek)).toEqual([
      expect.objectContaining({ id: 'primary', apiKey: primarySecret }),
      expect.objectContaining({ id: 'fallback', apiKey: fallbackSecret }),
    ])

    rmSync(harness.authPath, { force: true })
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: {
          apiKeys: [{ id: 'missing', name: 'Missing secret', enabled: true }],
          activeApiKeyId: 'missing',
        },
      },
    }), 'utf8')
    const missing = loadConfig()
    expect(missing.providers.deepseek?.apiKeys).toEqual([])
    expect(missing.providers.deepseek?.activeApiKeyId).toBe('missing')
    expect(getProviderApiKeyEntries(missing.providers.deepseek)).toEqual([])
  })

  it('isolates invalid legacy keys and conflicting OAuth rows without substituting a healthy sibling', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: {
          activeApiKeyId: 'selected',
          apiKeys: [
            { id: 'selected', name: 'First claim', apiKey: 'ambiguous-first' },
            { id: ' selected ', name: 'Second claim', apiKey: 'ambiguous-second' },
            { id: 'broken', apiKey: { unreadable: true } },
            { id: 'good', apiKey: 'healthy-sibling' },
          ],
        },
        xai: { apiKey: 'healthy-independent' },
      },
    }))
    const loaded = loadConfig()
    expect(getProviderApiKeyEntries(loaded.providers.deepseek)).toMatchObject([{ id: 'good', apiKey: 'healthy-sibling' }])
    expect(loaded.providers.deepseek?.activeApiKeyId).toBe('selected')
    expect(getActiveProviderApiKeyEntry(loaded.providers.deepseek)).toBeNull()
    expect(getActiveProviderApiKeyEntry(loaded.providers.xai)?.apiKey).toBe('healthy-independent')
    const protectedStore = JSON.parse(readFileSync(harness.authPath, 'utf8'))
    expect(protectedStore.providerCredentialRecovery).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: expect.objectContaining({ apiKey: 'ambiguous-first' }) }),
      expect.objectContaining({ value: expect.objectContaining({ apiKey: 'ambiguous-second' }) }),
      expect.objectContaining({ value: expect.objectContaining({ apiKey: { unreadable: true } }) }),
    ]))
    expectProviderSecretsRedacted(harness.settingsPath, ['ambiguous-first', 'ambiguous-second', 'healthy-sibling', 'healthy-independent'])
    updateConfig({ localePreference: 'zh-CN' })
    expect(getActiveProviderApiKeyEntry(loadConfig().providers.deepseek)).toBeNull()

    for (const id of ['account-a', 'account-b']) {
      saveProviderOAuthCredentials({ provider: 'xai', credentialId: id, accountId: id, access: `token-${id}`, refresh: `refresh-${id}`, expires: Date.now() + 60_000 })
    }
    const oauthAccounts = [
      { id: 'account-a', name: 'First claim', enabled: true },
      { id: ' account-a ', name: 'Second claim', enabled: false },
      { id: 'account-b', name: 'Healthy sibling', enabled: true },
    ]
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: { xai: { authType: 'oauth', activeOAuthCredentialId: 'account-a', oauthAccounts } },
    }))
    const xai = loadConfig().providers.xai!
    expect(xai.oauthAccounts).toMatchObject([{ id: 'account-a', enabled: false }, { id: 'account-b', enabled: true }])
    expect(selectProviderCredential('xai', xai)).toMatchObject({ reason: 'unavailable' })
    updateConfig({ localePreference: 'zh-CN' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.xai.oauthAccounts).toEqual(oauthAccounts)
  })

  it('keeps bootstrap and unrelated saves usable while legacy credential publication fails, then completes on recovery', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    saveProviderApiKeySecrets('deepseek', { current: 'already-protected' })
    const rawProviders = { deepseek: { activeApiKeyId: 'current' }, xai: { apiKey: 'pending-provider-key' } }
    const rawSearch = { providerConfigs: [{ providerId: 'exa', apiKey: 'pending-search-key' }] }
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: rawProviders, webSearchSettings: rawSearch }))
    const priorAuth = readFileSync(harness.authPath, 'utf8')
    providerAuthStoreTestHooks.setWriteFailure(() => { throw new Error('vault unavailable') })
    expect(loadProductBootstrap()).toHaveProperty('appearance')
    expect(getActiveProviderApiKeyEntry(loadConfig().providers.deepseek)?.apiKey).toBe('already-protected')
    expect(updateConfig({ localePreference: 'zh-CN' }).localePreference).toBe('zh-CN')
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({ providers: rawProviders, webSearchSettings: rawSearch })
    expect(readFileSync(harness.authPath, 'utf8')).toBe(priorAuth)
    providerAuthStoreTestHooks.setWriteFailure()
    expect(getActiveProviderApiKeyEntry(loadConfig().providers.xai)?.apiKey).toBe('pending-provider-key')
    expect(readWebSearchApiKey('exa')).toBe('pending-search-key')
    expectProviderSecretsRedacted(harness.settingsPath, ['pending-provider-key'])
    expectWebSearchSecretsRedacted(harness.settingsPath, ['pending-search-key'])
  })

  it('saves Provider and Search metadata while the owner vault is unreadable and isolates unreadable namespaces', () => {
    mkdirSync(harness.authPath, { recursive: true })
    const sentinel = path.join(harness.authPath, 'untouched')
    writeFileSync(sentinel, 'owner boundary preserved')
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: { baseUrl: 'https://api.deepseek.com', activeApiKeyId: 'saved-key', apiKeys: [{ id: 'saved-key', name: 'Saved key' }] },
        xai: { authType: 'oauth', activeOAuthCredentialId: 'selected-account' },
      },
      webSearchSettings: { activeProviderId: 'brave', providerConfigs: [{ providerId: 'brave', status: 'enabled' }] },
    }))
    expect(projectConfigForRenderer(loadConfig()).providers).toMatchObject({
      deepseek: { apiKeysUnavailable: true, apiKeys: [], activeApiKeyId: 'saved-key' },
      xai: { oauthConfigured: null, oauthAccounts: [], activeOAuthCredentialId: 'selected-account' },
    })
    expect(applyProviderConfiguration({ provider: 'xai', displayName: 'Renamed subscription' })).toMatchObject({ displayName: 'Renamed subscription', oauthConfigured: null })
    const saved = saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 7 }] })
    expect(saved.providers.find(provider => provider.providerId === 'brave')).toMatchObject({ maxResults: 7, hasApiKey: null })
    expect(loadWebSearchSettings().providers.find(provider => provider.providerId === 'brave')).toMatchObject({ maxResults: 7, hasApiKey: null })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({
      providers: {
        deepseek: { activeApiKeyId: 'saved-key', apiKeys: [{ id: 'saved-key', name: 'Saved key' }] },
        xai: { displayName: 'Renamed subscription', activeOAuthCredentialId: 'selected-account' },
      },
    })
    expect(() => readWebSearchApiKey('brave')).toThrow('owner_secret_store_not_regular')
    expect(lookupRuntimeWebSearchSecretFromConfig({ providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key' }))
      .toMatchObject({ status: 'blocked', reasonCode: 'web_search_secret_store_unavailable' })
    expect(() => saveWebSearchSettings({ providers: [{ providerId: 'brave', apiKey: 'must-not-save' }] })).toThrow('owner_secret_store_not_regular')
    expect(() => applyProviderConfiguration({ provider: 'deepseek', deletedApiKeyIds: ['saved-key'] })).toThrow('provider_credential_store_unavailable')
    expect(readFileSync(sentinel, 'utf8')).toBe('owner boundary preserved')

    // Sibling namespaces stay readable when only apiKeys is corrupted.
    rmSync(harness.authPath, { recursive: true, force: true })
    saveProviderOAuthCredentials({ provider: 'xai', credentialId: 'known', access: 'known-token', refresh: 'known-refresh', expires: Date.now() + 60_000 })
    replaceOwnerWebSearchSecretStore([{ scopeId: 'settings', providerId: 'brave', secretId: 'main-key', apiKey: 'known-search-key', updatedAtMs: 1 }])
    const protectedStore = JSON.parse(readFileSync(harness.authPath, 'utf8'))
    const invalidApiKeys = ['retained unknown API-key namespace']
    writeFileSync(harness.authPath, JSON.stringify({ ...protectedStore, apiKeys: invalidApiKeys }))
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: { deepseek: { displayName: 'DeepSeek' }, xai: { authType: 'oauth' } } }))
    expect(projectConfigForRenderer(loadConfig()).providers).toMatchObject({
      deepseek: { apiKeysUnavailable: true }, xai: { oauthConfigured: true, oauthAccounts: [{ id: 'known' }] },
    })
    expect(loadWebSearchSettings().providers.find(provider => provider.providerId === 'brave')?.hasApiKey).toBe(true)
    expect(JSON.parse(readFileSync(harness.authPath, 'utf8')).apiKeys).toEqual(invalidApiKeys)
  })

  it('isolates partially damaged and unreadable model allowlists and preserves them until explicitly replaced', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const stored = () => JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.deepseek

    for (const mode of ['explicit', undefined] as const) {
      const original = ['selected-model', null, '', { future: 'retain' }, ' second-model ', 'selected-model']
      const rawProvider = { activeApiKeyId: 'fixed-key', modelAllowlist: original, ...(mode === undefined ? {} : { modelAllowlistMode: mode }) }
      writeFileSync(harness.settingsPath, JSON.stringify({ providers: { deepseek: rawProvider } }))
      const current = loadConfig()
      expect(current.providers.deepseek).toMatchObject({ modelAllowlist: ['selected-model', 'second-model'], modelAllowlistMode: 'explicit', modelAllowlistUnavailable: true })
      expect(projectConfigForRenderer(current).providers.deepseek).toMatchObject({ modelAllowlist: ['selected-model', 'second-model'], modelAllowlistUnavailable: true })
      updateConfig({ localePreference: 'zh-CN' })
      expect(applyProviderConfiguration({ provider: 'deepseek', displayName: 'Renamed' })).toMatchObject({
        modelAllowlist: ['selected-model', 'second-model'], modelAllowlistUnavailable: true, activeApiKeyId: 'fixed-key',
      })
      expect(stored()).toMatchObject({ ...rawProvider, displayName: 'Renamed' })
      if (mode === undefined) expect(stored()).not.toHaveProperty('modelAllowlistMode')
      expect(stored()).not.toHaveProperty('modelAllowlistUnavailable')
      const repaired = applyProviderConfiguration({ provider: 'deepseek', modelAllowlist: ['second-model'], modelAllowlistMode: 'explicit' })
      expect(repaired.modelAllowlist).toEqual(['second-model'])
      expect(repaired.modelAllowlistUnavailable).toBeUndefined()
    }

    const badAllowlist = { modelIds: ['chosen-model'], future: true }
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: { displayName: 'Damaged models', activeApiKeyId: 'fixed-key', modelAllowlist: badAllowlist, modelAllowlistMode: 'future-mode' },
        anthropic: { displayName: 'Healthy provider', modelAllowlist: ['healthy-model'], modelAllowlistMode: 'explicit' },
      },
    }))
    const current = loadConfig()
    expect(current.providers.deepseek).toMatchObject({ modelAllowlist: [], modelAllowlistMode: 'explicit', modelAllowlistUnavailable: true })
    expect(projectConfigForRenderer(current).providers).toMatchObject({
      deepseek: { activeApiKeyId: 'fixed-key', modelAllowlist: [], modelAllowlistUnavailable: true },
      anthropic: { modelAllowlist: ['healthy-model'] },
    })
    updateConfig({ localePreference: 'zh-CN' })
    expect(applyProviderConfiguration({ provider: 'deepseek', displayName: 'Renamed' })).toMatchObject({ modelAllowlistUnavailable: true })
    expect(stored()).toMatchObject({ displayName: 'Renamed', modelAllowlist: badAllowlist, modelAllowlistMode: 'future-mode', activeApiKeyId: 'fixed-key' })
    expect(() => applyProviderConfiguration({ provider: 'deepseek', modelAllowlist: {} as never })).toThrow('provider_model_allowlist_invalid')
    expect(stored().modelAllowlist).toEqual(badAllowlist)
    const repaired = applyProviderConfiguration({ provider: 'deepseek', modelAllowlist: ['chosen-model'], modelAllowlistMode: 'explicit' })
    expect(repaired).toMatchObject({ modelAllowlist: ['chosen-model'], activeApiKeyId: 'fixed-key' })
    expect(repaired.modelAllowlistUnavailable).toBeUndefined()
    expect(stored()).toMatchObject({ modelAllowlist: ['chosen-model'], modelAllowlistMode: 'explicit' })
    expect(stored()).not.toHaveProperty('modelAllowlistUnavailable')
  })

  it('keeps native Claude resumption off by default and persists only an explicit additional budget', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ providers: { anthropic: { anthropicResumptionTokens: '4096' } } }))
    const read = () => projectConfigForRenderer(loadConfig()).providers.anthropic.anthropicResumptionTokens
    expect(read()).toBeUndefined()
    for (const tokens of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => applyProviderConfiguration({ provider: 'anthropic', anthropicResumptionTokens: tokens }))
        .toThrow('config_anthropic_resumption_tokens_invalid')
    }
    expect(() => applyProviderConfiguration({ provider: 'google', anthropicResumptionTokens: 4096 }))
      .toThrow('config_anthropic_resumption_tokens_invalid')
    applyProviderConfiguration({ provider: 'anthropic', anthropicResumptionTokens: 4096 })
    applyProviderConfiguration({ provider: 'anthropic', anthropicThinkingTitles: true })
    expect(read()).toBe(4096)
    applyProviderConfiguration({ provider: 'anthropic', anthropicResumptionTokens: null })
    expect(read()).toBeUndefined()
  })

  it('round-trips the Claude titles opt-in independently of the prompt cache and rejects foreign settings', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ providers: {
      anthropic: { anthropicPromptCacheTtl: '1h', anthropicThinkingTitles: 'true' },
    } }))
    const read = () => projectConfigForRenderer(loadConfig()).providers.anthropic
    expect(read().anthropicThinkingTitles).toBeUndefined()
    applyProviderConfiguration({ provider: 'anthropic', anthropicThinkingTitles: true })
    expect(read()).toMatchObject({ anthropicThinkingTitles: true, anthropicPromptCacheTtl: '1h' })
    applyProviderConfiguration({ provider: 'anthropic', anthropicThinkingTitles: false })
    expect(read().anthropicThinkingTitles).toBeUndefined()
    expect(() => applyProviderConfiguration({ provider: 'google', anthropicThinkingTitles: true })).toThrow('config_anthropic_thinking_titles_invalid')
  })

  it('ignores obsolete background settings and round-trips native prompt cache choices', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ providers: {
      openai: { openaiPromptCacheTtl: '12h_prefix', cacheMaintenanceEnabled: true },
      anthropic: { anthropicPromptCacheTtl: '1h', cacheMaintenanceEnabled: true },
    } }))
    const initial = projectConfigForRenderer(loadConfig()).providers
    expect(initial.openai.openaiPromptCacheTtl).toBe('12h_prefix')
    expect(initial.anthropic.anthropicPromptCacheTtl).toBe('1h')
    for (const provider of ['openai', 'anthropic'] as const) {
      expect(initial[provider]).not.toHaveProperty('cacheMaintenanceEnabled')
      const key = provider === 'openai' ? 'openaiPromptCacheTtl' : 'anthropicPromptCacheTtl'
      applyProviderConfiguration({ provider, [key]: 'off' })
      expect(projectConfigForRenderer(loadConfig()).providers[provider][key]).toBe('off')
      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).providers[provider][key]).toBe('off')
    }
  })

  it('preserves unknown OpenAI cache TTL data until explicitly replaced and reloads all supported choices', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    const futureTtl = { future: '48h' }
    writeFileSync(settingsPath, JSON.stringify({ providers: {
      openai: { openaiPromptCacheTtl: futureTtl },
      gateway: { displayName: 'Gateway' },
    } }))
    const stored = () => JSON.parse(readFileSync(settingsPath, 'utf8')).providers.openai.openaiPromptCacheTtl
    expect(loadConfig().providers.openai.openaiPromptCacheTtl).toBeUndefined()
    expect(applyProviderConfiguration({ provider: 'openai', displayName: 'My OpenAI' })).not.toHaveProperty('openaiPromptCacheTtl')
    expect(() => applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl: '48h' as never })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(stored()).toEqual(futureTtl)
    expect(() => applyProviderConfiguration({ provider: 'gateway', openaiPromptCacheTtl: '12h' })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(() => applyProviderConfiguration({ provider: 'openai', authType: 'oauth', openaiPromptCacheTtl: '12h' })).toThrow('provider_prompt_cache_ttl_invalid')
    for (const openaiPromptCacheTtl of ['12h_prefix', '12h', '30m'] as const) {
      expect(applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl }).openaiPromptCacheTtl).toBe(openaiPromptCacheTtl)
      expect(stored()).toBe(openaiPromptCacheTtl)
      expect(projectConfigForRenderer(loadConfig()).providers.openai.openaiPromptCacheTtl).toBe(openaiPromptCacheTtl)
    }
  })

  it.each([
    ['off', '12h', '30m'], ['12h', 'off', '12h_prefix'], ['12h_prefix', '30m', '12h_prefix'],
  ] as const)('preserves legacy Chat behavior when changing Responses from %s to %s', (legacy, next, chat) => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ providers: { openai: { openaiPromptCacheTtl: legacy } } }))
    const stored = () => JSON.parse(readFileSync(settingsPath, 'utf8')).providers.openai
    applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl: legacy })
    expect(stored()).not.toHaveProperty('openaiChatPromptCacheTtl')
    applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl: next })
    const split = { openaiPromptCacheTtl: next, openaiChatPromptCacheTtl: chat }
    expect(stored()).toMatchObject(split)
    expect(projectConfigForRenderer(loadConfig()).providers.openai).toMatchObject(split)
    applyProviderConfiguration({ provider: 'openai', openaiChatPromptCacheTtl: 'off' })
    applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl: legacy })
    expect(projectConfigForRenderer(loadConfig()).providers.openai).toMatchObject({
      openaiPromptCacheTtl: legacy, openaiChatPromptCacheTtl: 'off',
    })
  })

  it('round-trips independent Chat, retention and hosted Kimi fields and rejects mixed invalid edits', () => {
    const { settingsPath } = harness
    const stored = () => JSON.parse(readFileSync(settingsPath, 'utf8')).providers
    for (const [openaiChatPromptCacheTtl, openaiPromptCacheRetention, qwenKimiPromptCacheTtl] of [
      ['off', 'in_memory', '1h'], ['12h_prefix', '24h', '5m'], ['30m', 'default', 'default'],
    ] as const) {
      const openai = { openaiPromptCacheTtl: '12h', openaiChatPromptCacheTtl, openaiPromptCacheRetention } as const
      const qwen = { qwenPromptCacheTtl: '5m', qwenKimiPromptCacheTtl } as const
      applyProviderConfiguration({ provider: 'openai', ...openai })
      applyProviderConfiguration({ provider: 'qwen', ...qwen })
      applyProviderConfiguration({ provider: 'qwen', displayName: 'Bailian' })
      expect(stored()).toMatchObject({ openai, qwen })
      expect(projectConfigForRenderer(loadConfig()).providers).toMatchObject({ openai, qwen })
    }
    const before = stored()
    for (const change of [
      { provider: 'openai', openaiPromptCacheTtl: 'off', openaiChatPromptCacheTtl: '12h' as never },
      { provider: 'openai', openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '12h' as never },
      { provider: 'openai', authType: 'oauth', openaiPromptCacheRetention: '24h' },
      { provider: 'custom', openaiChatPromptCacheTtl: 'off' },
      { provider: 'openai-codex', openaiPromptCacheRetention: 'in_memory' },
      { provider: 'moonshotai', qwenKimiPromptCacheTtl: '1h' },
      { provider: 'qwen', qwenPromptCacheTtl: '1h', qwenKimiPromptCacheTtl: '2h' as never },
    ] as const) expect(() => applyProviderConfiguration(change)).toThrow('provider_prompt_cache_ttl_invalid')
    expect(stored()).toEqual(before)
  })

  it('retains unknown cache settings when only a sibling protocol or model is changed', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    const openai = { openaiChatPromptCacheTtl: { future: '48h' }, openaiPromptCacheRetention: 'future' }
    const qwen = { qwenKimiPromptCacheTtl: { future: '2h' } }
    const stored = () => JSON.parse(readFileSync(settingsPath, 'utf8')).providers
    writeFileSync(settingsPath, JSON.stringify({ providers: { openai, qwen } }))
    const initial = projectConfigForRenderer(loadConfig()).providers
    expect(initial.openai).not.toHaveProperty('openaiChatPromptCacheTtl')
    expect(initial.openai.openaiChatPromptCacheTtlUnavailable).toBe(true)
    expect(initial.openai).not.toHaveProperty('openaiPromptCacheRetention')
    expect(initial.qwen).not.toHaveProperty('qwenKimiPromptCacheTtl')
    applyProviderConfiguration({ provider: 'openai', openaiPromptCacheTtl: '12h' })
    applyProviderConfiguration({ provider: 'qwen', qwenPromptCacheTtl: '1h' })
    expect(stored()).toMatchObject({ openai, qwen })
    expect(stored().openai).not.toHaveProperty('openaiChatPromptCacheTtlUnavailable')
    applyProviderConfiguration({ provider: 'openai', openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '24h' })
    applyProviderConfiguration({ provider: 'qwen', qwenKimiPromptCacheTtl: 'default' })
    expect(projectConfigForRenderer(loadConfig()).providers.openai).not.toHaveProperty('openaiChatPromptCacheTtlUnavailable')
    expect(stored()).toMatchObject({
      openai: { openaiPromptCacheTtl: '12h', openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '24h' },
      qwen: { qwenPromptCacheTtl: '1h', qwenKimiPromptCacheTtl: 'default' },
    })
  })

  it('preserves unknown Anthropic cache TTL data until explicitly replaced and reloads both supported choices', () => {
    const { configDirectory, settingsPath } = harness
    mkdirSync(configDirectory, { recursive: true })
    const futureTtl = { future: '24h' }
    writeFileSync(settingsPath, JSON.stringify({ providers: {
      anthropic: { anthropicPromptCacheTtl: futureTtl },
      gateway: { displayName: 'Gateway' },
    } }))
    const stored = () => JSON.parse(readFileSync(settingsPath, 'utf8')).providers.anthropic.anthropicPromptCacheTtl
    expect(loadConfig().providers.anthropic.anthropicPromptCacheTtl).toBeUndefined()
    expect(applyProviderConfiguration({ provider: 'anthropic', displayName: 'My Anthropic' })).not.toHaveProperty('anthropicPromptCacheTtl')
    expect(() => applyProviderConfiguration({ provider: 'anthropic', anthropicPromptCacheTtl: '24h' as never })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(stored()).toEqual(futureTtl)
    expect(() => applyProviderConfiguration({ provider: 'gateway', anthropicPromptCacheTtl: '1h' })).toThrow('provider_prompt_cache_ttl_invalid')
    for (const provider of ['anthropic', 'google-vertex'] as const) {
      for (const anthropicPromptCacheTtl of ['1h', '5m'] as const) {
        expect(applyProviderConfiguration({ provider, anthropicPromptCacheTtl }).anthropicPromptCacheTtl).toBe(anthropicPromptCacheTtl)
        expect(projectConfigForRenderer(loadConfig()).providers[provider].anthropicPromptCacheTtl).toBe(anthropicPromptCacheTtl)
      }
    }
  })

  it('filters unrelated TTLs on read and scopes Gemini, Qwen, and Kimi cache lifetimes to their channels', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const saved = {
      kimiPromptCacheTtl: '5m', anthropicPromptCacheTtl: '1h', openaiPromptCacheTtl: { future: '48h' },
      kimiChatPromptCacheTtl: 'future', qwenPromptCacheTtl: '1h', geminiCacheWritesEnabled: false,
      kimiMessagesPromptCacheTtl: { future: '2h' },
    }
    writeFileSync(harness.settingsPath, JSON.stringify({ providers: { moonshotai: saved } }))
    const restored = loadConfig().providers.moonshotai
    expect(restored.kimiPromptCacheTtl).toBe('5m')
    for (const unrelated of ['anthropicPromptCacheTtl', 'openaiPromptCacheTtl', 'kimiChatPromptCacheTtl', 'kimiMessagesPromptCacheTtl', 'qwenPromptCacheTtl', 'geminiCacheWritesEnabled']) {
      expect(restored).not.toHaveProperty(unrelated)
    }
    expect(() => applyProviderConfiguration({ provider: 'moonshotai', kimiPromptCacheTtl: '1h', anthropicPromptCacheTtl: '1h' }))
      .toThrow('provider_prompt_cache_ttl_invalid')
    applyProviderConfiguration({ provider: 'moonshotai', displayName: 'Kimi' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.moonshotai).toMatchObject(saved)
    expect(() => applyProviderConfiguration({ provider: 'gateway', kimiPromptCacheTtl: '1h' })).toThrow('provider_prompt_cache_ttl_invalid')

    for (const geminiCacheWritesEnabled of [false, true]) {
      applyProviderConfiguration({ provider: 'google', geminiCacheWritesEnabled })
      expect(projectConfigForRenderer(loadConfig()).providers.google.geminiCacheWritesEnabled).toBe(geminiCacheWritesEnabled)
    }
    for (const qwenPromptCacheTtl of ['5m', '1h', 'default'] as const) {
      applyProviderConfiguration({ provider: 'qwen', qwenPromptCacheTtl })
      expect(projectConfigForRenderer(loadConfig()).providers.qwen.qwenPromptCacheTtl).toBe(qwenPromptCacheTtl)
    }
    for (const kimiPromptCacheTtl of ['5m', '1h'] as const) {
      expect(applyProviderConfiguration({ provider: 'moonshotai', kimiPromptCacheTtl }).kimiPromptCacheTtl).toBe(kimiPromptCacheTtl)
    }
    expect(loadConfig().providers.moonshotai).not.toHaveProperty('kimiChatPromptCacheTtl')
    applyProviderConfiguration({ provider: 'moonshotai', kimiChatPromptCacheTtl: '5m' })
    expect(projectConfigForRenderer(loadConfig()).providers.moonshotai).toMatchObject({ kimiPromptCacheTtl: '1h', kimiChatPromptCacheTtl: '5m' })
    applyProviderConfiguration({ provider: 'moonshotai', openaiProtocol: 'anthropic_messages', kimiChatPromptCacheTtl: '1h' })
    expect(loadConfig().providers.moonshotai).not.toHaveProperty('kimiMessagesPromptCacheTtl')
    for (const kimiMessagesPromptCacheTtl of ['1h', '5m'] as const) {
      applyProviderConfiguration({ provider: 'moonshotai', kimiMessagesPromptCacheTtl })
      applyProviderConfiguration({ provider: 'moonshotai', displayName: 'Kimi' })
      expect(projectConfigForRenderer(loadConfig()).providers.moonshotai).toMatchObject({
        kimiPromptCacheTtl: '1h', kimiChatPromptCacheTtl: '1h', kimiMessagesPromptCacheTtl,
      })
    }
    expect(() => applyProviderConfiguration({ provider: 'moonshotai', kimiMessagesPromptCacheTtl: '2h' as never })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(() => applyProviderConfiguration({ provider: 'anthropic', kimiMessagesPromptCacheTtl: '1h' })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(() => applyProviderConfiguration({ provider: 'google-vertex', geminiCacheWritesEnabled: false })).toThrow('provider_cache_writes_invalid')
    expect(() => applyProviderConfiguration({ provider: 'google', geminiCacheWritesEnabled: 'false' as never })).toThrow('provider_cache_writes_invalid')
    expect(() => applyProviderConfiguration({ provider: 'qwen', qwenPromptCacheTtl: '2h' as never })).toThrow('provider_prompt_cache_ttl_invalid')
    expect(() => applyProviderConfiguration({ provider: 'custom', kimiChatPromptCacheTtl: '1h' })).toThrow('provider_prompt_cache_ttl_invalid')
  })

  it('retains retired compatibility fields and round-trips gateway wire protocols and modelProtocols', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    for (const compatibility of [
      { defaults: { reasoningField: 'thought', streamUsage: false }, models: { 'A/B': { label: 'Private', referenceModel: 'x' } } },
      { future: { key: ['opaque', 1] } },
    ]) {
      const gateway = {
        baseUrl: 'https://gateway.example/v1', defaultModel: 'A/B', modelAllowlist: ['A/B'],
        openaiProtocol: 'chat_completions', compatibility, futureChannelField: { untouched: true },
      }
      writeFileSync(harness.settingsPath, JSON.stringify({ providers: { gateway } }))
      expect(loadConfig().providers.gateway).not.toHaveProperty('compatibility')
      const updated = applyProviderConfiguration({ provider: 'gateway', displayName: 'Renamed' })
      expect(updated).not.toHaveProperty('compatibility')
      expect(updated.defaultModel).toBe('A/B')
      expect(projectConfigForRenderer(loadConfig()).providers.gateway).not.toHaveProperty('compatibility')
      expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.gateway).toMatchObject({ ...gateway, displayName: 'Renamed' })
    }

    writeFileSync(harness.settingsPath, JSON.stringify({ providers: { gateway: { baseUrl: 'https://gateway.example/v1' } } }))
    expect(loadConfig().providers.gateway.openaiProtocol).toBeUndefined()
    for (const openaiProtocol of ['responses', 'chat_completions', 'anthropic_messages', 'google_generate_content', 'by_model', 'auto'] as const) {
      expect(applyProviderConfiguration({ provider: 'gateway', openaiProtocol }).openaiProtocol).toBe(openaiProtocol)
      expect(loadConfig().providers.gateway.openaiProtocol).toBe(openaiProtocol)
      expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.gateway.openaiProtocol).toBe(openaiProtocol)
    }
    const modelProtocols = {
      'gpt-5.4': 'responses' as const,
      'claude-opus-4-6': 'anthropic_messages' as const,
      'gemini-4-hydrogen': 'google_generate_content' as const,
    }
    expect(applyProviderConfiguration({ provider: 'gateway', modelProtocols }).modelProtocols).toEqual(modelProtocols)
    expect(loadConfig().providers.gateway.modelProtocols).toEqual(modelProtocols)
    expect(applyProviderConfiguration({ provider: 'gateway', modelProtocols: {} }).modelProtocols).toBeUndefined()
    expect(loadConfig().providers.gateway.modelProtocols).toBeUndefined()
    expect(() => applyProviderConfiguration({ provider: 'gateway', openaiProtocol: 'invalid' as never })).toThrow('provider_protocol_invalid')
    expect(() => applyProviderConfiguration({ provider: 'gateway', openaiProtocol: 'google_interactions' })).toThrow('provider_protocol_invalid')
    for (const provider of ['google', 'google-vertex']) {
      for (const openaiProtocol of ['google_interactions', 'google_generate_content', 'auto'] as const) {
        expect(applyProviderConfiguration({ provider, openaiProtocol }).openaiProtocol).toBe(openaiProtocol)
        expect(loadConfig().providers[provider]?.openaiProtocol).toBe(openaiProtocol)
      }
    }
    expect(() => applyProviderConfiguration({ provider: 'openai', openaiProtocol: 'google_generate_content' })).toThrow('provider_protocol_invalid')
    expect(() => applyProviderConfiguration({ provider: 'openai', openaiProtocol: 'by_model' })).toThrow('provider_protocol_invalid')
    expect(() => applyProviderConfiguration({ provider: 'openai', modelProtocols: { 'gemini-4-hydrogen': 'google_generate_content' } })).toThrow('provider_protocol_invalid')
  })

  it('isolates unreadable request modes by endpoint, preserves damaged maps, and scopes per-credential request modes', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const first = 'https://healthy.example/v1', second = 'https://other.example/v1'
    const healthyKey = providerRequestEndpointKey('deepseek', first), damagedKey = providerRequestEndpointKey('deepseek', second)
    const rawModes = { [healthyKey]: 'non_streaming', [damagedKey]: 'future-mode', 'future-route-key': { keep: true } }
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: { deepseek: { baseUrl: first, requestModesByEndpoint: rawModes }, anthropic: { displayName: 'Other provider' } },
    }))
    const loaded = loadConfig()
    expect(loaded.providers.anthropic.displayName).toBe('Other provider')
    expect(resolveProviderRequestMode('deepseek', loaded.providers.deepseek)).toBe('non_streaming')
    expect(() => resolveProviderRequestMode('deepseek', { ...loaded.providers.deepseek, baseUrl: second })).toThrow('provider_request_mode_unavailable')
    expect(projectConfigForRenderer(loaded).providers.deepseek).toMatchObject({
      requestModesByEndpoint: { [healthyKey]: 'non_streaming' },
      requestModeIssues: { invalidEndpointKeys: [damagedKey], unrecognizedEndpointKeys: true },
    })
    applyProviderConfiguration({ provider: 'deepseek', displayName: 'Rename only' })
    const stored = () => JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.deepseek.requestModesByEndpoint
    expect(stored()).toEqual(rawModes)
    expect(() => applyProviderConfiguration({ provider: 'deepseek', requestMode: 'future-mode' as never })).toThrow('provider_request_mode_invalid')
    expect(stored()).toEqual(rawModes)
    applyProviderConfiguration({ provider: 'deepseek', baseUrl: second, requestMode: 'streaming' })
    expect(stored()).toEqual({ ...rawModes, [damagedKey]: 'streaming' })
    expect(resolveProviderRequestMode('deepseek', loadConfig().providers.deepseek)).toBe('streaming')

    // Unreadable non-object map moves to recovery without inferring other endpoints.
    const oldModes = ['unrecognized format', { retained: true }]
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: { deepseek: { requestModesByEndpoint: oldModes } } }))
    expect(() => resolveProviderRequestMode('deepseek', loadConfig().providers.deepseek)).toThrow('provider_request_mode_unavailable')
    applyProviderConfiguration({ provider: 'deepseek', requestMode: 'streaming' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.deepseek.requestModesByEndpointRecovery).toEqual([oldModes])
    expect(resolveProviderRequestMode('deepseek', loadConfig().providers.deepseek)).toBe('streaming')
    expect(() => resolveProviderRequestMode('deepseek', { ...loadConfig().providers.deepseek, baseUrl: 'https://other.example/v1' })).toThrow('provider_request_mode_unavailable')

    // Per-credential request mode does not overwrite channel preference.
    const channelUrl = 'https://relay.example/v1', keyUrl = 'https://tenant.example/v1'
    applyProviderConfiguration({
      provider: 'gateway', baseUrl: channelUrl, requestMode: 'streaming',
      apiKeyMutations: [{ id: 'primary', name: 'Primary', enabled: true, action: 'replace', apiKey: 'fixture', baseUrl: keyUrl }],
    })
    const changed = applyProviderConfiguration({ provider: 'gateway', requestModeKeyId: 'primary', requestMode: 'non_streaming' })
    expect(changed.requestModesByEndpoint).toEqual({
      [providerRequestEndpointKey('gateway', channelUrl)]: 'streaming',
      [providerRequestEndpointKey('gateway', keyUrl)]: 'non_streaming',
    })
    expect(() => applyProviderConfiguration({ provider: 'gateway', requestModeKeyId: 'missing', requestMode: 'streaming' })).toThrow('config_api_key_unknown')
  })

  it('preserves malformed or null endpoints and requires an explicit destination for custom-relay keys', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const damagedAddress = { endpoint: 'https://previous.example/v1', unknown: true }
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: { openai: { baseUrl: damagedAddress, activeApiKeyId: 'fixed' } } }))
    const loaded = loadConfig()
    expect(isUnreadableProviderRouteEndpoint(loaded.providers.openai.baseUrl)).toBe(true)
    expect(() => resolveProviderRouteBaseUrl('openai', loaded.providers.openai.baseUrl)).toThrow('provider_endpoint_invalid')
    const dto = projectConfigForRenderer(loaded).providers.openai
    expect(dto).toMatchObject({ baseUrlUnavailable: true, activeApiKeyId: 'fixed' })
    expect(dto).not.toHaveProperty('baseUrl')
    applyProviderConfiguration({ provider: 'openai', displayName: 'Rename only' })
    const storedOpenAi = () => JSON.parse(readFileSync(harness.settingsPath, 'utf8')).providers.openai
    expect(storedOpenAi().baseUrl).toEqual(damagedAddress)
    expect(() => applyProviderConfiguration({ provider: 'openai', baseUrl: 'ftp://invalid.example' })).toThrow('provider_endpoint_invalid')
    expect(storedOpenAi().baseUrl).toEqual(damagedAddress)
    applyProviderConfiguration({ provider: 'openai', baseUrl: 'https://repaired.example/v1' })
    expect(storedOpenAi()).toMatchObject({ baseUrl: 'https://repaired.example/v1', activeApiKeyId: 'fixed' })

    // Legacy null endpoint stays on preset; valid URLs with fragments remain accepted.
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: { openai: { baseUrl: null } } }))
    expect(resolveProviderRouteBaseUrl('openai', null)).toBe(OPENAI_COMPATIBLE_DEFAULT_BASE_URL)
    expect(resolveProviderRouteBaseUrl('openai', loadConfig().providers.openai.baseUrl)).toBe(OPENAI_COMPATIBLE_DEFAULT_BASE_URL)
    expect(projectConfigForRenderer(loadConfig()).providers.openai.baseUrlUnavailable).toBeUndefined()
    const savedFragmentUrl = 'https://api.example/v1#existing-fragment'
    expect(applyProviderConfiguration({ provider: 'openai', baseUrl: savedFragmentUrl }).baseUrl).toBe(savedFragmentUrl)
    expect(resolveProviderRouteBaseUrl('openai', loadConfig().providers.openai.baseUrl)).toBe(savedFragmentUrl)

    // Named relay keys keep saved channel endpoint until replaced, and legacy unbound keys repair independently.
    const provider = 'named-relay'
    const channelUrl = 'https://relay.example/v1', keyUrl = 'https://key-route.example/v1'
    const key = { id: 'a', name: 'Primary', enabled: true }
    applyProviderConfiguration({ provider, baseUrl: channelUrl, apiKeyMutations: [{ ...key, action: 'replace', apiKey: 'fixture-key' }] })
    expect(() => applyProviderConfiguration({ provider, baseUrl: '  ' })).toThrow('provider_endpoint_invalid')
    expect(loadConfig().providers[provider].baseUrl).toBe(channelUrl)
    applyProviderConfiguration({ provider, baseUrl: '', apiKeyMutations: [{ ...key, action: 'preserve', baseUrl: keyUrl }] })
    expect(() => applyProviderConfiguration({ provider, apiKeyMutations: [{ ...key, action: 'preserve', baseUrl: null }] })).toThrow('provider_endpoint_invalid')
    expect(getActiveProviderApiKeyEntry(loadConfig().providers[provider])).toMatchObject({ id: key.id, baseUrl: keyUrl, apiKey: 'fixture-key' })

    const keys = [{ id: 'a', name: 'First', enabled: true }, { id: 'b', name: 'Second', enabled: true }]
    writeFileSync(harness.settingsPath, JSON.stringify({ providers: { [provider]: { apiKeys: keys } } }))
    saveProviderApiKeySecrets(provider, { a: 'key-a', b: 'key-b' })
    const repairedUrl = 'https://repaired.example/v1'
    applyProviderConfiguration({ provider, apiKeyMutations: [{ ...keys[0], action: 'preserve', baseUrl: repairedUrl }] })
    expect(getProviderApiKeyEntries(loadConfig().providers[provider])).toMatchObject([{ id: 'a', baseUrl: repairedUrl }, { id: 'b', apiKey: 'key-b' }])
    expect(() => applyProviderConfiguration({ provider, apiKeyMutations: [{ id: 'c', name: 'New', enabled: true, action: 'replace', apiKey: 'key-c' }] })).toThrow('provider_endpoint_invalid')
  })

  it('keeps the quota group on key reset, with explicit unlinking and separate secrets', () => {
    const provider = 'qwen'
    const key = { id: 'a', name: 'Primary', enabled: true }
    const baseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    applyProviderConfiguration({ provider, baseUrl, apiKeyMutations: [
      { ...key, action: 'replace', quotaGroup: ' seat ', apiKey: 'old-secret' },
      { ...key, id: 'b', action: 'replace', quotaGroup: 'seat', apiKey: 'backup-secret' },
    ] })
    const reset = applyProviderConfiguration({ provider, apiKeyMutations: [{ ...key, action: 'replace', apiKey: 'new-secret' }] })
    expect(reset.apiKeys.map(entry => entry.quotaGroup)).toEqual(['seat', 'seat'])
    expect(getProviderApiKeyEntries(loadConfig().providers[provider]).map(entry => entry.apiKey)).toEqual(['new-secret', 'backup-secret'])
    expect(() => applyProviderConfiguration({ provider, apiKeyMutations: [
      { ...key, action: 'preserve', quotaGroup: 1 as unknown as string },
    ] })).toThrow('config_api_key_quota_group_invalid')
    const cleared = applyProviderConfiguration({ provider, apiKeyMutations: [{ ...key, action: 'preserve', quotaGroup: null }] })
    expect(cleared.apiKeys.map(entry => entry.quotaGroup)).toEqual([undefined, 'seat'])
  })

  it('migrates legacy primary/backup secrets without replacing owner-store values, deletes removed keys, and rolls back failed writes', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    saveProviderApiKeySecrets('deepseek', { shared: 'owner-store-secret' })
    writeFileSync(harness.backupPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: {
          apiKeys: [
            { id: 'shared', name: 'Shared', apiKey: 'backup-shared-secret' },
            { id: 'backup-only', name: 'Backup only', apiKey: 'backup-only-secret' },
          ],
        },
      },
    }), 'utf8')
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {
        deepseek: {
          apiKey: 'legacy-top-level-secret',
          activeApiKeyId: 'top-level',
          apiKeys: [
            { id: 'shared', name: 'Shared', apiKey: 'primary-shared-secret' },
            { id: 'primary-only', name: 'Primary only', apiKey: 'primary-only-secret' },
          ],
        },
      },
    }), 'utf8')

    const migrated = loadConfig()
    expect(getProviderApiKeyEntries(migrated.providers.deepseek)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'shared', apiKey: 'owner-store-secret' }),
      expect.objectContaining({ id: 'backup-only', apiKey: 'backup-only-secret' }),
      expect.objectContaining({ id: 'primary-only', apiKey: 'primary-only-secret' }),
      expect.objectContaining({ id: 'top-level', apiKey: 'legacy-top-level-secret' }),
    ]))
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({
      shared: 'owner-store-secret',
      'backup-only': 'backup-only-secret',
      'primary-only': 'primary-only-secret',
      'top-level': 'legacy-top-level-secret',
    })
    const legacySecrets = ['backup-shared-secret', 'backup-only-secret', 'primary-shared-secret', 'primary-only-secret', 'legacy-top-level-secret', 'owner-store-secret']
    expectProviderSecretsRedacted(harness.settingsPath, legacySecrets)
    expectProviderSecretsRedacted(harness.backupPath, legacySecrets)

    // Delete removed keys durably without reviving them on reload.
    const keep = getProviderApiKeyEntries(migrated.providers.deepseek).find((entry) => entry.id === 'shared')!
    updateConfig({ providers: { deepseek: { ...migrated.providers.deepseek, apiKeys: [keep], activeApiKeyId: 'shared' } } })
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({ shared: 'owner-store-secret' })
    expect(getProviderApiKeyEntries(loadConfig().providers.deepseek)).toEqual([expect.objectContaining({ id: 'shared', apiKey: 'owner-store-secret' })])

    // Auth-store write failure preserves settings and existing keys.
    const settingsBeforeAuthFail = readFileSync(harness.settingsPath, 'utf8')
    const authBeforeAuthFail = readFileSync(harness.authPath, 'utf8')
    providerAuthStoreTestHooks.setWriteFailure(() => { throw new Error('simulated_auth_store_write_failure') })
    expect(() => updateConfig({
      providers: { deepseek: { apiKeys: [{ id: 'shared', name: 'Shared', apiKey: 'rejected-secret' }], activeApiKeyId: 'shared' } },
    })).toThrow('simulated_auth_store_write_failure')
    providerAuthStoreTestHooks.setWriteFailure()
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(settingsBeforeAuthFail)
    expect(readFileSync(harness.authPath, 'utf8')).toBe(authBeforeAuthFail)

    // Config commit failure rolls provider secrets back cleanly.
    const current = loadConfig()
    rmSync(harness.backupPath, { force: true })
    mkdirSync(harness.backupPath)
    expect(() => updateConfig({
      providers: {
        deepseek: {
          ...current.providers.deepseek,
          apiKeys: [{ id: 'shared', name: 'Shared', apiKey: 'must-roll-back-secret' }],
          activeApiKeyId: 'shared',
        },
      },
    })).toThrow('config_store_write_failed')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(settingsBeforeAuthFail)
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({ shared: 'owner-store-secret' })
    expect(readFileSync(harness.authPath, 'utf8')).not.toContain('must-roll-back-secret')
    expect(readdirSync(harness.configDirectory).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('ConfigStore Web Search secrets, legacy migration, and execution preference', () => {
  let harness: ReturnType<typeof createHarness>

  const writeSettings = (document: Record<string, unknown>) => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify(document), 'utf8')
  }
  const readPersistedExecution = () => (
    JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as { webSearchSettings?: { execution?: unknown } }
  ).webSearchSettings?.execution

  beforeEach(() => {
    harness = createHarness('config-web-search-')
  })

  afterEach(() => {
    cleanupHarness(harness.runDirectory)
  })

  it('persists Web Search secrets in auth.json, deletes on clearApiKey, and rolls back on auth or config failure', () => {
    const secret = 'web-search-restart-secret'
    const saved = saveWebSearchSettings({
      activeProviderId: 'brave',
      providers: [{ providerId: 'brave', status: 'enabled', apiKey: secret }],
    })
    expect(saved.providers.find((provider) => provider.providerId === 'brave')?.hasApiKey).toBe(true)
    expect(JSON.stringify(saved)).not.toContain(secret)
    expect(readWebSearchApiKey('brave')).toBe(secret)
    expect(readWebSearchApiKey('tavily')).toBeNull()
    expect(() => readWebSearchApiKey('disabled')).toThrow('web_search_provider_invalid')
    expect(() => readWebSearchApiKey({ providerId: 'brave' })).toThrow('web_search_provider_invalid')
    expect(() => readWebSearchApiKey('../auth.json')).toThrow('web_search_provider_invalid')
    saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 7 }] })

    expect(readFileSync(harness.authPath, 'utf8')).toContain(secret)
    expectWebSearchSecretsRedacted(harness.settingsPath, [secret])
    expectWebSearchSecretsRedacted(harness.backupPath, [secret])
    expect(lookupRuntimeWebSearchSecretFromConfig({
      providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key',
    })).toEqual({ status: 'resolved', providerId: 'brave', apiKey: secret })

    // Roll back on auth write failure and config write failure.
    const settingsBefore = readFileSync(harness.settingsPath, 'utf8')
    const authBefore = readFileSync(harness.authPath, 'utf8')
    providerAuthStoreTestHooks.setWriteFailure(() => { throw new Error('simulated_web_auth_failure') })
    expect(() => saveWebSearchSettings({ providers: [{ providerId: 'brave', apiKey: 'rejected-web-search-secret' }] }))
      .toThrow('simulated_web_auth_failure')
    providerAuthStoreTestHooks.setWriteFailure()
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(settingsBefore)
    expect(readFileSync(harness.authPath, 'utf8')).toBe(authBefore)

    rmSync(harness.backupPath, { force: true })
    mkdirSync(harness.backupPath)
    expect(() => saveWebSearchSettings({ providers: [{ providerId: 'brave', apiKey: 'must-roll-back-web-secret' }] }))
      .toThrow('config_store_write_failed')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(settingsBefore)
    expect(lookupRuntimeWebSearchSecretFromConfig({ providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key' }))
      .toMatchObject({ status: 'resolved', apiKey: secret })
    expect(readFileSync(harness.authPath, 'utf8')).not.toContain('must-roll-back-web-secret')
    rmSync(harness.backupPath, { recursive: true, force: true })

    // clearApiKey deletes the secret durably.
    const cleared = saveWebSearchSettings({
      activeProviderId: 'disabled',
      providers: [{ providerId: 'brave', status: 'disabled', clearApiKey: true }],
    })
    expect(cleared.providers.find((provider) => provider.providerId === 'brave')?.hasApiKey).toBe(false)
    expect(loadOwnerWebSearchSecretStore()).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'brave', secretId: 'main-key' }),
    ]))
    expect(lookupRuntimeWebSearchSecretFromConfig({ providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key' }))
      .toMatchObject({ status: 'blocked', reasonCode: 'web_search_secret_not_found' })
  })

  it('migrates legacy Web Search files and raw keys into auth.json while isolating damaged rows or malformed files', () => {
    const legacyPath = path.join(harness.configDirectory, 'web-search-secrets.json')
    mkdirSync(harness.configDirectory, { recursive: true })
    replaceOwnerWebSearchSecretStore([{ scopeId: 'settings', providerId: 'brave', secretId: 'main-key', apiKey: 'owner-web-search-secret', updatedAtMs: 1 }])
    writeFileSync(legacyPath, JSON.stringify({
      schemaVersion: '2026-06-15.web-search-secrets.v1',
      secrets: [
        { providerId: 'brave', secretId: 'main-key', apiKey: 'legacy-must-not-replace-owner', updatedAt: '2026-01-01T00:00:00.000Z' },
        { providerId: 'tavily', secretId: 'main-key', apiKey: 'legacy-file-secret', updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }), 'utf8')
    writeFileSync(harness.backupPath, JSON.stringify({
      webSearchSettings: { activeProviderId: 'serper', providerConfigs: [{ providerId: 'serper', status: 'enabled', apiKey: 'backup-raw-web-secret' }] },
    }), 'utf8')
    writeFileSync(harness.settingsPath, JSON.stringify({
      webSearchSettings: { activeProviderId: 'exa', providerConfigs: [{ providerId: 'exa', status: 'enabled', apiKey: 'primary-raw-web-secret' }] },
    }), 'utf8')

    loadConfig()
    expect(existsSync(legacyPath)).toBe(false)
    expect(loadOwnerWebSearchSecretStore()).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'brave', apiKey: 'owner-web-search-secret' }),
      expect.objectContaining({ providerId: 'tavily', apiKey: 'legacy-file-secret' }),
      expect.objectContaining({ providerId: 'exa', apiKey: 'primary-raw-web-secret' }),
      expect.objectContaining({ providerId: 'serper', apiKey: 'backup-raw-web-secret' }),
    ]))
    const allSecrets = ['owner-web-search-secret', 'legacy-must-not-replace-owner', 'legacy-file-secret', 'primary-raw-web-secret', 'backup-raw-web-secret']
    expectWebSearchSecretsRedacted(harness.settingsPath, allSecrets)
    expectWebSearchSecretsRedacted(harness.backupPath, allSecrets)
    expect(readFileSync(harness.authPath, 'utf8')).not.toContain('legacy-must-not-replace-owner')

    // Damaged row preserved in recovery while healthy sibling migrates.
    saveProviderApiKeySecrets('deepseek', { current: 'independent-key' })
    const damaged = { providerId: 'exa', secretId: 'main-key', apiKey: { bad: 'retained' } }
    writeFileSync(legacyPath, JSON.stringify({
      schemaVersion: '2026-06-15.web-search-secrets.v1',
      secrets: [damaged, { providerId: 'bing', secretId: 'main-key', apiKey: 'usable-search-key' }],
    }))
    expect(loadProductBootstrap()).toHaveProperty('appearance')
    expect(readWebSearchApiKey('bing')).toBe('usable-search-key')
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({ current: 'independent-key' })
    expect(existsSync(legacyPath)).toBe(false)
    expect(JSON.parse(readFileSync(harness.authPath, 'utf8')).webSearchCredentialRecovery).toContainEqual({ kind: 'legacy_search_key', value: damaged })

    // Malformed legacy file is preserved without blocking protected credentials or bootstrap.
    const malformed = '{ malformed-legacy-file'
    writeFileSync(legacyPath, malformed)
    expect(loadProductBootstrap()).toHaveProperty('appearance')
    expect(readWebSearchApiKey('brave')).toBe('owner-web-search-secret')
    expect(readFileSync(legacyPath, 'utf8')).toBe(malformed)
  })

  it('saves provider result limits and keeps healthy services usable while isolating damaged or duplicate rows', async () => {
    writeSettings({
      webSearchSettings: {
        activeProviderId: 'brave',
        execution: 'host',
        providerConfigs: [
          { providerId: 'brave', status: 'enabled', maxResults: 5 },
          { providerId: 'tavily', status: 'disabled', maxResults: 3 },
        ],
      },
    })
    saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 20 }] })
    expect(loadWebSearchSettings().providers.find(provider => provider.providerId === 'brave')).toMatchObject({ status: 'enabled', maxResults: 20 })
    expect(loadWebSearchSettings().providers.find(provider => provider.providerId === 'tavily')).toMatchObject({ status: 'disabled', maxResults: 3 })
    expect(loadConfig().webSearchSettings?.providerConfigs?.find(provider => provider.providerId === 'brave')?.maxResults).toBe(20)

    // Damaged sibling endpoint is isolated while healthy selected service remains usable.
    const damaged = { providerId: 'exa', status: 'enabled', endpoint: 'http://127.0.0.1/private-path', region: 'eu', futureOptions: { retain: true } }
    writeSettings({
      webSearchSettings: {
        activeProviderId: 'brave', execution: 'host',
        providerConfigs: [{ providerId: 'brave', status: 'enabled', apiKey: 'fixture-search-key' }, damaged],
      },
    })
    expect(loadWebSearchSettings()).toMatchObject({
      activeProviderId: 'brave',
      providers: expect.arrayContaining([
        expect.objectContaining({ providerId: 'brave', status: 'enabled', hasApiKey: true }),
        expect.objectContaining({ providerId: 'exa', status: 'disabled', configurationIssue: 'web_search_provider_config_endpoint_blocked' }),
      ]),
    })
    expect(JSON.stringify(loadConfig())).not.toContain('private-path')
    const fakeFetch = vi.fn(async () => new Response(JSON.stringify({ web: { results: [{ title: 'Fixture', url: 'https://example.com', description: 'Result' }] } })))
    vi.stubGlobal('fetch', fakeFetch)
    try {
      expect(await testWebSearchConnection()).toMatchObject({ providerId: 'brave', category: 'ok' })
      expect(fakeFetch).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
    const saved = saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 7 }] })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).webSearchSettings.providerConfigs).toContainEqual(damaged)
    const editedPublicRows = saved.providers.map(row => row.providerId === 'brave' ? { ...row, maxResults: 8 } : row)
    updateConfig(current => preparePublicWebSearchSettings(current, { 'webSearchSettings.providers': editedPublicRows }))
    expect(loadWebSearchSettings().providers.find(row => row.providerId === 'brave')?.maxResults).toBe(8)
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).webSearchSettings.providerConfigs).toContainEqual(damaged)

    // Damaged selected identity stays blocked until explicitly repaired.
    const damagedSelected = { providerId: 'exa', status: 'enabled', endpoint: 'http://127.0.0.1/private', maxResults: 4 }
    writeSettings({
      webSearchSettings: {
        activeProviderId: 'exa', execution: 'host',
        providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 3 }, damagedSelected],
      },
    })
    expect(loadRuntimeWebSearchProviderSettingsFromConfig()).toMatchObject({
      activeProviderId: 'exa',
      providerConfigs: expect.arrayContaining([
        expect.objectContaining({ providerId: 'exa', status: 'disabled' }),
        expect.objectContaining({ providerId: 'brave', status: 'enabled' }),
      ]),
    })
    expect(await testWebSearchConnection()).toMatchObject({ providerId: 'exa', status: 'blocked', reasonCode: 'web_search_provider_config_endpoint_blocked' })
    expect(saveWebSearchSettings({ execution: 'off' }).activeProviderId).toBe('exa')
    expect(() => saveWebSearchSettings({ providers: [{ providerId: 'exa', maxResults: 7 }] })).toThrow('https public origin')
    const repaired = saveWebSearchSettings({ providers: [{ providerId: 'exa', endpoint: null }] })
    expect(repaired.providers.find(provider => provider.providerId === 'exa')).toMatchObject({ status: 'enabled', maxResults: 4 })
    expect(repaired.providers.find(provider => provider.providerId === 'exa')?.configurationIssue).toBeUndefined()

    // Duplicate rows and unrecognized active selection are preserved without substitution.
    const duplicate = [{ providerId: 'exa', status: 'enabled', region: 'eu' }, { providerId: 'exa', status: 'enabled', region: 'us' }]
    writeSettings({ webSearchSettings: { activeProviderId: 'future-provider', execution: 'host', providerConfigs: duplicate } })
    const dupSaved = saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 9 }] })
    expect(dupSaved.activeProviderId).toBe('disabled')
    expect(dupSaved.providers.find(provider => provider.providerId === 'exa')).toMatchObject({ status: 'disabled', configurationIssue: 'web_search_provider_config_duplicate' })
    const persisted = () => JSON.parse(readFileSync(harness.settingsPath, 'utf8')).webSearchSettings
    expect(persisted().activeProviderId).toBe('future-provider')
    expect(persisted().providerConfigs.filter((row: { providerId: string }) => row.providerId === 'exa')).toEqual(duplicate)
    expect(() => saveWebSearchSettings({ activeProviderId: 'exa' })).toThrow('web_search_provider_configuration_unavailable')
    saveWebSearchSettings({ activeProviderId: 'brave' })
    expect(persisted().activeProviderId).toBe('brave')
  })

  it('migrates webSearchSettings.execution, preserves unrecognized values and unknown fields, and scopes Agent inheritance', () => {
    // Enabled host provider migrates to host; disabled/empty defaults to auto.
    writeSettings({ webSearchSettings: { activeProviderId: 'brave', providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 5 }] } })
    expect(loadConfig().webSearchSettings?.execution).toBe('host')
    expect(readPersistedExecution()).toBe('host')
    expect(loadWebSearchSettings().execution).toBe('host')

    for (const webSearchSettings of [
      { activeProviderId: 'disabled', providerConfigs: [] },
      { activeProviderId: 'brave', providerConfigs: [{ providerId: 'brave', status: 'disabled', maxResults: 5 }] },
    ]) {
      writeSettings({ webSearchSettings })
      expect(loadConfig().webSearchSettings?.execution).toBe('auto')
      expect(readPersistedExecution()).toBe('auto')
    }

    // Preserves unknown sibling fields and explicit execution choices.
    writeSettings({ webSearchSettings: { activeProviderId: 'disabled', providerConfigs: [], resultLanguage: { preferred: ['ja', 'en'] } } })
    expect(loadConfig().webSearchSettings?.execution).toBe('auto')
    expect(saveWebSearchSettings({ execution: 'provider' }).execution).toBe('provider')
    expect(saveWebSearchSettings({ providers: [{ providerId: 'brave', status: 'enabled', maxResults: 3 }] }).execution).toBe('provider')
    expect(() => saveWebSearchSettings({ execution: 'brave' as never })).toThrow('web_search_execution_invalid')
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8')).webSearchSettings)
      .toMatchObject({ execution: 'provider', resultLanguage: { preferred: ['ja', 'en'] } })

    // Preserves unrecognized execution values without rewriting, treats as host, and warns.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const execution of ['provider-then-host', { mode: 'future', options: ['private'] }, null, 42, '']) {
        writeSettings({ webSearchSettings: { activeProviderId: 'brave', providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 5 }], execution } })
        const rawBefore = readFileSync(harness.settingsPath, 'utf8')
        expect(loadConfig().webSearchSettings?.execution).toEqual(execution)
        expect(readFileSync(harness.settingsPath, 'utf8')).toBe(rawBefore)
        expect(loadWebSearchSettings()).toMatchObject({ execution: 'host', executionCompatibility: 'unrecognized' })
        saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 3 }] })
        expect(readPersistedExecution()).toEqual(execution)
        expect(saveWebSearchSettings({ execution: 'off' })).toMatchObject({ execution: 'off', executionCompatibility: 'recognized' })
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"provider-then-host"'))
    } finally { warn.mockRestore() }

    // Migrates Agent defaults once and only new Agents inherit later global changes.
    writeSettings({ agentProfiles: [{ id: 'existing', name: 'Existing' }], webSearchSettings: { activeProviderId: 'brave', providerConfigs: [{ providerId: 'brave', status: 'enabled' }] } })
    const profiles = loadAgentProfiles()
    expect(profiles[0].webSearchExecution).toBe('host')
    saveWebSearchSettings({ execution: 'provider' })
    expect(loadAgentProfiles()[0].webSearchExecution).toBe('host')
    const created = { ...profiles[0], id: 'created', webSearchExecution: undefined }
    expect(saveAgentProfiles([...profiles, created]).find((profile) => profile.id === 'created')?.webSearchExecution).toBe('provider')
    saveWebSearchSettings({ execution: 'off' })
    expect(loadAgentProfiles().map((profile) => profile.webSearchExecution)).toEqual(['host', 'provider'])

    // Retains provider extensions through migration and edits without restoring stripped API keys.
    writeSettings({
      webSearchSettings: {
        activeProviderId: 'brave',
        providerConfigs: [
          { providerId: 'brave', status: 'enabled', apiKey: 'legacy-key', maxResults: 5, resultLanguage: 'ja', audit: { futureRetention: 'short' } },
          { providerId: 'future-search', apiKey: 'unknown-key', futureOptions: { include: true } },
        ],
      },
    })
    loadWebSearchSettings()
    const readProviders = () => (JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as { webSearchSettings: { providerConfigs: Record<string, unknown>[] } }).webSearchSettings.providerConfigs
    expect(readProviders()).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'brave', resultLanguage: 'ja', audit: expect.objectContaining({ futureRetention: 'short' }) }),
      { providerId: 'future-search', futureOptions: { include: true } },
    ]))
    saveWebSearchSettings({ providers: [{ providerId: 'brave', maxResults: 3, clearApiKey: true }] })
    expect(readProviders().find((provider) => provider.providerId === 'brave')).toMatchObject({ maxResults: 3, resultLanguage: 'ja', audit: { futureRetention: 'short' } })
    expect(readFileSync(harness.settingsPath, 'utf8')).not.toContain('apiKey')
    expect(loadWebSearchSettings().providers.find((provider) => provider.providerId === 'brave')?.hasApiKey).toBe(false)
  })

  it('allows DeepSeek Search to reuse an official DeepSeek channel key while isolating custom relay keys', async () => {
    updateConfig({
      providers: {
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          apiKeys: [{ id: 'ds-main', name: 'Main', apiKey: 'ds-official-channel-key', enabled: true }],
        },
      },
    })
    expect(loadWebSearchSettings().providers.find((provider) => provider.providerId === 'deepseek')).toMatchObject({
      providerId: 'deepseek', hasApiKey: true, hasDedicatedApiKey: false, reusesChannelApiKey: true, endpoint: 'https://api.deepseek.com/v1/tools/search',
    })

    saveWebSearchSettings({
      activeProviderId: 'deepseek', execution: 'host',
      providers: [{ providerId: 'deepseek', status: 'enabled', maxResults: 5 }],
    })
    const fakeFetch = vi.fn(async () => new Response(JSON.stringify({
      results: [{ title: 'DeepSeek Docs', url: 'https://api-docs.deepseek.com', snippet: 'Official docs' }],
    })))
    vi.stubGlobal('fetch', fakeFetch)
    try {
      expect(await testWebSearchConnection({ providerId: 'deepseek' })).toMatchObject({ providerId: 'deepseek', category: 'ok', resultCount: 1 })
      expect(fakeFetch).toHaveBeenCalledWith(
        'https://api.deepseek.com/v1/tools/search',
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer ds-official-channel-key' }) }),
      )
    } finally { vi.unstubAllGlobals() }

    updateConfig({
      providers: {
        deepseek: {
          baseUrl: 'https://relay.example.com/v1',
          apiKeys: [{ id: 'ds-relay', name: 'Relay', apiKey: 'ds-relay-key', enabled: true }],
        },
      },
    })
    const isolated = loadWebSearchSettings().providers.find((provider) => provider.providerId === 'deepseek')
    expect(isolated).toMatchObject({ providerId: 'deepseek', hasApiKey: false })
    expect(isolated?.reusesChannelApiKey).toBeUndefined()
  })
})

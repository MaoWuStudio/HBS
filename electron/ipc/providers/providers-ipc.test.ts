// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SERVICE_CONNECTION_CHANNELS, type ServiceCredentialPrompt } from '@shared/contracts/serviceConnections'
import { GOOGLE_BILLING_CHANNEL } from '@shared/providers/googleBilling'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { OPENAI_BILLING_CHANNEL } from '@shared/providers/openaiBilling'
import { OPENAI_BILLING_WEB_CHANNEL } from '@shared/providers/openaiBillingWeb'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import { PROVIDER_MODEL_CATALOG_CHANNELS } from '@shared/providers/providerModelCatalog'
import { PROVIDER_QUOTA_CHANGED_CHANNEL, PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL, PROVIDER_QUOTA_READ_CHANNEL } from '@shared/providers/providerQuota'
import { PROVIDER_RATE_LIMIT_CHANNELS } from '@shared/providers/providerRateLimits'
import type { ApiProviderConfig } from '../../services/config/config-store'
import type { ProviderOAuthId } from '../../services/providers/auth/provider-oauth'
import {
  DEFAULT_MAINTAINED_MODEL_CATALOG_URL,
  MaintainedModelCatalogClient,
  parseMaintainedModelCatalog,
  type MaintainedModelCatalog,
} from '../../services/providers/catalog/maintained-model-catalog'

const host = vi.hoisted(() => ({
  root: '',
  storageOverride: null as string | null,
  configMode: 'real' as 'real' | 'catalog' | 'quota',
  trustOverride: null as ((...args: unknown[]) => unknown) | null,
  quit: undefined as (() => void) | undefined,
  cli: {
    detectAll: vi.fn(async () => [{ id: 'codex', installed: true }]),
    detectOne: vi.fn(async (id: string) => ({ id, installed: true })),
  },
  catalog: {
    fetch: vi.fn(),
    save: vi.fn(),
    detect: vi.fn(),
    capabilities: vi.fn(),
    write: vi.fn(),
    listOAuthCredentials: vi.fn((..._args: unknown[]) => []),
    providers: {} as Record<string, ApiProviderConfig>,
    maintained: null as MaintainedModelCatalog | null,
  },
  quota: {
    read: vi.fn(),
    recover: vi.fn(),
    stop: vi.fn(),
    google: vi.fn(),
    openai: vi.fn(),
    openaiWeb: vi.fn(),
    afterWrites: vi.fn(),
    changed: () => {},
    quotaChanged: (_provider: string) => {},
  },
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: {
      getPath: () => path.join(host.root, 'user-data'),
      getAppPath: () => path.join(host.root, 'app'),
      once: (_event: string, listener: () => void) => { host.quit = listener },
    },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../runtime/host-pinned-app-trust', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/host-pinned-app-trust')>()
  return {
    ...actual,
    assertHostPinnedMainFrame: (...args: Parameters<typeof actual.assertHostPinnedMainFrame>) =>
      host.trustOverride ? host.trustOverride(...args) : actual.assertHostPinnedMainFrame(...args),
  }
})

vi.mock('../../services/persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => host.storageOverride ?? actual.resolveAppStorageBaseDir(),
  }
})

vi.mock('../../services/config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/config/config-store')>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) =>
      host.configMode === 'catalog' ? ({ providers: host.catalog.providers } as ReturnType<typeof actual.loadConfig>) : actual.loadConfig(...args),
    saveConfigOrThrow: (...args: Parameters<typeof actual.saveConfigOrThrow>) =>
      host.configMode === 'catalog' ? host.catalog.save(...args) : actual.saveConfigOrThrow(...args),
    updateConfig: (...args: Parameters<typeof actual.updateConfig>) =>
      host.configMode === 'catalog' ? undefined : actual.updateConfig(...args),
    getProviderApiKeyEntries: (config: ApiProviderConfig) =>
      host.configMode === 'catalog'
        ? (config.apiKeys ?? (config.apiKey ? [{ id: 'legacy', name: 'default', apiKey: config.apiKey }] : []))
        : actual.getProviderApiKeyEntries(config),
    withConfigAfterPendingWrites: (...args: Parameters<typeof actual.withConfigAfterPendingWrites>) =>
      host.configMode === 'quota' ? host.quota.afterWrites(...args) : actual.withConfigAfterPendingWrites(...args),
    registerRuntimeConfigurationListener: (...args: Parameters<typeof actual.registerRuntimeConfigurationListener>) =>
      host.configMode === 'quota' ? (() => {}) : actual.registerRuntimeConfigurationListener(...args),
  }
})

vi.mock('../../services/providers/cli/cli-detector', () => ({
  CliDetector: class {
    detectAll = host.cli.detectAll
    detectOne = host.cli.detectOne
  },
}))

vi.mock('../../services/providers/catalog/model-fetcher', async (original) => {
  const { ModelFetcher } = await original<typeof import('../../services/providers/catalog/model-fetcher')>()
  return {
    ModelFetcher: class extends ModelFetcher {
      override fetchProviderCatalog = host.catalog.fetch
      override fetchAll = async () => ({})
    },
  }
})

vi.mock('../../services/providers/catalog/provider-model-catalog-storage', () => ({
  FileProviderModelCatalogStorage: class {
    read = () => null
    write = host.catalog.write
  },
}))

vi.mock('../../services/providers/adapters/provider-adapter-registry', () => ({
  providerAdapterEvidenceScope: () => undefined,
  readInstalledProviderAdapterProtocolSync: () => undefined,
}))

vi.mock('../../services/providers/capabilities/main-context-capability-registry', () => ({
  bindOfficialCatalogEndpoint: vi.fn(),
  replaceMainContextCapabilitySnapshot: host.catalog.capabilities,
  resolveMainModelVersion: () => undefined,
}))

vi.mock('../../services/providers/cli/cli-detection-coordinator', () => ({
  sharedCliDetectionCoordinator: {
    detectAll: host.catalog.detect,
    detectOne: host.cli.detectOne,
  },
}))

vi.mock('../../services/providers/catalog/main-maintained-model-catalog', () => ({
  getMainMaintainedModelCatalog: () => host.catalog.maintained,
  refreshMainMaintainedModelCatalogInBackground: () => {},
}))

vi.mock('../../services/providers/auth/provider-auth-store', async (original) => {
  const actual = await original<typeof import('../../services/providers/auth/provider-auth-store')>()
  return {
    ...actual,
    listProviderOAuthCredentials: (...args: Parameters<typeof actual.listProviderOAuthCredentials>) =>
      host.configMode === 'catalog' ? host.catalog.listOAuthCredentials(...args) : actual.listProviderOAuthCredentials(...args),
  }
})

vi.mock('../../services/providers/usage/provider-quota-service', () => ({
  ProviderQuotaService: class {
    read = host.quota.read
    refreshClaude = host.quota.recover
    stop = host.quota.stop
    subscribe(listener: (provider: string) => void) { host.quota.quotaChanged = listener; return () => {} }
  },
}))

vi.mock('../../services/providers/usage/google-billing-service', () => ({
  GoogleBillingService: class {
    constructor(options: { onChanged: () => void }) { host.quota.changed = options.onChanged }
    command = host.quota.google
    initialize = async () => {}
    stop = () => {}
  },
}))

vi.mock('../../services/providers/usage/openai-billing-service', () => ({
  OpenAIBillingService: class { command = host.quota.openai },
}))

vi.mock('../../services/providers/usage/openai-billing-web-service', () => ({
  OpenAIBillingWebService: class {
    command = host.quota.openaiWeb
    stop = () => {}
  },
}))

vi.mock('../../services/extensions/extension-manager-instance', () => ({
  getExtensionManager: () => ({ resolveMcpAsset: () => undefined, listMcpAssets: async () => ({ assets: [], errors: [] }) }),
}))

import { closeDatabase } from '../../services/persistence/database/app-database'
import { readWebSearchApiKey } from '../../services/config/config-store'
import { currentServiceConfigurationService, type ServiceConfigurationContext } from '../../services/config/service-configuration'
import { providerAuthStoreTestHooks } from '../../services/providers/auth/provider-auth-store'
import { buildProviderModelSources } from '../../services/providers/catalog/provider-model-catalog-sources'
import { responseRateObserver } from '../../services/providers/usage/provider-rate-observations'
import { registerCliHandlers } from './cli-handler'
import { registerModelHandlers } from './model-handler'
import { registerProviderQuotaHandlers } from './provider-quota-handler'
import { registerServiceConfigurationHandlers } from './service-configuration-handler'

describe('CLI IPC independent capability boundary', () => {
  const trustMock = vi.fn()

  beforeEach(() => {
    electronHarness.resetIpcState()
    trustMock.mockReset()
    host.trustOverride = trustMock
    host.catalog.detect.mockReset().mockResolvedValue([{ id: 'codex', installed: true }])
    host.cli.detectAll.mockClear()
    host.cli.detectOne.mockClear()
  })

  afterEach(() => { host.trustOverride = null })

  it('restores Host-pinned detection and rejects renderer-invented CLI identifiers', async () => {
    const windowGetter = vi.fn(() => null)
    const location = { kind: 'development-origin', origin: 'http://127.0.0.1:5173' } as const
    registerCliHandlers(windowGetter, location)
    const event = { sender: 'renderer' }

    await expect(electronHarness.ipcHandlers.get('cli:detect')!(event)).resolves.toEqual([{ id: 'codex', installed: true }])
    await expect(electronHarness.ipcHandlers.get('cli:detect-one')!(event, 'codex')).resolves.toMatchObject({ id: 'codex' })
    expect(trustMock).toHaveBeenCalledWith(event, windowGetter, location)

    await expect(electronHarness.ipcHandlers.get('cli:detect-one')!({}, 'powershell')).rejects.toThrow('cli_id_invalid')
    await expect(electronHarness.ipcHandlers.get('cli:login')!({}, 'powershell')).rejects.toThrow('cli_id_invalid')
  })
})

describe('Host model catalog source resolution', () => {
  const credentials = (provider: ProviderOAuthId, credentialId: string) => ({
    provider, credentialId, access: 'secret-access-' + credentialId, refresh: 'secret-refresh', expires: 9e12,
  })
  function auth() {
    const stored = [credentials('openai-codex', 'login-1'), credentials('openai-codex', 'login-2')]
    const authenticatedFetch = vi.fn<typeof fetch>()
    return {
      getCredentials: vi.fn((provider: ProviderOAuthId, id?: string) => ({ ...stored.find((item) => item.credentialId === (id ?? 'login-1'))!, provider })),
      listCredentials: vi.fn((provider: ProviderOAuthId) => stored.map((item) => ({ ...item, provider }))),
      createOpenAICodexOAuthFetch: vi.fn(() => authenticatedFetch),
      createXaiOAuthFetch: vi.fn(() => authenticatedFetch),
    }
  }

  it('keeps unroutable stored and draft credentials out of discovery while retaining a routed sibling', () => {
    const scoped = { id: 'scoped', name: 'Scoped', apiKey: 'scoped-key', baseUrl: 'https://chosen.example/v1' }
    const config = { apiKeys: [{ id: 'unbound', name: 'Unbound', apiKey: 'unbound-key' }, scoped] }
    const [unbound, routed] = buildProviderModelSources('my-relay', config)
    expect(unbound).toMatchObject({ error: 'provider_endpoint_invalid' })
    expect(unbound.config).not.toHaveProperty('apiKey')
    expect(routed.config).toMatchObject({ baseUrl: scoped.baseUrl, apiKey: scoped.apiKey })
    for (const draft of [{ keyId: 'unbound' }, { keyId: 'scoped', baseUrl: '' }, { apiKey: 'new-key', baseUrl: '  ' }]) {
      const [source] = buildProviderModelSources('my-relay', config, draft)
      expect(source.error).toBe('provider_endpoint_invalid')
      expect(source.config).not.toHaveProperty('apiKey')
    }
    expect(buildProviderModelSources('my-relay', config, { keyId: scoped.id })[0].config.baseUrl).toBe(scoped.baseUrl)
  })

  it('pins local generation catalog keys and drafts to the saved loopback service path', () => {
    const baseUrl = 'http://127.0.0.1:9090/model-a/v1'
    const config = {
      baseUrl, localRuntime: { engine: 'generation', generationProtocol: 'openai', startup: 'connect' } as const,
      apiKeys: [
        { id: 'ok', apiKey: 'local-key', name: 'local' },
        { id: 'elsewhere', apiKey: 'remote-key', name: 'remote', baseUrl: 'https://remote.invalid/v1' },
        { id: 'other', apiKey: 'other-key', name: 'other', baseUrl: 'http://127.0.0.1:9090/model-b/v1' },
      ],
    }
    const sources = buildProviderModelSources('local-9090', config)
    expect(sources[0].config).toMatchObject({ baseUrl, apiKey: 'local-key' })
    for (const entry of sources.slice(1)) {
      expect(entry.error).toBe('provider_endpoint_invalid')
      expect(entry.config.apiKey).toBeUndefined()
    }
    for (const draft of [{ keyId: 'elsewhere', baseUrl }, { keyId: 'other' }, { apiKey: 'x', baseUrl: 'https://remote.invalid/' }]) {
      const [entry] = buildProviderModelSources('local-9090', config, draft)
      expect(entry.error).toBe('provider_endpoint_invalid')
      expect(entry.config.apiKey).toBeUndefined()
    }
  })

  it('enumerates enabled keys and OAuth accounts without mutating selection and respects explicit empty allowlists', () => {
    const config = {
      authType: 'api_key' as const, activeApiKeyId: 'b',
      apiKeys: [{ id: 'a', name: 'A', apiKey: 'key-a' }, { id: 'b', name: 'B', apiKey: 'key-b', enabled: true }, { id: 'c', name: 'C', apiKey: 'key-c', enabled: false }],
      baseUrl: 'https://gateway.test/v1',
    }
    const before = structuredClone(config)
    expect(buildProviderModelSources('xai', config, undefined, auth()).map((source) => source.config)).toEqual([
      { includeModalities: true, apiKey: 'key-b', credentialIdentity: 'b', baseUrl: config.baseUrl },
      { includeModalities: true, apiKey: 'key-a', credentialIdentity: 'a', baseUrl: config.baseUrl },
    ])
    expect(config).toEqual(before)

    for (const authType of ['api_key', 'oauth'] as const) {
      const sources = buildProviderModelSources('xai', { authType, apiKey: 'key', modelAllowlist: [], modelAllowlistMode: 'explicit' }, undefined, auth())
      expect(sources.length).toBeGreaterThan(0)
      expect(sources.every((source) => source.modelAllowlistMode === 'explicit' && source.modelAllowlist?.length === 0)).toBe(true)
    }

    const resolver = auth()
    const oauthResult = buildProviderModelSources('openai-codex', { authType: 'oauth', apiKey: 'stale' }, undefined, resolver)
    expect(oauthResult.map((source) => source.config.credentialIdentity)).toEqual(['login-1', 'login-2'])
    expect(oauthResult.every((source) => source.config.oauthConfigured && !source.config.apiKey)).toBe(true)
    expect(oauthResult[0].config.clientVersion).toBeUndefined()
    expect(resolver.createOpenAICodexOAuthFetch.mock.calls).toEqual([[{ credentialId: 'login-1' }], [{ credentialId: 'login-2' }]])

    const oauthMeta = { authType: 'oauth' as const, activeOAuthCredentialId: 'login-1', oauthAccounts: [{ id: 'login-1', name: 'one', enabled: false }, { id: 'login-2', name: 'two', enabled: true }] }
    const metaResolver = auth()
    expect(buildProviderModelSources('xai', oauthMeta, undefined, metaResolver).map((source) => source.config.credentialIdentity)).toEqual(['login-2'])
    expect(metaResolver.createXaiOAuthFetch).toHaveBeenCalledWith({ credentialId: 'login-2' })
    expect(buildProviderModelSources('xai', { ...oauthMeta, oauthAccounts: [] }, undefined, metaResolver)).toEqual([])
    expect(oauthMeta.activeOAuthCredentialId).toBe('login-1')
  })

  it('handles keyless local services, enabled local keys, draft previews, and endpoint-scoped context overrides', () => {
    const resolver = auth()
    const localConfig = {
      authType: 'api_key' as const, baseUrl: 'http://localhost:11434/v1', apiKeys: [],
      modelAllowlist: ['llama3.2:latest'], modelAllowlistMode: 'explicit' as const, defaultModel: 'llama3.2:latest',
    }
    expect(buildProviderModelSources('local-11434', localConfig, undefined, resolver)).toEqual([{
      config: { includeModalities: true, keyless: true, baseUrl: localConfig.baseUrl },
      modelAllowlist: localConfig.modelAllowlist, modelAllowlistMode: 'explicit', defaultModel: localConfig.defaultModel,
    }])
    expect(buildProviderModelSources('remote-relay', { ...localConfig, baseUrl: 'https://relay.example/v1' }, undefined, resolver)).toEqual([])
    expect(buildProviderModelSources('anthropic', localConfig, undefined, resolver)).toEqual([])
    expect(buildProviderModelSources('local-11434', { ...localConfig, authType: 'oauth' }, undefined, resolver)).toEqual([])
    expect(resolver.listCredentials).not.toHaveBeenCalled()

    const localKeys = { baseUrl: 'http://127.0.0.1:1234/v1', apiKeys: [{ id: 'a', name: 'A', apiKey: 'local-key-a' }, { id: 'b', name: 'B', apiKey: 'local-key-b', enabled: false }] }
    expect(buildProviderModelSources('local-1234', localKeys, undefined, auth()).map((source) => source.config)).toEqual([
      { includeModalities: true, baseUrl: localKeys.baseUrl, apiKey: 'local-key-a', credentialIdentity: 'a' },
    ])
    const paused = { ...localKeys, apiKeys: localKeys.apiKeys.map((key) => ({ ...key, enabled: false })) }
    expect(buildProviderModelSources('local-1234', paused, undefined, auth())[0].config).toEqual({ includeModalities: true, baseUrl: localKeys.baseUrl, keyless: true })
    expect(buildProviderModelSources('local-1234', paused, { keyId: 'b' }, auth())[0].config).toEqual({ includeModalities: true, baseUrl: localKeys.baseUrl, apiKey: 'local-key-b', credentialIdentity: 'b' })
    expect(buildProviderModelSources('local-1234', paused, { keyId: 'missing' }, auth())[0]).toMatchObject({ error: 'API key is unavailable.', config: { credentialIdentity: 'missing' } })

    expect(buildProviderModelSources('custom', { authType: 'api_key', apiKeys: [] }, { baseUrl: 'http://localhost:1234/v1' }, auth())[0].config)
      .toEqual({ includeModalities: true, baseUrl: 'http://localhost:1234/v1', keyless: true })
    expect(buildProviderModelSources('custom', { authType: 'api_key', apiKeys: [] }, { baseUrl: 'https://remote.test/v1' }, auth())).toEqual([])

    const draftBase = { authType: 'oauth' as const, baseUrl: 'https://saved.test/v1', apiKeys: [{ id: 'one', name: 'one', apiKey: 'stored-key', enabled: false }] }
    const draftResolver = auth()
    expect(buildProviderModelSources('xai', draftBase, { apiKey: 'draft-key', baseUrl: 'https://draft.test/v1' }, draftResolver)[0].config)
      .toEqual({ includeModalities: true, apiKey: 'draft-key', baseUrl: 'https://draft.test/v1' })
    expect(buildProviderModelSources('xai', draftBase, { keyId: 'one' }, draftResolver)[0].config.apiKey).toBe('stored-key')
    expect(buildProviderModelSources('xai', draftBase, { apiKey: '' }, draftResolver)[0].config.apiKey).toBe('')
    expect(draftResolver.listCredentials).not.toHaveBeenCalled()
    expect(buildProviderModelSources('xai', { authType: 'oauth', oauthAccounts: [] }, { oauthCredentialId: 'login-2' }, draftResolver)[0].config.credentialIdentity).toBe('login-2')
    draftResolver.getCredentials.mockReturnValueOnce(null as never)
    expect(buildProviderModelSources('xai', { authType: 'oauth' }, { oauthCredentialId: 'missing' }, draftResolver)[0]).toMatchObject({
      error: expect.stringContaining('unavailable'), config: { credentialIdentity: 'missing' },
    })

    const savedUrl = 'https://saved.test/v1'
    const withOverrides = { apiKey: 'configured', baseUrl: savedUrl, contextWindowOverridesByEndpoint: { [fingerprintProviderEndpoint(savedUrl)]: { 'small-model': 8000 } } }
    expect(buildProviderModelSources('openai', withOverrides, undefined, auth())[0].config.contextWindowOverrides).toEqual({ 'small-model': 8000 })
    expect(buildProviderModelSources('openai', withOverrides, { baseUrl: 'https://draft.test/v1' }, auth())[0].config).not.toHaveProperty('contextWindowOverrides')
  })
})

describe('model catalog IPC boundaries', () => {
  const trustMock = vi.fn()
  const model = (id: string) => ({ id, displayName: id, provider: 'openai', supportsThinking: false })
  const invoke = (name: string, input?: unknown) => electronHarness.ipcHandlers.get(name)!({}, input)
  const vertexProvider = 'google-vertex'
  const vertexModel = { ...model('google/gemini-fixture'), provider: 'google' }
  let dispose: () => void

  beforeEach(() => {
    host.configMode = 'catalog'
    host.storageOverride = '.tmp/test-artifacts/catalog-handler'
    host.trustOverride = trustMock
    electronHarness.resetIpcState()
    trustMock.mockReset()
    host.catalog.fetch.mockReset()
    host.catalog.save.mockReset().mockImplementation(config => { host.catalog.providers = config.providers })
    host.catalog.detect.mockReset()
    host.catalog.capabilities.mockReset()
    host.catalog.write.mockReset()
    host.catalog.listOAuthCredentials.mockReset().mockReturnValue([])
    host.catalog.maintained = null
    host.catalog.providers = { openai: { apiKey: 'saved-key', baseUrl: 'https://saved.test/v1', modelAllowlist: ['retained'] } }
    host.catalog.fetch.mockResolvedValue([model('saved')])
    host.catalog.detect.mockResolvedValue([])
    host.quit = () => {}
    dispose = registerModelHandlers(() => null, { kind: 'development-origin', origin: 'http://localhost:5173' })
  })

  afterEach(() => {
    dispose()
    host.configMode = 'real'
    host.storageOverride = null
    host.trustOverride = null
  })

  afterAll(async () => {
    await closeDatabase()
    await rm(path.resolve('.tmp/test-artifacts/catalog-handler'), { recursive: true, force: true })
  })

  it('supplements a short official saved list after discovery and never writes for a draft or a later manual removal', async () => {
    const ids = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']
    host.catalog.providers = { openai: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: ['gpt-6-luna'] } }
    host.catalog.fetch.mockResolvedValue(ids.map(model))
    const read = (draft?: { apiKey: string }) => invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true, draft })
    await read({ apiKey: 'preview' })
    expect(host.catalog.save).not.toHaveBeenCalled()
    const merged = ['gpt-6-luna', ...ids.slice(0, 3)]
    expect(await read()).toMatchObject({ enabledModelIds: merged })
    expect(host.catalog.save).toHaveBeenCalledWith(expect.anything(), { id: 'openai', persistApiKeys: false })
    expect(host.catalog.providers.openai?.modelAllowlist).toEqual(merged)
    host.catalog.providers.openai!.modelAllowlist = ['gpt-6-luna']
    dispose()
    electronHarness.resetIpcState()
    dispose = registerModelHandlers(() => null, { kind: 'development-origin', origin: 'http://localhost:5173' })
    expect(await read()).toMatchObject({ enabledModelIds: ['gpt-6-luna'] })
    expect(host.catalog.save).toHaveBeenCalledOnce()
    expect(host.catalog.providers.openai?.modelAllowlist).toEqual(['gpt-6-luna'])
  })

  function vertexRefreshFixture() {
    const baseUrl = googleVertexBaseUrl('catalog-fixture')
    let complete!: (response: Response) => void
    const response = new Promise<Response>((resolve) => { complete = resolve })
    const transport = vi.fn<typeof fetch>().mockReturnValue(response)
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({ [vertexProvider]: { models: { 'gemini-existing': { limit: { context: 32_000 } } } } }),
      { sourceUrl: DEFAULT_MAINTAINED_MODEL_CATALOG_URL, loadedAt: 1, etag: '"cached"' })
    host.catalog.maintained = new MaintainedModelCatalogClient({
      fetchImpl: transport, now: () => 2, onError: vi.fn(),
      storage: { load: () => ({ snapshot, validatedAt: 1 }), save: vi.fn() },
    })
    host.catalog.providers = { [vertexProvider]: { apiKey: 'fixture-key', baseUrl } }
    host.catalog.fetch.mockResolvedValue([vertexModel])
    const sent = vi.fn()
    dispose()
    dispose = registerModelHandlers(() => ({ isDestroyed: () => false, webContents: { send: sent } }) as unknown as BrowserWindow,
      { kind: 'development-origin', origin: 'http://localhost:5173' })
    return { baseUrl, transport, sent, complete }
  }

  function updatedVertexMetadata() {
    return Response.json({ [vertexProvider]: { models: { 'gemini-fixture': { limit: { context: 128_000 } } } } })
  }

  it('reads saved channel information without starting model discovery or revalidation', async () => {
    const { transport } = vertexRefreshFixture()
    const read = (extra = {}) => invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, {
      provider: vertexProvider, cachedOnly: true, ...extra,
    })
    expect(await read()).toMatchObject({ provider: vertexProvider })
    await expect(read({ force: true })).rejects.toThrow('saved-only')
    await expect(read({ draft: {} })).rejects.toThrow('saved-only')
    await expect(read({ cachedOnly: 'true' })).rejects.toThrow('catalog read')
    expect(host.catalog.fetch).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
  })

  it('revalidates fresh Vertex capacity metadata and publishes it after model discovery', async () => {
    const { transport, sent, complete } = vertexRefreshFixture()
    expect(transport).not.toHaveBeenCalled()
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: vertexProvider, force: true })).toMatchObject({
      status: 'ready',
      models: expect.arrayContaining([expect.objectContaining({ ...vertexModel, contextWindowStatus: 'unknown' }), expect.objectContaining({ catalogSource: 'official_reference' })]),
    })
    expect(transport).toHaveBeenCalledExactlyOnceWith(DEFAULT_MAINTAINED_MODEL_CATALOG_URL, {
      headers: { Accept: 'application/json', 'If-None-Match': '"cached"' }, signal: expect.any(AbortSignal),
    })
    complete(updatedVertexMetadata())
    const enriched = { ...vertexModel, contextWindow: 121_600, contextWindowSource: 'maintained_catalog' }
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith(PROVIDER_MODEL_CATALOG_CHANNELS.changed,
      expect.objectContaining({ provider: vertexProvider, status: 'ready', models: expect.arrayContaining([expect.objectContaining(enriched)]) })))
    expect(await invoke('models:fetch-all')).toMatchObject({ 'api:google-vertex': expect.arrayContaining([expect.objectContaining(enriched)]) })
    expect(host.catalog.fetch).toHaveBeenCalledOnce()
    expect(host.catalog.write).toHaveBeenCalledOnce()
  })

  it.each([true, false])('projects a Vertex draft when public refresh success is %s', async (publicRefreshSucceeded) => {
    const { baseUrl, transport, sent, complete } = vertexRefreshFixture()
    const pending = invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: vertexProvider, force: true, draft: { baseUrl, apiKey: 'fixture-draft-key' } })
    await vi.waitFor(() => expect(host.catalog.fetch).toHaveBeenCalledOnce())
    expect(transport).toHaveBeenCalledOnce()
    complete(publicRefreshSucceeded ? updatedVertexMetadata() : new Response(null, { status: 503 }))
    const capacity = publicRefreshSucceeded ? { contextWindowStatus: 'known', contextWindow: 121_600 } : { contextWindowStatus: 'unknown' }
    expect(await pending).toMatchObject({
      draft: true, status: 'ready',
      models: expect.arrayContaining([expect.objectContaining({ ...vertexModel, ...capacity }), expect.objectContaining({ catalogSource: 'official_reference' })]),
    })
    expect(host.catalog.write).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
  })

  it('keeps discovery alive when quitting is cancelled and aborts it on committed shutdown', async () => {
    let signal: AbortSignal | undefined
    host.catalog.fetch.mockImplementation(async (_provider, config) => new Promise((_resolve, reject) => {
      signal = config.request.signal
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    }))
    const pending = invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true })
    await vi.waitFor(() => expect(signal).toBeDefined())
    host.quit?.()
    expect(signal!.aborted).toBe(false)
    dispose()
    await pending
    expect(signal!.aborted).toBe(true)
  })

  it('keeps global reads and healthy-channel completion available during a stalled forced refresh', async () => {
    const sent = vi.fn()
    dispose()
    dispose = registerModelHandlers(() => ({ isDestroyed: () => false, webContents: { send: sent } }) as unknown as BrowserWindow,
      { kind: 'development-origin', origin: 'http://localhost:5173' })
    host.catalog.providers = { slow: { apiKey: 'fixture-slow', baseUrl: 'https://slow.example/v1' }, healthy: { apiKey: 'fixture-healthy', baseUrl: 'https://healthy.example/v1' } }
    let release!: (models: unknown[]) => void
    host.catalog.fetch.mockImplementation(async (provider: string) => provider === 'slow' ? await new Promise<unknown[]>((resolve) => { release = resolve }) : [model('healthy-model')])
    await invoke('models:fetch-all', { force: true })
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith(PROVIDER_MODEL_CATALOG_CHANNELS.changed,
      expect.objectContaining({ provider: 'healthy', status: 'ready', models: [expect.objectContaining({ id: 'healthy-model' })] })))
    expect(await invoke('models:fetch-all')).toMatchObject({ 'api:healthy': [expect.objectContaining({ id: 'healthy-model' })] })
    release([model('slow-model')])
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith(PROVIDER_MODEL_CATALOG_CHANNELS.changed, expect.objectContaining({ provider: 'slow', status: 'ready' })))
  })

  it('refreshes and tests an unkeyed local service and isolates draft previews from saved state', async () => {
    host.catalog.providers = { 'local-1234': { authType: 'api_key', baseUrl: 'http://127.0.0.1:1234/v1', apiKeys: [], modelAllowlist: ['llama3.2'], modelAllowlistMode: 'explicit', defaultModel: 'llama3.2' } }
    const local = { ...model('llama3.2'), provider: 'local-1234' }
    host.catalog.fetch.mockResolvedValue([local])
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'local-1234', force: true })).toMatchObject({ status: 'ready', models: [local], enabledModelIds: ['llama3.2'] })
    expect(host.catalog.fetch).toHaveBeenLastCalledWith('local-1234', { includeModalities: true, keyless: true, baseUrl: 'http://127.0.0.1:1234/v1', request: { signal: expect.any(AbortSignal) } })
    expect(await invoke('models:fetch-all')).toMatchObject({ 'api:local-1234': [local] })
    const configBefore = structuredClone(host.catalog.providers)
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'local-1234' })).toMatchObject({ success: true })
    expect(host.catalog.providers).toEqual(configBefore)

    host.catalog.write.mockClear()
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'new-local', draft: { baseUrl: 'http://localhost:11434/v1' } })).toMatchObject({ draft: true, models: [local] })
    expect(host.catalog.write).not.toHaveBeenCalled()

    host.catalog.providers = { openai: { apiKey: 'saved-key', baseUrl: 'https://saved.test/v1', modelAllowlist: ['retained'] } }
    host.catalog.fetch.mockResolvedValue([model('saved')])
    await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true })
    host.catalog.write.mockClear()
    host.catalog.capabilities.mockClear()
    host.catalog.fetch.mockResolvedValue([model('draft')])
    const draft = { baseUrl: 'https://draft.test/v1', apiKey: 'draft-key' }
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', draft })).toMatchObject({ draft: true, models: [model('draft')] })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft })).toMatchObject({ success: true })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai' })).toMatchObject({ models: [model('saved')] })
    expect(host.catalog.write).not.toHaveBeenCalled()
    expect(host.catalog.capabilities).not.toHaveBeenCalled()
  })

  it('uses the saved owner for fetch-all without waiting for a hung CLI probe and checks sender trust/inputs', async () => {
    for (const invalid of [null, {}, { provider: '' }, { provider: 'openai', force: 'yes' }, { provider: 'openai', draft: { apiKey: 1 } }]) {
      await expect(invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, invalid)).rejects.toThrow()
    }
    expect(host.catalog.fetch).not.toHaveBeenCalled()

    await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true })
    host.catalog.detect.mockImplementation(() => new Promise(() => {}))
    expect(await invoke('models:fetch-all')).toMatchObject({
      'api:openai': [model('saved'), { id: 'retained', catalogDefaultEnabled: true }],
      openai: [model('saved'), { id: 'retained', catalogDefaultEnabled: true }],
    })
    expect(host.catalog.fetch).toHaveBeenCalledOnce()

    trustMock.mockImplementation(() => { throw new Error('untrusted') })
    for (const channel of [PROVIDER_MODEL_CATALOG_CHANNELS.read, PROVIDER_MODEL_CATALOG_CHANNELS.test, 'models:fetch-all']) {
      await expect(invoke(channel, { provider: 'openai' })).rejects.toThrow('untrusted')
    }
  })

  it('isolates damaged channels and damaged per-credential endpoints while returning healthy refreshes', async () => {
    host.catalog.providers = {
      openai: { baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT, apiKey: 'stored-key-without-a-destination' },
      xai: { authType: 'oauth' },
      malformed: { baseUrl: 'https://malformed.example/v1', apiKeys: {} as never },
      healthy: { baseUrl: 'http://localhost:11434/v1', apiKeys: [] },
    }
    host.catalog.listOAuthCredentials.mockImplementation(() => { throw new Error('private vault details') })
    host.catalog.fetch.mockResolvedValue([{ ...model('local-model'), provider: 'healthy' }])
    await invoke('models:fetch-all', { force: true })
    const snapshot = await invoke('models:fetch-all')
    expect(snapshot).toMatchObject({ 'api:healthy': [{ id: 'local-model' }] })
    expect(JSON.stringify(snapshot)).not.toMatch(/private vault details|stored-key-without-a-destination/u)
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true })).toMatchObject({ status: 'error', reason: expect.stringContaining('provider_endpoint_invalid') })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'xai', force: true })).toMatchObject({ status: 'error', reason: expect.stringContaining('provider_credential_store_unavailable') })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft: { baseUrl: 'https://different.example/v1', keyId: 'legacy' } })).toMatchObject({
      success: false, message: expect.stringContaining('provider_saved_endpoint_unavailable'),
    })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft: { baseUrl: 'https://different.example/v1', apiKey: 'explicit-draft-key' } })).toMatchObject({ success: true })

    host.catalog.fetch.mockReset()
    host.catalog.providers = {
      openai: {
        baseUrl: 'https://relay-a.example/v1',
        apiKeys: [
          { id: 'key-a', name: 'Relay A Key', apiKey: 'key-a-secret', enabled: true },
          { id: 'key-b', name: 'Relay B Key', apiKey: 'key-b-secret', baseUrl: 'https://relay-b.example/v1', enabled: true },
          { id: 'key-damaged', name: 'Damaged Key', apiKey: 'key-damaged-secret', baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT, enabled: true },
        ],
      },
    }
    host.catalog.fetch.mockImplementation(async (_provider, config) => [model(config?.baseUrl?.includes('relay-b') ? 'model-relay-b' : 'model-relay-a')])
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { provider: 'openai', force: true })).toMatchObject({
      status: 'stale', reason: expect.stringContaining('provider_endpoint_invalid'),
      models: [expect.objectContaining({ id: 'model-relay-a' }), expect.objectContaining({ id: 'model-relay-b' })],
    })
    host.catalog.fetch.mockClear()
    const preview = { provider: 'openai', cachedOnly: true,
      scopePreview: { ids: ['key-a', 'key-b'], active: 'key-b', pool: false } }
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, preview)).toMatchObject({
      draft: true, direct: false, models: [
        expect.objectContaining({ id: 'model-relay-b' }),
        expect.objectContaining({ id: 'model-relay-a', incompleteScope: true }),
      ],
    })
    expect(host.catalog.fetch).not.toHaveBeenCalled()
    await expect(invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, { ...preview, cachedOnly: false })).rejects.toThrow()
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft: { keyId: 'key-b' } })).toMatchObject({ success: true })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft: { keyId: 'key-damaged' } })).toMatchObject({ success: false, message: expect.stringContaining('provider_endpoint_invalid') })
    expect(await invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, { provider: 'openai', draft: { keyId: 'key-damaged', baseUrl: 'https://relay-other.example/v1' } })).toMatchObject({
      success: false, message: expect.stringContaining('provider_saved_endpoint_unavailable'),
    })
  })
})

describe('provider quota IPC', () => {
  const trustMock = vi.fn()
  let dispose: () => void

  beforeEach(() => {
    host.configMode = 'quota'
    host.trustOverride = trustMock
    electronHarness.resetIpcState()
    trustMock.mockReset()
    host.quota.read.mockReset()
    host.quota.recover.mockReset()
    host.quota.stop.mockReset()
    host.quota.google.mockReset()
    host.quota.openai.mockReset()
    host.quota.afterWrites.mockReset().mockImplementation((_fields, read) => read({ providers: { openai: { apiKeys: [] } } }))
    host.quota.openaiWeb.mockReset().mockResolvedValue({ keyId: 'chat', connected: false })
    host.quit = () => {}
    dispose = registerProviderQuotaHandlers(() => null, { kind: 'development-origin', origin: 'http://localhost:5173' })
  })

  afterEach(() => {
    dispose()
    host.configMode = 'real'
    host.trustOverride = null
  })

  it('keeps quotas available during a cancellable quit and stops only during committed shutdown', () => {
    host.quit?.()
    expect(host.quota.stop).not.toHaveBeenCalled()
    dispose()
    expect(host.quota.stop).toHaveBeenCalledOnce()
  })

  it('reads local rate observations, validates typed quota reads, and announces observation updates', async () => {
    const rateHandler = electronHarness.ipcHandlers.get(PROVIDER_RATE_LIMIT_CHANNELS.read)!
    responseRateObserver({ sessionId: 'one', provider: 'openai', model: 'fixture' })(new Headers({ 'x-ratelimit-limit-tokens': '200' }))
    expect(rateHandler({}, 'one')).toMatchObject({ chat: { buckets: [{ metric: 'TPM', limit: 200 }] } })
    expect(rateHandler({}, 'two')).toEqual({})
    expect(() => rateHandler({}, { sessionId: 'one' })).toThrow('invalid_rate_limit_session')
    trustMock.mockImplementationOnce(() => { throw new Error('untrusted') })
    expect(() => rateHandler({}, 'one')).toThrow('untrusted')

    const snapshot = { generatedAt: 1, channels: [] }
    host.quota.read.mockResolvedValue(snapshot)
    const event = { sender: 'main' }, readHandler = electronHarness.ipcHandlers.get(PROVIDER_QUOTA_READ_CHANNEL)!
    await expect(readHandler(event, { force: true })).resolves.toEqual(snapshot)
    expect(trustMock).toHaveBeenCalledWith(event, expect.any(Function), expect.objectContaining({ kind: 'development-origin' }))
    expect(host.quota.read).toHaveBeenCalledWith({ force: true })
    await readHandler(event, { provider: 'deepseek' })
    await readHandler(event, { mode: 'background', provider: 'google' })
    await readHandler(event, { mode: 'cached' })
    await readHandler(event, { force: null, mode: null, provider: null })
    expect(host.quota.read).toHaveBeenLastCalledWith({})
    for (const invalid of [{ mode: true }, { mode: 'fetch' }, { provider: 1 }, { provider: '' }, { provider: ' deepseek' }, { force: true, apiKey: 'renderer-supplied' }, { force: 'yes' }]) {
      expect(() => readHandler(event, invalid)).toThrow('provider_quota_input_invalid')
    }

    const send = vi.fn(), isDestroyed = vi.fn(() => false)
    dispose()
    dispose = registerProviderQuotaHandlers(() => ({ isDestroyed, webContents: { send } }) as unknown as BrowserWindow, { kind: 'development-origin', origin: 'http://localhost:5173' })
    host.quota.changed()
    expect(send).toHaveBeenCalledWith(PROVIDER_QUOTA_CHANGED_CHANNEL, 'google')
    host.quota.quotaChanged('deepseek')
    expect(send).toHaveBeenCalledWith(PROVIDER_QUOTA_CHANGED_CHANNEL, 'deepseek')
    isDestroyed.mockReturnValue(true)
    host.quota.changed()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('validates Google, Claude recovery, OpenAI billing, and web-billing commands and rechecks trust across async boundaries', async () => {
    const googleHandler = electronHarness.ipcHandlers.get(GOOGLE_BILLING_CHANNEL)!
    host.quota.google.mockResolvedValue({ connections: [], accounts: [], keys: [] })
    await googleHandler({}, { action: 'create_embedded' })
    expect(host.quota.google).toHaveBeenCalledWith({ action: 'create_embedded' })
    expect(() => googleHandler({}, { action: 'capture', connectionId: 'a', script: 'arbitrary' })).toThrow()

    host.quota.recover.mockResolvedValue({ generatedAt: 1, channels: [] })
    const recoverHandler = electronHarness.ipcHandlers.get(PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL)!
    await recoverHandler({})
    expect(host.quota.recover).toHaveBeenCalledOnce()
    expect(() => recoverHandler({}, { command: 'custom-command' })).toThrow('provider_quota_input_invalid')

    const send = vi.fn()
    dispose()
    dispose = registerProviderQuotaHandlers(() => ({ isDestroyed: () => false, webContents: { send } }) as unknown as BrowserWindow, { kind: 'development-origin', origin: 'http://localhost:5173' })
    const openaiHandler = electronHarness.ipcHandlers.get(OPENAI_BILLING_CHANNEL)!
    const settings = { keyId: 'chat', revision: 'revision', configured: false }
    host.quota.openai.mockReturnValue(settings)
    expect(await openaiHandler({}, { action: 'read', keyId: 'chat' })).toEqual(settings)
    expect(send).not.toHaveBeenCalled()
    expect(() => openaiHandler({}, { action: 'read', keyId: 'chat', script: 'arbitrary' })).toThrow('openai_billing_input_invalid')
    await openaiHandler({}, { action: 'save', keyId: 'chat', revision: 'revision', adminKey: 'synthetic-admin' })
    expect(host.quota.openai).toHaveBeenLastCalledWith({ action: 'save', keyId: 'chat', revision: 'revision', adminKey: 'synthetic-admin' }, { apiKeys: [] })
    expect(send).toHaveBeenCalledExactlyOnceWith(PROVIDER_QUOTA_CHANGED_CHANNEL, 'openai')
    await openaiHandler({}, { action: 'copy', keyId: 'chat', revision: 'revision' })
    expect(send).toHaveBeenCalledOnce()

    let completeAfterWrites!: () => void
    host.quota.afterWrites.mockImplementationOnce((_fields, observe) => new Promise<void>((resolve) => { completeAfterWrites = resolve }).then(() => observe({ providers: { openai: {} } })))
    const pendingSave = openaiHandler({}, { action: 'save', keyId: 'chat', revision: 'revision', adminKey: 'synthetic-admin' })
    trustMock.mockImplementationOnce(() => { throw new Error('untrusted') })
    completeAfterWrites()
    await expect(pendingSave).rejects.toThrow('untrusted')

    const webHandler = electronHarness.ipcHandlers.get(OPENAI_BILLING_WEB_CHANNEL)!
    expect(() => webHandler({}, { action: 'open', keyId: 'chat', revision: 'r', url: 'https://elsewhere.example' })).toThrow('openai_balance_input_invalid')
    await webHandler({}, { action: 'open', keyId: 'chat', revision: 'r' })
    expect(host.quota.openaiWeb).toHaveBeenCalledWith({ action: 'open', keyId: 'chat', revision: 'r' })
    let resolveWeb!: (value: unknown) => void
    host.quota.openaiWeb.mockImplementationOnce(() => new Promise((done) => { resolveWeb = done }))
    const pendingWeb = webHandler({}, { action: 'refresh', keyId: 'chat', revision: 'r' })
    trustMock.mockImplementation(() => { throw new Error('untrusted') })
    resolveWeb({ keyId: 'chat', observation: { amount: '198.96' } })
    await expect(pendingWeb).rejects.toThrow('untrusted')
    expect(() => webHandler({}, { action: 'read', keyId: 'chat' })).toThrow('untrusted')
  })
})

describe('service credential input through the pinned main-window IPC', () => {
  const location = { kind: 'development-origin' as const, origin: 'http://localhost:5173' }
  const fixtureKey = 'fixture-secret-not-for-chat'
  const artifactParent = path.resolve('.tmp/test-artifacts/service-credential-ipc')
  let root: string
  let window: BrowserWindow
  let activeWindow: BrowserWindow | null
  let contents: EventEmitter & {
    mainFrame: { url: string }
    getURL: () => string
    isDestroyed: () => boolean
    send: ReturnType<typeof vi.fn>
  }

  const event = () => ({ sender: contents, senderFrame: contents.mainFrame })
  const ready = (value = true) => electronHarness.ipcListeners.get(SERVICE_CONNECTION_CHANNELS.credentialReady)?.at(-1)!(event(), value)
  const reply = (input: unknown, sender = event()) => electronHarness.ipcHandlers.get(SERVICE_CONNECTION_CHANNELS.credentialReply)!(sender, input)
  const prompt = (): ServiceCredentialPrompt => contents.send.mock.calls.find((call) => call[0] === SERVICE_CONNECTION_CHANNELS.credentialPrompt)?.[1]
  const request = (signal?: AbortSignal) => currentServiceConfigurationService()!.execute(
    { action: 'credential', target: { kind: 'search', providerId: 'exa' } },
    { sessionId: 'fixture', invocationId: 'credential', signal, assertCurrent: () => {}, approve: async () => ({ approved: true }) },
  )

  function navigate(isMainFrame: boolean, isSameDocument: boolean) {
    const url = isMainFrame ? `${location.origin}/#/agent` : 'about:blank'
    contents.emit('did-start-navigation', { url, isMainFrame, isSameDocument }, url, isSameDocument, isMainFrame, 1, 1)
  }

  beforeEach(() => {
    host.configMode = 'real'
    host.storageOverride = null
    host.trustOverride = null
    mkdirSync(artifactParent, { recursive: true })
    root = mkdtempSync(path.join(artifactParent, 'run-'))
    host.root = root
    mkdirSync(path.join(root, 'app'))
    mkdirSync(path.join(root, 'user-data'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    contents = Object.assign(new EventEmitter(), {
      mainFrame: { url: location.origin },
      getURL: () => contents.mainFrame.url,
      isDestroyed: () => false,
      send: vi.fn(),
    })
    window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false }) as unknown as BrowserWindow
    activeWindow = window
    registerServiceConfigurationHandlers(() => activeWindow, location)
  })

  afterEach(async () => {
    host.quit?.()
    host.quit = undefined
    electronHarness.resetIpcState()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (path.dirname(root) !== artifactParent) throw new Error('Unexpected test artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('detaches listeners when the window is already destroyed during an input request', async () => {
    ready()
    const result = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    Object.defineProperty(window, 'webContents', { get() { throw new Error('Object has been destroyed') } })
    window.isDestroyed = () => true
    contents.isDestroyed = () => true
    contents.emit('destroyed')
    expect(await result).toMatchObject({ status: 'cancelled' })
    expect(contents.listenerCount('did-start-navigation')).toBe(0)
    expect(contents.send).not.toHaveBeenCalledWith(SERVICE_CONNECTION_CHANNELS.credentialClosed, expect.anything())
  })

  it('recovers from an empty environment source through secure input and tests native Exa with the saved credential', async () => {
    const service = currentServiceConfigurationService()!
    const context: ServiceConfigurationContext = { sessionId: 'fixture', invocationId: 'configure', assertCurrent: () => {}, approve: async () => ({ approved: true }) }
    vi.stubEnv('HBS_FIXTURE_EXA_KEY', '')
    expect(await service.execute({ action: 'credential', target: { kind: 'search', providerId: 'exa' }, environmentVariable: 'HBS_FIXTURE_EXA_KEY' }, context))
      .toMatchObject({ status: 'failed', configurationSaved: false, message: 'service_credential_source_empty' })
    expect(prompt()).toBeUndefined()
    ready()
    navigate(true, true)
    const saved = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    expect(reply({ requestId: prompt().requestId, value: fixtureKey })).toBe(true)
    expect(await saved).toMatchObject({ status: 'completed' })
    const configured = await service.execute({ action: 'search', providerId: 'exa', enabled: true, active: true, execution: 'host' }, context)
    expect(configured.status).toBe('completed')
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ results: [{ title: 'Fixture', url: 'https://example.com', highlights: ['Search result'] }] }), { headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const tested = await service.execute({ action: 'test_search' }, context)
    expect(tested).toMatchObject({ status: 'completed', verification: { status: 'completed', category: 'ok', providerId: 'exa', resultCount: 1 } })
    expect(fetchMock).toHaveBeenCalledWith('https://api.exa.ai/search', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'x-api-key': fixtureKey }) }))
    expect(JSON.stringify([await saved, configured, tested, contents.send.mock.calls])).not.toContain(fixtureKey)
  })

  it('keeps pending input across child-frame/same-document navigation and revokes it on real main-document navigation', async () => {
    ready()
    navigate(false, false)
    const first = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    navigate(false, false)
    navigate(true, true)
    expect(contents.send.mock.calls.filter((call) => call[0] === SERVICE_CONNECTION_CHANNELS.credentialClosed)).toHaveLength(0)
    expect(reply({ requestId: prompt().requestId, value: fixtureKey })).toBe(true)
    expect(await first).toMatchObject({ status: 'completed' })
    expect(readWebSearchApiKey('exa')).toBe(fixtureKey)

    contents.send.mockClear()
    const second = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    const oldId = prompt().requestId
    navigate(true, false)
    expect(await second).toMatchObject({ status: 'cancelled' })
    expect(reply({ requestId: oldId, value: fixtureKey })).toBe(false)
    expect(await request()).toMatchObject({ status: 'failed', message: 'service_credential_input_unavailable' })
    contents.send.mockClear()
    ready()
    const third = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    expect(reply({ requestId: prompt().requestId, value: fixtureKey })).toBe(true)
    expect(await third).toMatchObject({ status: 'completed' })
  })

  it.each(['abort', 'unmount', 'destroy', 'quit'] as const)('cancels a pending input on %s without saving a secret', async (reason) => {
    ready()
    const controller = new AbortController()
    const result = request(controller.signal)
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    const id = prompt().requestId
    if (reason === 'abort') controller.abort()
    else if (reason === 'unmount') ready(false)
    else if (reason === 'destroy') contents.emit('destroyed')
    else host.quit?.()
    expect(await result).toMatchObject({ status: 'cancelled' })
    expect(reply({ requestId: id, value: fixtureKey })).toBe(false)
    expect(readWebSearchApiKey('exa')).toBeNull()
    expect(contents.listenerCount('did-start-navigation')).toBe(reason === 'abort' ? 1 : 0)
  })

  it('rejects ready and secret replies from an embedded frame or a retired window', async () => {
    const child = { sender: contents, senderFrame: { url: location.origin } }
    electronHarness.ipcListeners.get(SERVICE_CONNECTION_CHANNELS.credentialReady)?.at(-1)!(child, true)
    expect(await request()).toMatchObject({ status: 'failed', message: 'service_credential_input_unavailable' })
    ready()
    const result = request()
    await vi.waitFor(() => expect(prompt()).toBeDefined())
    expect(() => reply({ requestId: prompt().requestId, value: fixtureKey }, child)).toThrow('runtime_privileged_ipc_sender_untrusted')
    activeWindow = null
    expect(() => reply({ requestId: prompt().requestId, value: fixtureKey })).toThrow('runtime_privileged_ipc_sender_untrusted')
    contents.emit('destroyed')
    expect(await result).toMatchObject({ status: 'cancelled' })
    expect(readWebSearchApiKey('exa')).toBeNull()
  })
})

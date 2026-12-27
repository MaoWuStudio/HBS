// SPDX-License-Identifier: MPL-2.0
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, vi } from 'vitest'

const refreshAvailableModelsMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('@/app/workbenchBridge', () => ({ refreshAvailableModels: refreshAvailableModelsMock }))

import type { ProviderConfigUpdate, RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import type { ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import type { ProviderOAuthDeviceCodeNotice } from '@shared/providers/providerOAuth'
import { providerRequestEndpointKey } from '@shared/providers/providerRequestMode'
import { I18nProvider } from '@/i18n/I18nProvider'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { ProviderChannelManager, type ProviderChannelManagerProps } from '../ProviderChannelManager'

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: Error) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

export const SERVICE_ACCOUNT_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'my-cloud-project',
  client_email: 'runner@my-cloud-project.iam.gserviceaccount.com',
  private_key: 'fixture-only',
})

export function makeCatalogModel(id: string) {
  return { id, displayName: id, provider: 'test', supportsThinking: false }
}

export interface ChannelManagerMocks {
  readonly read: ReturnType<typeof vi.fn>
  readonly test: ReturnType<typeof vi.fn>
  readonly save: ReturnType<typeof vi.fn>
  readonly quotas: ReturnType<typeof vi.fn>
  readonly login: ReturnType<typeof vi.fn>
  readonly remove: ReturnType<typeof vi.fn>
  readonly billing: ReturnType<typeof vi.fn<() => void>>
  readonly cancelLogin: ReturnType<typeof vi.fn>
  readonly openAuthorization: ReturnType<typeof vi.fn>
  readonly copySavedKey: ReturnType<typeof vi.fn>
  readonly writeClipboard: ReturnType<typeof vi.fn>
  readonly openaiBilling: ReturnType<typeof vi.fn>
  readonly openaiBillingWeb: ReturnType<typeof vi.fn>
  readonly refreshAvailableModels: ReturnType<typeof vi.fn>
}

export interface ChannelManagerHarness {
  readonly container: HTMLDivElement
  readonly root: Root
  provider: string
  config: RendererApiProviderConfig
  readonly mocks: ChannelManagerMocks
  emitDeviceCodeNotice: (notice: ProviderOAuthDeviceCodeNotice) => void
  emitCatalogChanged: (snapshot: ProviderModelCatalogSnapshot) => void
  emitQuotaChanged: (providerId: string) => void
  catalog: (ids: string[], at?: number, draft?: boolean) => ProviderModelCatalogSnapshot
  render: (props?: Partial<ProviderChannelManagerProps>) => Promise<void>
  renderRaw: (node: ReactNode) => Promise<void>
  remountRoot: () => Promise<void>
  confirmation: () => HTMLElement | null
  decide: (action: 'confirm' | 'cancel') => Promise<void>
  button: (label: string) => HTMLButtonElement
  click: (label: string) => Promise<void>
  input: (label: string, value: string) => Promise<void>
  selectOption: (element: HTMLSelectElement, value: string) => Promise<void>
  importJson: (contents: string | Promise<string>, name?: string) => Promise<void>
}

let sequence = 0

export function useChannelManagerHarness(): ChannelManagerHarness {
  let root!: Root
  let container!: HTMLDivElement
  let provider = ''
  let config!: RendererApiProviderConfig
  let deviceCodeNotice: (notice: ProviderOAuthDeviceCodeNotice) => void = () => undefined
  let publishCatalog: (snapshot: ProviderModelCatalogSnapshot) => void = () => undefined
  let quotaChanged: (providerId: string) => void = () => undefined

  const mocks: ChannelManagerMocks = {
    read: vi.fn(),
    test: vi.fn(),
    save: vi.fn(),
    quotas: vi.fn(),
    login: vi.fn(),
    remove: vi.fn(),
    billing: vi.fn<() => void>(),
    cancelLogin: vi.fn(),
    openAuthorization: vi.fn(),
    copySavedKey: vi.fn(),
    writeClipboard: vi.fn(),
    openaiBilling: vi.fn(),
    openaiBillingWeb: vi.fn(),
    refreshAvailableModels: refreshAvailableModelsMock,
  }

  const catalog = (ids: string[], at = 100, draft = false): ProviderModelCatalogSnapshot => ({
    provider,
    models: ids.map(makeCatalogModel),
    updatedAt: at,
    checkedAt: at,
    status: 'ready',
    ...(draft ? { draft: true } : {}),
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    mocks.copySavedKey.mockReset().mockResolvedValue(undefined)
    mocks.writeClipboard.mockReset().mockResolvedValue(undefined)
    mocks.openaiBilling.mockReset().mockResolvedValue({ keyId: 'primary', revision: 'first', configured: false })
    mocks.openaiBillingWeb.mockReset().mockResolvedValue({
      keyId: 'primary',
      revision: 'web-first',
      connected: false,
      paused: false,
      reading: false,
    })
    mocks.refreshAvailableModels.mockReset().mockResolvedValue(undefined)

    const quotaListeners = new Set<(providerId: string) => void>()
    quotaChanged = (providerId) => {
      for (const listener of quotaListeners) listener(providerId)
    }

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.writeClipboard },
    })

    provider = `channel-test-${++sequence}`
    config = {
      displayName: 'My channel',
      baseUrl: 'https://saved.example/v1',
      apiKeys: [{ id: 'primary', name: 'Primary', enabled: true, configured: true }],
      activeApiKeyId: 'primary',
      keyRotationMode: 'manual',
      modelAllowlist: ['saved-model', 'private-model'],
      legacyContextWindowOverridesPresent: false,
    }

    for (const mock of [
      mocks.read,
      mocks.test,
      mocks.save,
      mocks.quotas,
      mocks.login,
      mocks.remove,
      mocks.billing,
      mocks.cancelLogin,
      mocks.openAuthorization,
    ]) {
      mock.mockReset()
    }
    mocks.cancelLogin.mockResolvedValue(undefined)
    mocks.openAuthorization.mockResolvedValue(undefined)
    mocks.read.mockImplementation(async (input) =>
      catalog(input.draft ? ['preview-model'] : ['saved-model'], input.draft ? 300 : 100, Boolean(input.draft)),
    )
    mocks.test.mockResolvedValue({ success: true, message: 'Connected', checkedAt: 100 })
    mocks.quotas.mockImplementation(async (): Promise<ProviderQuotaSnapshot> => ({
      generatedAt: 100,
      channels: [{
        id: `${provider}:key:primary`,
        provider,
        name: 'Primary',
        source: 'deepseek_balance',
        status: 'ready',
        checkedAt: 100,
        observedAt: 100,
        reading: { windows: [], balances: [{ id: 'USD', amount: '29.50', currency: 'USD' }] },
      }],
    }))

    mocks.save.mockImplementation(async (update: ProviderConfigUpdate) => {
      config = {
        ...config,
        ...(update.displayName === undefined ? {} : { displayName: update.displayName }),
        ...(update.customIcon === undefined ? {} : { customIcon: update.customIcon ?? undefined }),
        ...(update.baseUrl === undefined ? {} : { baseUrl: update.baseUrl }),
        ...(update.keyRotationMode === undefined ? {} : { keyRotationMode: update.keyRotationMode }),
        ...(update.credentialPool === undefined ? {} : { credentialPool: update.credentialPool }),
        ...(update.modelAllowlist === undefined ? {} : { modelAllowlist: update.modelAllowlist }),
        ...(update.modelAllowlistMode === undefined ? {} : { modelAllowlistMode: update.modelAllowlistMode }),
        ...(update.modelPolicy === undefined ? {} : { modelPolicy: update.modelPolicy }),
        ...(update.maxTokens === undefined ? {} : { maxTokens: update.maxTokens ?? undefined }),
        activeApiKeyId: update.activeApiKeyId ?? config.activeApiKeyId,
        ...(update.openaiProtocol ? { openaiProtocol: update.openaiProtocol } : {}),
        ...(update.modelProtocols !== undefined
          ? { modelProtocols: Object.keys(update.modelProtocols).length > 0 ? update.modelProtocols : undefined }
          : {}),
        ...(update.protocolAdapterId !== undefined ? { protocolAdapterId: update.protocolAdapterId ?? undefined } : {}),
        ...(update.openaiPromptCacheTtl ? { openaiPromptCacheTtl: update.openaiPromptCacheTtl } : {}),
        ...(update.openaiChatPromptCacheTtl ? { openaiChatPromptCacheTtl: update.openaiChatPromptCacheTtl }
          : update.openaiPromptCacheTtl && !config.openaiChatPromptCacheTtl ? {
            openaiChatPromptCacheTtl: config.openaiPromptCacheTtl?.startsWith('12h') ? '12h_prefix' : '30m',
          } : {}),
        ...(update.openaiPromptCacheRetention ? { openaiPromptCacheRetention: update.openaiPromptCacheRetention } : {}),
        ...(update.qwenKimiPromptCacheTtl ? { qwenKimiPromptCacheTtl: update.qwenKimiPromptCacheTtl } : {}),
        ...(update.anthropicPromptCacheTtl ? { anthropicPromptCacheTtl: update.anthropicPromptCacheTtl } : {}),
        ...(update.anthropicThinkingTitles !== undefined ? { anthropicThinkingTitles: update.anthropicThinkingTitles } : {}),
        ...(update.anthropicResumptionTokens !== undefined ? { anthropicResumptionTokens: update.anthropicResumptionTokens ?? undefined } : {}),
        ...(update.kimiPromptCacheTtl ? { kimiPromptCacheTtl: update.kimiPromptCacheTtl } : {}),
        ...(update.kimiChatPromptCacheTtl ? { kimiChatPromptCacheTtl: update.kimiChatPromptCacheTtl } : {}),
        ...(update.kimiMessagesPromptCacheTtl ? { kimiMessagesPromptCacheTtl: update.kimiMessagesPromptCacheTtl } : {}),
        ...(update.qwenPromptCacheTtl ? { qwenPromptCacheTtl: update.qwenPromptCacheTtl } : {}),
        ...(update.geminiCacheWritesEnabled !== undefined
          ? { geminiCacheWritesEnabled: update.geminiCacheWritesEnabled }
          : {}),
        ...(update.requestMode
          ? {
              requestModesByEndpoint: {
                ...config.requestModesByEndpoint,
                [providerRequestEndpointKey(provider, update.baseUrl ?? config.baseUrl)]: update.requestMode,
              },
            }
          : {}),
        ...(update.apiKeyMutations
          ? {
              apiKeys: update.apiKeyMutations.map((key) => {
                const existing = config.apiKeys.find((item) => item.id === key.id)
                const nextBaseUrl = key.baseUrl === null ? undefined : (key.baseUrl ?? existing?.baseUrl)
                return {
                  id: key.id,
                  name: key.name,
                  enabled: key.enabled,
                  configured: true as const,
                  ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
                  ...(existing?.serviceAccountProjectId && key.action === 'preserve'
                    ? { serviceAccountProjectId: existing.serviceAccountProjectId }
                    : {}),
                }
              }),
            }
          : {}),
        ...(update.oauthAccounts ? { oauthAccounts: update.oauthAccounts } : {}),
        activeOAuthCredentialId: update.activeOAuthCredentialId ?? config.activeOAuthCredentialId,
      }
      return config
    })

    vi.stubGlobal('workbench', {
      getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
      setLocalePreference: vi.fn(),
      readProviderModelCatalog: mocks.read,
      testProviderConnection: mocks.test,
      updateConfig: mocks.save,
      readProviderQuotas: mocks.quotas,
      copyProviderApiKey: mocks.copySavedKey,
      openaiBilling: mocks.openaiBilling,
      openaiBillingWeb: mocks.openaiBillingWeb,
      onProviderOAuthDeviceCode: (callback: typeof deviceCodeNotice) => {
        deviceCodeNotice = callback
        return () => undefined
      },
      cancelProviderOAuthLogin: mocks.cancelLogin,
      browserWorkbenchOpenExternalLink: mocks.openAuthorization,
      onProviderModelCatalogChanged: (callback: typeof publishCatalog) => {
        publishCatalog = callback
        return () => undefined
      },
      onProviderQuotasChanged: (callback: typeof quotaChanged) => {
        quotaListeners.add(callback)
        return () => {
          quotaListeners.delete(callback)
        }
      },
      loadConfig: vi.fn(async () => ({ providers: { [provider]: config } })),
      loginProviderOAuth: mocks.login,
      removeProviderOAuthAccount: mocks.remove,
    })

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const render = async (props: Partial<ProviderChannelManagerProps> = {}) => {
    await act(async () => root.render(
      <I18nProvider>
        <PrototypeUiProvider>
          <ExtensionRegistryProvider>
            <ProviderChannelManager
              provider={provider}
              config={config}
              name="My channel"
              models={[]}
              resolveId={() => 'new-channel'}
              onSaved={() => undefined}
              onClose={() => undefined}
              onOpenBilling={mocks.billing}
              {...props}
            />
          </ExtensionRegistryProvider>
        </PrototypeUiProvider>
      </I18nProvider>,
    ))
  }

  const confirmation = () => document.querySelector<HTMLElement>('[data-screen-label="二次确认"]')

  const decide = async (action: 'confirm' | 'cancel') => {
    const choice = confirmation()?.querySelector<HTMLButtonElement>(`[data-confirm-action="${action}"]`)
    expect(choice, action).toBeInstanceOf(HTMLButtonElement)
    await act(async () => choice!.click())
  }

  const button = (label: string) => {
    const found = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label)
    expect(found, label).toBeDefined()
    return found!
  }

  const click = async (label: string) => {
    await act(async () => button(label).click())
  }

  const input = async (label: string, value: string) => {
    const element = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    expect(element, label).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const selectOption = async (element: HTMLSelectElement, value: string) => {
    await act(async () => {
      element.value = value
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  const importJson = async (contents: string | Promise<string>, name = 'service-account.json') => {
    const file = new File([], name, { type: 'application/json' })
    Object.defineProperty(file, 'text', { value: async () => contents })
    const upload = container.querySelector<HTMLInputElement>('[aria-label="服务账号 JSON 文件"]')!
    expect(upload).not.toBeNull()
    await act(async () => {
      Object.defineProperty(upload, 'files', { value: [file], configurable: true })
      upload.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  return {
    get container() { return container },
    get root() { return root },
    get provider() { return provider },
    set provider(value: string) { provider = value },
    get config() { return config },
    set config(value: RendererApiProviderConfig) { config = value },
    mocks,
    emitDeviceCodeNotice: (notice) => deviceCodeNotice(notice),
    emitCatalogChanged: (snapshot) => publishCatalog(snapshot),
    emitQuotaChanged: (providerId) => quotaChanged(providerId),
    catalog,
    render,
    renderRaw: async (node) => { await act(async () => root.render(node)) },
    remountRoot: async () => {
      await act(async () => root.unmount())
      root = createRoot(container)
    },
    confirmation,
    decide,
    button,
    click,
    input,
    selectOption,
    importJson,
  }
}

// SPDX-License-Identifier: MPL-2.0
import { oauthOwner, xaiChannels } from '@shared/providers/providerOAuth'
import { realtimeEndpoint } from '@shared/providers/capabilities/realtimeVoice'
import { applyLocalRuntimeUpdate } from '../providers/local/runtime-options'
import { checkRuntimeChange } from '../providers/local/runtime-control'
import { parseModelPolicy } from '@shared/providers/modelDirectory'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import { readModelDirectory } from '../providers/catalog/model-directory'
import {
  isAllowedChannelProtocolPreference,
  isOpenAIProtocolPreference,
  normalizeModelProtocolOverrides,
  supportsProtocolAdapterBinding,
  validateModelProtocolOverridesUpdate,
} from '@shared/providers/openaiProtocol'
import { normalizeProtocolAdapterId } from '@shared/providers/providerAdapterContracts'
import { effectiveOpenAIChatCacheTtl } from '@shared/providers/openaiPromptCacheTtl'
import { projectPromptCacheSettings, promptCacheFields } from './provider-prompt-cache'
import { isProviderIconDataUrl, type ProviderApiKeyMutation, type ProviderConfigUpdate, type RendererApiProviderConfig, type RendererProviderApiKeyEntry, type ProviderOAuthAccountMetadata } from '@shared/contracts/providerConfig'
import { getProviderApiKeyEntries, loadConfig, saveConfigOrThrow, type ApiProviderConfig, type AppConfig, type ProviderApiKeyEntry, type ResolvedProviderApiKeyEntry } from './config-store'
import { hasProviderOAuthCredentials } from '../providers/auth/provider-oauth-service'
import { listProviderOAuthCredentials, loadProviderOAuthCredentials, removeProviderOAuthCredentials, saveProviderOAuthCredentials } from '../providers/auth/provider-auth-store'
import { PROVIDER_OAUTH_IDS, type ProviderOAuthId, type ProviderOAuthCredentials } from '../providers/auth/provider-oauth'
import { normalizeCredentialPoolSettings } from '@shared/providers/providerCredentialPool'
import { OPENAI_CODEX_DEFAULT_BASE_URL, OPENAI_CODEX_MODEL, XAI_DEFAULT_BASE_URL, XAI_DEFAULT_MODEL, isUnreadableProviderRouteEndpoint, normalizeProviderRouteEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { updateEndpointScopedContextWindowOverride } from './endpoint-scoped-context-window-overrides'
import { normalizeEndpointScopedContextWindowOverrides } from '@shared/providers/contextWindowOverrides'
import { parseProviderRequestMode, projectStoredProviderRequestModes, providerRequestEndpointKey, resolveProviderRequestMode } from '@shared/providers/providerRequestMode'
import { normalizeEndpointScopedProviderVisionOverrides } from '@shared/providers/providerVisionOverrides'
import { normalizeModelAllowlist, projectStoredModelAllowlist } from './provider-api-key-config'
import { maskProviderApiKey } from '@shared/providers/providerApiKeyPreview'
import { GOOGLE_VERTEX_PROVIDER_ID, resolveProviderCredentialRouteBaseUrl, tryReadGoogleVertexServiceAccountProjectId, validateProviderCredentialRouteChanges } from '@shared/providers/googleVertex'
export type RendererAppConfig = Omit<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'> & { providers: Record<string, RendererApiProviderConfig> }

function normalizeDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export { normalizeModelAllowlist } from './provider-api-key-config'


export function projectConfigForRenderer(
  config: AppConfig,
  hasCredentials: (provider: ProviderOAuthId) => boolean = hasProviderOAuthCredentials,
  listCredentials: typeof listProviderOAuthCredentials = listProviderOAuthCredentials,
): RendererAppConfig {
  const { providerApiKeyStoreUnavailable, ...settings } = config
  const providers: Record<string, RendererApiProviderConfig> = Object.fromEntries(
    Object.entries(config.providers).map(([provider, value]) => [
      provider,
      projectProviderConfigForRenderer(provider, value, providerApiKeyStoreUnavailable),
    ]),
  )
  for (const owner of PROVIDER_OAUTH_IDS) {
    const provider = owner === 'xai' ? xaiChannels(config.providers).subscription : owner
    const existing = providers[provider]
    let oauthConfigured: boolean | null = null
    let accounts: ProviderOAuthCredentials[] = []
    try {
      oauthConfigured = hasCredentials(owner)
      if (!existing && !oauthConfigured) continue
      accounts = listCredentials(owner)
    } catch { oauthConfigured = null }
    const metadata = config.providers[provider]?.oauthAccounts ?? []
    const ordered = [...metadata.map(item => accounts.find(account => account.credentialId === item.id)).filter(account => account !== undefined), ...accounts.filter(account => !metadata.some(item => item.id === account.credentialId))]
    providers[provider] = {
      ...existing,
      ...(provider === 'grok_subscription' && { authType: 'oauth' as const }),
      apiKeys: existing?.apiKeys ?? [],
      ...(providerApiKeyStoreUnavailable ? { apiKeysUnavailable: true } : {}),
      legacyContextWindowOverridesPresent: existing?.legacyContextWindowOverridesPresent ?? false,
      oauthConfigured,
      oauthAccounts: ordered.map(account => {
        const item = metadata.find(candidate => candidate.id === account.credentialId)
        return { id: account.credentialId, name: item?.name || account.accountId || provider, enabled: item?.enabled !== false, ...(account.accountId ? { accountId: account.accountId } : {}), expires: account.expires }
      }),
    }
  }
  return { ...settings, providers }
}

function projectProviderConfigForRenderer(
  providerId: string,
  provider: ApiProviderConfig | undefined,
  apiKeysUnavailable?: true,
): RendererApiProviderConfig {
  const value = provider ?? {}
  let adapter: Pick<RendererApiProviderConfig, 'protocolAdapterId' | 'protocolAdapterIdUnavailable'> = {}
  try {
    const id = normalizeProtocolAdapterId(value.protocolAdapterId)
    if (id) adapter = { protocolAdapterId: id }
  } catch { adapter = { protocolAdapterIdUnavailable: true } }
  const modelProtocols = normalizeModelProtocolOverrides(value.modelProtocols, providerId)
  return {
    ...adapter,
    ...(value.localRuntime && { localRuntime: value.localRuntime }),
    ...(isOpenAIProtocolPreference(value.openaiProtocol) ? { openaiProtocol: value.openaiProtocol } : {}),
    ...(Object.keys(modelProtocols).length > 0 ? { modelProtocols } : {}),
    ...projectPromptCacheSettings(providerId, value, value.authType),
    ...(providerId === 'anthropic' && value.anthropicThinkingTitles === true ? { anthropicThinkingTitles: true } : {}),
    ...(providerId === 'anthropic' && value.anthropicResumptionTokens
      ? { anthropicResumptionTokens: value.anthropicResumptionTokens } : {}),
    ...(value.openaiChatPromptCacheTtlUnavailable && { openaiChatPromptCacheTtlUnavailable: true as const }),
    ...projectStoredProviderRequestModes(value.requestModesByEndpoint),
    ...(value.requestModeIssues ? { requestModeIssues: value.requestModeIssues } : {}),
    ...(value.displayName !== undefined ? { displayName: value.displayName } : {}),
    ...(isProviderIconDataUrl(value.customIcon) ? { customIcon: value.customIcon } : {}),
    ...(value.authType !== undefined ? { authType: value.authType } : {}),
    ...(value.oauthAccountId !== undefined ? { oauthAccountId: value.oauthAccountId } : {}),
    ...(value.oauthExpires !== undefined ? { oauthExpires: value.oauthExpires } : {}),
    ...(value.activeOAuthCredentialId !== undefined ? { activeOAuthCredentialId: value.activeOAuthCredentialId } : {}),
    ...(value.credentialPool !== undefined ? { credentialPool: normalizeCredentialPoolSettings(value.credentialPool) } : {}),
    ...(isUnreadableProviderRouteEndpoint(value.baseUrl) ? { baseUrlUnavailable: true } : typeof value.baseUrl === 'string' ? { baseUrl: value.baseUrl } : {}),
    ...(value.defaultModel !== undefined ? { defaultModel: value.defaultModel } : {}),
    ...(value.temperature !== undefined ? { temperature: value.temperature } : {}),
    ...(value.maxTokens !== undefined ? { maxTokens: value.maxTokens } : {}),
    apiKeys: getProviderApiKeyEntries(value).map(entry => projectApiKeyForRenderer(entry, providerId)),
    ...(apiKeysUnavailable ? { apiKeysUnavailable } : {}),
    ...(value.activeApiKeyId !== undefined ? { activeApiKeyId: value.activeApiKeyId } : {}),
    ...(value.keyRotationMode !== undefined ? { keyRotationMode: value.keyRotationMode } : {}),
    ...(value.modelPolicy && { modelPolicy: value.modelPolicy }),
    ...projectStoredModelAllowlist(value.modelAllowlist, value.modelAllowlistMode),
    ...(value.modelAllowlistUnavailable ? { modelAllowlistUnavailable: true } : {}),
    ...(value.visionOverridesByEndpoint !== undefined
      ? { visionOverridesByEndpoint: normalizeEndpointScopedProviderVisionOverrides(value.visionOverridesByEndpoint) }
      : {}),
    legacyContextWindowOverridesPresent: Boolean(
      value.contextWindowOverrides
      && typeof value.contextWindowOverrides === 'object'
      && !Array.isArray(value.contextWindowOverrides)
      && Object.keys(value.contextWindowOverrides).length > 0,
    ),
    ...(value.contextWindowOverridesByEndpoint !== undefined
      ? {
          contextWindowOverridesByEndpoint: normalizeEndpointScopedContextWindowOverrides(
            value.contextWindowOverridesByEndpoint,
          ),
        }
      : {}),
  }
}

function projectApiKeyForRenderer(entry: ProviderApiKeyEntry, providerId: string): RendererProviderApiKeyEntry {
  const serviceAccountProjectId = providerId === GOOGLE_VERTEX_PROVIDER_ID
    ? tryReadGoogleVertexServiceAccountProjectId(entry.apiKey)
    : undefined
  return {
    id: entry.id,
    name: entry.name,
    configured: true,
    maskedKey: maskProviderApiKey(entry.apiKey ?? ''),
    ...(isUnreadableProviderRouteEndpoint(entry.baseUrl)
      ? { baseUrlUnavailable: true }
      : typeof entry.baseUrl === 'string' && entry.baseUrl.trim()
        ? { baseUrl: entry.baseUrl.trim() }
        : {}),
    ...(serviceAccountProjectId ? { serviceAccountProjectId } : {}),
    enabled: entry.enabled !== false,
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
    ...(entry.lastTestedAt !== undefined ? { lastTestedAt: entry.lastTestedAt } : {}),
    ...(entry.lastStatus !== undefined ? { lastStatus: entry.lastStatus } : {}),
    ...(entry.note !== undefined ? { note: entry.note } : {}),
    ...(entry.quotaGroup ? { quotaGroup: entry.quotaGroup } : {}),
  }
}

/** Host-only action: resolve the exact saved key and write it without a secret response. */
export function copyProviderApiKey<T = void>(
  config: Pick<AppConfig, 'providers'>,
  input: unknown,
  writeText: (value: string) => T,
): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('config_api_key_copy_invalid')
  const { provider, keyId } = input as Record<string, unknown>
  if (typeof provider !== 'string' || !provider.trim() || typeof keyId !== 'string' || !keyId.trim()) {
    throw new Error('config_api_key_copy_invalid')
  }
  const current = Object.hasOwn(config.providers, provider) ? config.providers[provider] : undefined
  const key = getProviderApiKeyEntries(current).find(entry => entry.id === keyId)
  if (!key) throw new Error('config_api_key_not_found')
  return writeText(key.apiKey)
}

const MAX_PROVIDER_KEY_ID_LENGTH = 512
const MAX_PROVIDER_KEY_NAME_LENGTH = 512
const MAX_PROVIDER_KEY_NOTE_LENGTH = 4_096
const MAX_PROVIDER_SECRET_LENGTH = 131_072

function boundedRequiredString(value: unknown, code: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(code)
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || normalized.includes('\0')) {
    throw new Error(code)
  }
  return normalized
}

function normalizeProviderApiKeyMutations(value: unknown): ProviderApiKeyMutation[] {
  if (!Array.isArray(value)) {
    throw new Error('config_api_key_mutations_invalid')
  }
  const ids = new Set<string>()
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('config_api_key_mutation_invalid')
    }
    const candidate = raw as Record<string, unknown>
    const action = candidate.action
    const allowedKeys = action === 'replace'
      ? new Set(['action', 'id', 'name', 'enabled', 'note', 'baseUrl', 'quotaGroup', 'apiKey'])
      : new Set(['action', 'id', 'name', 'enabled', 'note', 'baseUrl', 'quotaGroup'])
    if ((action !== 'preserve' && action !== 'replace')
      || Object.keys(candidate).some((key) => !allowedKeys.has(key))) {
      throw new Error('config_api_key_mutation_invalid')
    }
    const id = boundedRequiredString(
      candidate.id,
      'config_api_key_id_invalid',
      MAX_PROVIDER_KEY_ID_LENGTH,
    )
    if (ids.has(id)) throw new Error('config_api_key_mutation_duplicate')
    ids.add(id)
    const name = boundedRequiredString(
      candidate.name,
      'config_api_key_name_invalid',
      MAX_PROVIDER_KEY_NAME_LENGTH,
    )
    if (typeof candidate.enabled !== 'boolean') {
      throw new Error('config_api_key_enabled_invalid')
    }
    const note = candidate.note === undefined
      ? undefined
      : boundedRequiredString(
          candidate.note,
          'config_api_key_note_invalid',
          MAX_PROVIDER_KEY_NOTE_LENGTH,
        )
    const quotaGroup = candidate.quotaGroup
    if (quotaGroup != null && typeof quotaGroup !== 'string') throw new Error('config_api_key_quota_group_invalid')
    let baseUrl: string | null | undefined
    if (candidate.baseUrl !== undefined) {
      if (candidate.baseUrl === null) {
        baseUrl = null
      } else if (typeof candidate.baseUrl === 'string') {
        const trimmed = candidate.baseUrl.trim()
        baseUrl = trimmed ? normalizeProviderRouteEndpoint(trimmed) ?? null : null
      } else {
        throw new Error('provider_endpoint_invalid')
      }
    }
    const metadata = {
      id,
      name,
      enabled: candidate.enabled,
      ...(note !== undefined ? { note } : {}),
      ...(quotaGroup !== undefined ? { quotaGroup: quotaGroup?.trim() || null } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    }
    if (action === 'preserve') return { action, ...metadata }
    return {
      action,
      ...metadata,
      apiKey: boundedRequiredString(
        candidate.apiKey,
        'config_api_key_secret_invalid',
        MAX_PROVIDER_SECRET_LENGTH,
      ),
    }
  })
}

function normalizeDeletedProviderApiKeyIds(value: unknown): Set<string> {
  if (!Array.isArray(value)) {
    throw new Error('config_deleted_api_key_ids_invalid')
  }
  const ids = new Set<string>()
  for (const rawId of value) {
    const id = boundedRequiredString(
      rawId,
      'config_api_key_id_invalid',
      MAX_PROVIDER_KEY_ID_LENGTH,
    )
    if (ids.has(id)) throw new Error('config_deleted_api_key_id_duplicate')
    ids.add(id)
  }
  return ids
}

function hasApiKeyMutation(config: ProviderConfigUpdate): boolean {
  return config.apiKeyMutations !== undefined || config.deletedApiKeyIds !== undefined
    || config.activeApiKeyId !== undefined || config.apiKeyOrder !== undefined
}

function resolveProviderApiKeyUpdate(
  existingProvider: ApiProviderConfig | undefined,
  config: ProviderConfigUpdate,
): Pick<ApiProviderConfig, 'apiKey' | 'apiKeys' | 'activeApiKeyId'> {
  if (!hasApiKeyMutation(config)) {
    return {
      apiKey: existingProvider?.apiKey,
      apiKeys: existingProvider?.apiKeys,
      activeApiKeyId: existingProvider?.activeApiKeyId,
    }
  }

  const existingEntries = getProviderApiKeyEntries(existingProvider)
  if (new Set(existingEntries.map((entry) => entry.id)).size !== existingEntries.length) {
    throw new Error('config_existing_api_key_id_duplicate')
  }
  const existingById = new Map(existingEntries.map((entry) => [entry.id, entry]))
  const deletedIds = normalizeDeletedProviderApiKeyIds(config.deletedApiKeyIds ?? [])
  for (const id of deletedIds) {
    if (!existingById.has(id)) throw new Error('config_deleted_api_key_unknown')
  }

  const mutations = normalizeProviderApiKeyMutations(config.apiKeyMutations ?? [])
  const nextEntries = existingEntries.filter((entry) => !deletedIds.has(entry.id))
  const nextIndexById = new Map(nextEntries.map((entry, index) => [entry.id, index]))
  const now = new Date().toISOString()

  for (const mutation of mutations) {
    if (deletedIds.has(mutation.id)) throw new Error('config_api_key_mutation_delete_conflict')
    const existing = existingById.get(mutation.id)
    const resolvedBaseUrl = mutation.baseUrl === undefined
      ? existing?.baseUrl
      : mutation.baseUrl ?? undefined
    let nextEntry: ResolvedProviderApiKeyEntry
    if (mutation.action === 'preserve') {
      if (!existing) throw new Error('config_api_key_preserve_unknown')
      const { baseUrl: _existingBaseUrl, ...preservedExisting } = existing
      nextEntry = {
        ...preservedExisting,
        name: mutation.name,
        enabled: mutation.enabled,
        updatedAt: now,
        ...(mutation.note !== undefined ? { note: mutation.note } : {}),
        ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
      }
    } else {
      nextEntry = {
        id: mutation.id,
        name: mutation.name,
        apiKey: mutation.apiKey,
        enabled: mutation.enabled,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastStatus: 'unknown',
        ...(mutation.note !== undefined ? { note: mutation.note } : {}),
        ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
      }
    }
    const quotaGroup = mutation.quotaGroup === undefined ? existing?.quotaGroup : mutation.quotaGroup
    if (quotaGroup) nextEntry.quotaGroup = quotaGroup
    else delete nextEntry.quotaGroup
    const index = nextIndexById.get(mutation.id)
    if (index === undefined) {
      nextIndexById.set(mutation.id, nextEntries.length)
      nextEntries.push(nextEntry)
    } else {
      nextEntries[index] = nextEntry
    }
  }

  for (const mutation of mutations) {
    if (mutation.action === 'replace' && existingById.get(mutation.id)?.apiKey !== mutation.apiKey
      && nextEntries.some(entry => entry.id !== mutation.id && entry.apiKey === mutation.apiKey)) throw new Error('config_api_key_duplicate_credential')
  }
  if (config.apiKeyOrder !== undefined) {
    if (!Array.isArray(config.apiKeyOrder) || config.apiKeyOrder.some(id => typeof id !== 'string' || !nextEntries.some(entry => entry.id === id))
      || new Set(config.apiKeyOrder).size !== config.apiKeyOrder.length) throw new Error('config_api_key_order_invalid')
    const positions = new Map(config.apiKeyOrder.map((id, index) => [id, index]))
    nextEntries.sort((left, right) => (positions.get(left.id) ?? positions.size) - (positions.get(right.id) ?? positions.size))
  }

  const requestedActiveId = config.activeApiKeyId ?? existingProvider?.activeApiKeyId
  const requestedActive = requestedActiveId
    ? nextEntries.find((entry) => entry.id === requestedActiveId)
    : undefined
  if (config.activeApiKeyId !== undefined && !requestedActive) {
    throw new Error('config_active_api_key_invalid')
  }
  const activeEntry = requestedActive
    ? requestedActive
    : nextEntries.find((entry) => entry.enabled !== false)

  return {
    apiKey: undefined,
    apiKeys: nextEntries,
    activeApiKeyId: requestedActiveId !== undefined && !requestedActive && !deletedIds.has(requestedActiveId)
      ? requestedActiveId : activeEntry?.id,
  }
}


export function applyProviderConfiguration(config: ProviderConfigUpdate): RendererApiProviderConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('config_provider_update_invalid')
  }
  const providerName = boundedRequiredString(config.provider, 'config_provider_invalid', 512)
  const currentConfig = loadConfig()
  const mutateApiKeys = hasApiKeyMutation(config)
  if (mutateApiKeys && currentConfig.providerApiKeyStoreUnavailable) throw new Error('provider_credential_store_unavailable')
  const existingProvider = currentConfig.providers[providerName]
  if ((providerName === 'xai' && config.authType && existingProvider?.authType && existingProvider.authType !== config.authType)
    || (providerName === 'xai_api' && config.authType === 'oauth')
    || (providerName === 'grok_subscription' && (mutateApiKeys || config.authType === 'api_key'))) {
    throw new Error('provider_auth_type_mismatch')
  }
  if (config.baseUrl !== undefined) normalizeProviderRouteEndpoint(config.baseUrl)
  if (config.maxTokens !== undefined && config.maxTokens !== null
    && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    throw new Error('provider_max_output_tokens_invalid')
  }
  if (config.keyRotationMode !== undefined && !['manual', 'failover', 'round_robin'].includes(config.keyRotationMode)) throw new Error('provider_credential_pool_strategy_invalid')
  if (config.modelAllowlistMode !== undefined && config.modelAllowlistMode !== 'implicit' && config.modelAllowlistMode !== 'explicit') throw new Error('provider_model_selection_mode_invalid')
  if (config.modelAllowlist !== undefined && (!Array.isArray(config.modelAllowlist) || config.modelAllowlist.some(id => typeof id !== 'string'))) {
    throw new Error('provider_model_allowlist_invalid')
  }
  if (config.customIcon !== undefined && config.customIcon !== null && !isProviderIconDataUrl(config.customIcon)) {
    throw new Error('provider_custom_icon_invalid')
  }
  const apiKeyUpdate = resolveProviderApiKeyUpdate(existingProvider, config)

  let oauthAccounts = existingProvider?.oauthAccounts
  let activeOAuthCredentialId = existingProvider?.activeOAuthCredentialId
  if (config.oauthAccounts !== undefined || config.activeOAuthCredentialId !== undefined) {
    const owner = oauthOwner(providerName)
    if (!owner) throw new Error('provider_oauth_unavailable')
    const stored = listProviderOAuthCredentials(owner)
    if (config.oauthAccounts !== undefined) {
      if (!Array.isArray(config.oauthAccounts)) throw new Error('provider_oauth_accounts_invalid')
      const ids = new Set<string>()
      const updated: ProviderOAuthAccountMetadata[] = config.oauthAccounts.map((raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('provider_oauth_account_invalid')
        const account = raw as Record<string, unknown>
        const id = boundedRequiredString(account.id, 'provider_oauth_identity_invalid', 512)
        if (ids.has(id) || !stored.some(item => item.credentialId === id) || typeof account.enabled !== 'boolean') throw new Error('provider_oauth_account_invalid')
        ids.add(id)
        return { ...oauthAccounts?.find(item => item.id === id), id, name: normalizeDisplayName(account.name) ?? id, enabled: account.enabled }
      })
      oauthAccounts = [...updated, ...(oauthAccounts ?? []).filter(item => !ids.has(item.id))]
    }
    if (config.activeOAuthCredentialId !== undefined) {
      activeOAuthCredentialId = boundedRequiredString(config.activeOAuthCredentialId, 'provider_oauth_identity_invalid', 512)
      if (!stored.some(item => item.credentialId === activeOAuthCredentialId)) throw new Error('provider_oauth_account_missing')
    }
  }

  const nextProvider: ApiProviderConfig = {
    ...existingProvider,
    ...((!existingProvider || config.modelAllowlist !== undefined || config.modelAllowlistMode !== undefined
      || config.modelPolicy?.selection !== undefined) && { catalogRecommendationsApplied: true as const }),
    displayName: config.displayName !== undefined
      ? normalizeDisplayName(config.displayName)
      : existingProvider?.displayName,
    customIcon: config.customIcon === undefined
      ? existingProvider?.customIcon
      : config.customIcon ?? undefined,
    authType: config.authType ?? existingProvider?.authType ?? 'api_key',
    ...apiKeyUpdate,
    oauthAccounts,
    activeOAuthCredentialId,
    credentialPool: config.credentialPool !== undefined ? { ...existingProvider?.credentialPool, ...normalizeCredentialPoolSettings(config.credentialPool) } : existingProvider?.credentialPool,
    keyRotationMode: config.keyRotationMode ?? existingProvider?.keyRotationMode ?? 'manual',
    ...(config.modelPolicy !== undefined && { modelPolicy: parseModelPolicy(config.modelPolicy), modelPolicyUnavailable: undefined }),
    modelAllowlist: Array.isArray(config.modelAllowlist)
      ? normalizeModelAllowlist(config.modelAllowlist)
      : existingProvider?.modelAllowlist ?? [],
    modelAllowlistMode: config.modelAllowlistMode ?? existingProvider?.modelAllowlistMode,
    modelAllowlistUnavailable: config.modelAllowlist === undefined && config.modelAllowlistMode === undefined
      ? existingProvider?.modelAllowlistUnavailable : undefined,
    contextWindowOverridesByEndpoint: config.contextWindowOverridesByEndpoint !== undefined
      ? normalizeEndpointScopedContextWindowOverrides(config.contextWindowOverridesByEndpoint)
      : existingProvider?.contextWindowOverridesByEndpoint,
    visionOverridesByEndpoint: config.visionOverridesByEndpoint !== undefined
      ? normalizeEndpointScopedProviderVisionOverrides(config.visionOverridesByEndpoint)
      : existingProvider?.visionOverridesByEndpoint,
    baseUrl: config.baseUrl !== undefined ? config.baseUrl : existingProvider?.baseUrl,
    defaultModel: config.model !== undefined ? config.model : existingProvider?.defaultModel,
    maxTokens: config.maxTokens === undefined ? existingProvider?.maxTokens : config.maxTokens ?? undefined,
    oauthAccountId: existingProvider?.oauthAccountId,
    oauthExpires: existingProvider?.oauthExpires,
  }
  if (providerName === 'doubao_voice' && (nextProvider.authType !== 'api_key' || !realtimeEndpoint(providerName, normalizeProviderRouteEndpoint(nextProvider.baseUrl))
    || getProviderApiKeyEntries(nextProvider).some(key => !realtimeEndpoint(providerName, normalizeProviderRouteEndpoint(key.baseUrl))))) {
    throw new Error('provider_endpoint_invalid')
  }
  if (nextProvider.authType !== 'oauth' && (config.baseUrl !== undefined || mutateApiKeys)) {
    validateProviderCredentialRouteChanges(providerName,
      { baseUrl: existingProvider?.baseUrl, apiKeys: getProviderApiKeyEntries(existingProvider) },
      { baseUrl: nextProvider.baseUrl, apiKeys: getProviderApiKeyEntries(nextProvider) })
  }
  if (config.contextWindowOverride !== undefined) {
    const keys = getProviderApiKeyEntries(nextProvider)
    const activeKey = (nextProvider.activeApiKeyId
      ? keys.find((entry) => entry.id === nextProvider.activeApiKeyId && entry.enabled !== false)
      : undefined) ?? keys.find((entry) => entry.enabled !== false) ?? keys[0]
    nextProvider.contextWindowOverridesByEndpoint = updateEndpointScopedContextWindowOverride(
      nextProvider,
      resolveProviderCredentialRouteBaseUrl({
        provider: providerName,
        channelBaseUrl: nextProvider.baseUrl,
        credential: activeKey,
        credentialCount: keys.length,
      }),
      config.contextWindowOverride,
    )
  }
  if (config.openaiProtocol !== undefined) {
    if (!isAllowedChannelProtocolPreference(providerName, config.openaiProtocol)) {
      throw new Error('provider_protocol_invalid')
    }
    nextProvider.openaiProtocol = config.openaiProtocol
  }
  if (config.modelProtocols !== undefined) {
    const validated = validateModelProtocolOverridesUpdate(config.modelProtocols, providerName)
    nextProvider.modelProtocols = Object.keys(validated).length > 0 ? validated : undefined
  }
  if (config.protocolAdapterId !== undefined) {
    const id = normalizeProtocolAdapterId(config.protocolAdapterId)
    if (id && !supportsProtocolAdapterBinding(providerName)) throw new Error('This channel does not support protocol adapters.')
    nextProvider.protocolAdapterId = id ?? undefined
  }
  const cache = projectPromptCacheSettings(providerName, config, nextProvider.authType)
  if (config.geminiCacheWritesEnabled !== cache.geminiCacheWritesEnabled) throw new Error('provider_cache_writes_invalid')
  if (promptCacheFields.some(key => config[key] !== cache[key])) {
    throw new Error('provider_prompt_cache_ttl_invalid')
  }
  // Split a legacy shared value only on an actual change. Editing Responses
  // must not also purchase longer Chat writes (or shorten existing ones).
  if (cache.openaiPromptCacheTtl && !cache.openaiChatPromptCacheTtl && !nextProvider.openaiChatPromptCacheTtl
    && !nextProvider.openaiChatPromptCacheTtlUnavailable
    && effectiveOpenAIChatCacheTtl(nextProvider) !== effectiveOpenAIChatCacheTtl(cache)) {
    nextProvider.openaiChatPromptCacheTtl = effectiveOpenAIChatCacheTtl(nextProvider)
  }
  if (cache.openaiChatPromptCacheTtl) delete nextProvider.openaiChatPromptCacheTtlUnavailable
  Object.assign(nextProvider, cache)
  if (config.anthropicResumptionTokens !== undefined) {
    const tokens = config.anthropicResumptionTokens
    if (providerName !== 'anthropic' || (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0))) {
      throw new Error('config_anthropic_resumption_tokens_invalid')
    }
    if (tokens === null) delete nextProvider.anthropicResumptionTokens
    else nextProvider.anthropicResumptionTokens = tokens
  }
  if (config.anthropicThinkingTitles !== undefined) {
    if (providerName !== 'anthropic' || typeof config.anthropicThinkingTitles !== 'boolean') {
      throw new Error('config_anthropic_thinking_titles_invalid')
    }
    if (config.anthropicThinkingTitles) nextProvider.anthropicThinkingTitles = true
    else delete nextProvider.anthropicThinkingTitles
  }
  if (config.requestMode !== undefined) {
    const modeKey = config.requestModeKeyId === undefined ? undefined
      : getProviderApiKeyEntries(nextProvider).find(key => key.id === config.requestModeKeyId)
    if (config.requestModeKeyId !== undefined && !modeKey) throw new Error('config_api_key_unknown')
    const baseUrl = modeKey?.baseUrl ?? nextProvider.baseUrl
    const endpoint = providerRequestEndpointKey(providerName, baseUrl)
    nextProvider.requestModesByEndpoint = {
      ...existingProvider?.requestModesByEndpoint,
      [endpoint]: parseProviderRequestMode(config.requestMode),
    }
    if (nextProvider.requestModeIssues?.invalidEndpointKeys) {
      const { invalidEndpointKeys, ...otherIssues } = nextProvider.requestModeIssues
      const remaining = invalidEndpointKeys.filter(key => key !== endpoint)
      nextProvider.requestModeIssues = remaining.length ? { ...otherIssues, invalidEndpointKeys: remaining }
        : Object.keys(otherIssues).length ? otherIssues : undefined
    }
    resolveProviderRequestMode(providerName, { ...nextProvider, baseUrl })
  }
  if (nextProvider.modelAllowlistMode === 'explicit' && nextProvider.modelPolicy?.selection) {
    const { selection: _subscription, ...preferences } = nextProvider.modelPolicy
    nextProvider.modelPolicy = preferences
  }
  applyLocalRuntimeUpdate(nextProvider, existingProvider, config)
  checkRuntimeChange(config, existingProvider)
  currentConfig.providers[providerName] = nextProvider
  if (config.initializeChatDefaults === true && !currentConfig.account?.firstRunCompleted) {
    const selected = readModelDirectory(currentConfig, providerName).find(item => item.model === config.model)
    if (!selected?.visible || !selected.capabilities.includes('chat')) throw new Error('provider_chat_default_unavailable')
    // Set only the stock placeholder routes, in the same write as the approved
    // allowlist. Explicit persona, task and auxiliary choices retain priority.
    if (selected.automatic && currentConfig.agentProfiles) {
      currentConfig.agentProfiles = currentConfig.agentProfiles.map(profile => {
        const stock = defaultAgentProfiles.find(item => item.id === profile.id)
        if (!stock || profile.model !== stock.model || profile.backendType !== stock.backendType
          || profile.apiProvider !== stock.apiProvider) return profile
        return { ...profile, model: selected.model, apiProvider: providerName }
      })
    }
  }
  if (providerName !== 'doubao_voice' && (getProviderApiKeyEntries(nextProvider).some((entry) => entry.enabled !== false)
    || config.authType === 'oauth')) {
    currentConfig.activeMode = 'api'
  }
  saveConfigOrThrow(currentConfig, { id: providerName, persistApiKeys: mutateApiKeys })
  const projected = projectProviderConfigForRenderer(providerName, nextProvider, currentConfig.providerApiKeyStoreUnavailable)
  return oauthOwner(providerName)
    ? projectConfigForRenderer(currentConfig).providers[providerName]
    : projected
}

export function applyProviderOAuthLogin(owner: ProviderOAuthId, credentials: ProviderOAuthCredentials) {
  const currentConfig = loadConfig()
  const provider = owner === 'xai' ? xaiChannels(currentConfig.providers).subscription : owner
  const existing = currentConfig.providers[provider]
  const previousEndpoint = existing?.baseUrl
  const activeCredentialId = existing?.activeOAuthCredentialId ?? loadProviderOAuthCredentials(owner)?.credentialId ?? credentials.credentialId
  const activeCredentials = loadProviderOAuthCredentials(owner, activeCredentialId) ?? credentials
  const existingDisplayName = existing?.displayName?.trim()
  const openAICodex = provider === 'openai-codex'
  const oauthAccountId = activeCredentials.accountId?.trim() || existing?.oauthAccountId?.trim()
  currentConfig.providers[provider] = {
    ...existing,
    displayName: existingDisplayName && existingDisplayName !== 'OpenAI Codex OAuth'
      ? existingDisplayName
      : openAICodex ? 'ChatGPT 订阅额度通道' : 'Grok 订阅额度通道',
    authType: 'oauth',
    modelPolicy: existing ? existing.modelPolicy : { selection: { preset: 'current' } },
    ...(oauthAccountId ? { oauthAccountId } : {}),
    oauthExpires: activeCredentials.expires,
    activeOAuthCredentialId: activeCredentials.credentialId,
    baseUrl: isUnreadableProviderRouteEndpoint(previousEndpoint) ? previousEndpoint
      : previousEndpoint?.trim() || (openAICodex ? OPENAI_CODEX_DEFAULT_BASE_URL : XAI_DEFAULT_BASE_URL),
    defaultModel: existing?.defaultModel ?? (openAICodex ? OPENAI_CODEX_MODEL : XAI_DEFAULT_MODEL),
  }
  currentConfig.activeMode = 'api'
  saveConfigOrThrow(currentConfig, { id: provider, persistApiKeys: false })
  return projectConfigForRenderer(currentConfig).providers[provider]
}

export function removeProviderOAuthAccount(owner: ProviderOAuthId, rawCredentialId: unknown) {
  const credentialId = boundedRequiredString(rawCredentialId, 'provider_oauth_identity_invalid', 512)
  const removed = loadProviderOAuthCredentials(owner, credentialId)
  const config = loadConfig()
  const provider = owner === 'xai' ? xaiChannels(config.providers).subscription : owner
  if (!removed) return projectConfigForRenderer(config).providers[provider]
  const previous = config.providers[provider]
  const remaining = listProviderOAuthCredentials(owner).filter(account => account.credentialId !== credentialId)
  const orderedRemaining = [...(previous?.oauthAccounts ?? []).map(item => remaining.find(account => account.credentialId === item.id)).filter(account => account !== undefined), ...remaining.filter(account => !previous?.oauthAccounts?.some(item => item.id === account.credentialId))]
  const active = previous?.activeOAuthCredentialId === credentialId || !previous?.activeOAuthCredentialId
    ? orderedRemaining.find(account => previous?.oauthAccounts?.find(item => item.id === account.credentialId)?.enabled !== false)
    : remaining.find(account => account.credentialId === previous.activeOAuthCredentialId)
  config.providers[provider] = { ...previous, oauthAccounts: previous?.oauthAccounts?.filter(account => account.id !== credentialId), activeOAuthCredentialId: active?.credentialId, oauthAccountId: active?.accountId, oauthExpires: active?.expires }
  removeProviderOAuthCredentials(owner, credentialId)
  try { saveConfigOrThrow(config, { id: provider, persistApiKeys: false }) } catch (error) { saveProviderOAuthCredentials(removed); throw error }
  return projectConfigForRenderer(config).providers[provider]
}

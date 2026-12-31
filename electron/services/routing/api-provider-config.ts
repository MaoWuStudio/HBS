// SPDX-License-Identifier: MPL-2.0
import { localOptionsFor, localEndpoint } from '../providers/local/runtime-options'
import { modelOutputLimit } from '@shared/providers/modelDirectory'
import { bailianTokenPlanQuotaGroup, isBailianTokenPlanEndpoint } from '@shared/providers/capabilities/qwen'
import type { PersonaSamplingParameters } from '@shared/agents/agentProfiles'
import { createHash } from 'node:crypto'
import {
  getActiveProviderApiKeyEntry,
  getProviderApiKeyEntries,
  loadConfig,
  saveConfigOrThrow,
  type AppConfig,
  type ApiProviderConfig,
  type ResolvedProviderApiKeyEntry,
} from '../config/config-store'
import { decideProviderModel } from '../providers/catalog/model-admission'
import { projectPromptCacheSettings } from '../config/provider-prompt-cache'
import type { ProviderConfig } from '../ai/types'
import { normalizeProtocolAdapterId } from '@shared/providers/providerAdapterContracts'
import type { ProviderCredentialSelection } from '../ai/provider-manager-credential-routing'
import { selectProviderCredential } from '../providers/auth/provider-credential-pool-service'
import type { PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import { listProviderOAuthCredentials, loadProviderOAuthCredentials } from '../providers/auth/provider-auth-store'
import type {
  ProviderOAuthCredentials,
  ProviderOAuthId,
} from '../providers/auth/provider-oauth'
import { OPENAI_CODEX_PROVIDER_ID } from '../providers/auth/openai-codex-oauth'
import { oauthOwner, xaiChannels } from '@shared/providers/providerOAuth'
import {
  createXaiOAuthFetch,
  XAI_OAUTH_SDK_DUMMY_KEY,
} from '../providers/auth/xai-oauth-fetch'
import {
  OPENAI_CODEX_DEFAULT_BASE_URL,
  OPENAI_CODEX_MODEL,
  XAI_DEFAULT_BASE_URL,
  XAI_DEFAULT_MODEL,
  isUnreadableProviderRouteEndpoint,
  resolveProviderRouteBaseUrl,
  type ProviderRouteEndpoint,
} from '@shared/providers/providerDefaults'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { rememberVertexPoolEndpoints } from '../providers/google-generate-content/continuation'
import { allowsKeylessProviderAccess } from '@shared/providers/providerSourceKind'
import { resolveSavedModelCapabilities } from '../providers/capabilities/model-input-capabilities'
import {
  resolveCredentialRequestMode,
  resolveProviderRequestMode,
} from '@shared/providers/providerRequestMode'

function resolveProviderVisionOverrides(
  providerConfig: ApiProviderConfig | undefined,
  endpoint: string | undefined,
  model: string | undefined,
): Pick<ProviderConfig, 'visionCapabilityOverride' | 'visionMediaTypesOverride' | 'modelCapabilityOverrides' | 'imageRequestMaxBytes' | 'finalOutputJsonSchemaCapabilityOverride'> {
  const overrides = resolveSavedModelCapabilities(providerConfig, endpoint, model)
  return {
    ...(Object.keys(overrides).length && { modelCapabilityOverrides: overrides }),
    ...(overrides.image && { visionCapabilityOverride: overrides.image }),
    ...(overrides.mediaTypes && { visionMediaTypesOverride: overrides.mediaTypes }),
    ...(overrides.imageRequestMaxBytes && { imageRequestMaxBytes: overrides.imageRequestMaxBytes }),
    ...(overrides.strictJson && overrides.strictJson !== 'unknown' && { finalOutputJsonSchemaCapabilityOverride: overrides.strictJson === 'supported' }),
  }
}

function persistOAuthStatus(credentials: ProviderOAuthCredentials) {
  try {
    const current = loadConfig()
    const id = credentials.provider === 'xai' ? xaiChannels(current.providers).subscription : credentials.provider
    const existing = current.providers[id]
    // Recheck the chosen auth type and account after the refresh. This is
    // display metadata for the already persisted credential.
    if (existing?.authType !== 'oauth') return
    const active = existing.activeOAuthCredentialId ?? loadProviderOAuthCredentials(credentials.provider)?.credentialId
    if (active !== credentials.credentialId) return
    const oauthAccountId = credentials.accountId?.trim() || existing.oauthAccountId
    current.providers[id] = {
      ...existing,
      ...(oauthAccountId ? { oauthAccountId } : {}),
      oauthExpires: credentials.expires,
    }
    saveConfigOrThrow(current, { id, persistApiKeys: false })
  } catch { console.warn('[Provider] Could not update OAuth display metadata.') }
}

function resolveOAuthProviderConfig(
  provider: ProviderOAuthId | 'grok_subscription',
  model: string | undefined,
  config: Pick<AppConfig, 'providers'>,
  credentialId?: string,
): ProviderConfig | null {
  const providerConf = config.providers[provider]
  if (providerConf?.authType !== 'oauth') return null
  const owner = oauthOwner(provider)
  if (!owner) return null
  const credentials = loadProviderOAuthCredentials(owner, credentialId ?? providerConf.activeOAuthCredentialId)
  if (!credentials) return null
  const requestMode = resolveProviderRequestMode(provider, providerConf)

  if (provider === OPENAI_CODEX_PROVIDER_ID) {
    const baseUrl = resolveProviderRouteBaseUrl(provider, providerConf.baseUrl)
      ?? OPENAI_CODEX_DEFAULT_BASE_URL
    const selectedModel = model || providerConf.defaultModel || OPENAI_CODEX_MODEL
    const visionOverrides = resolveProviderVisionOverrides(providerConf, baseUrl, selectedModel)
    return {
      provider,
      authToken: credentials.access,
      oauthCredentials: credentials,
      onOauthCredentialsUpdated: persistOAuthStatus,
      credentialIdentity: `oauth:${credentials.credentialId}`,
      baseUrl,
      model: selectedModel,
      ...(providerConf.temperature !== undefined ? { temperature: providerConf.temperature } : {}),
      maxTokens: providerConf.maxTokens,
      ...visionOverrides,
    }
  }

  const baseUrl = resolveProviderRouteBaseUrl(provider, providerConf.baseUrl) ?? XAI_DEFAULT_BASE_URL
  const selectedModel = model || providerConf.defaultModel || XAI_DEFAULT_MODEL
  const visionOverrides = resolveProviderVisionOverrides(providerConf, baseUrl, selectedModel)
  return {
    provider,
    // The OpenAI SDK requires a non-empty key even though the injected fetch
    // replaces its Authorization header with the current OAuth bearer.
    apiKey: XAI_OAUTH_SDK_DUMMY_KEY,
    authToken: credentials.access,
    oauthCredentials: credentials,
    onOauthCredentialsUpdated: persistOAuthStatus,
    credentialIdentity: `oauth:${credentials.credentialId}`,
    providerFetch: createXaiOAuthFetch({
      credentialId: credentials.credentialId,
      onCredentialsUpdated: persistOAuthStatus,
    }),
    baseUrl,
    model: selectedModel,
    ...(providerConf.temperature !== undefined ? { temperature: providerConf.temperature } : {}),
    maxTokens: providerConf.maxTokens,
    ...visionOverrides,
    ...(requestMode === 'non_streaming' ? { requestMode } : {}),
  }
}

function keyRouteBinding(provider: string, channelBaseUrl: ProviderRouteEndpoint | undefined, credential: ResolvedProviderApiKeyEntry, credentialCount: number): string | undefined {
  try {
    const baseUrl = resolveProviderCredentialRouteBaseUrl({ provider, channelBaseUrl, credential, credentialCount })
    if (baseUrl) return createHash('sha256').update(JSON.stringify([baseUrl, credential.apiKey])).digest('hex')
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'provider_endpoint_invalid') throw error
  }
  return undefined
}

/** A changed channel cannot bind newly supplied credentials to the turn's frozen destination. */
function captureTurnRouteExclusions(provider: string, channel: ApiProviderConfig) {
  const original = channel.baseUrl
  const owner = oauthOwner(provider)
  if (channel.authType === 'oauth' && owner) {
    const admitted = new Set(listProviderOAuthCredentials(owner).filter(account =>
      channel.oauthAccounts?.find(entry => entry.id === account.credentialId)?.enabled !== false).map(account => account.credentialId))
    return (live: ApiProviderConfig, exclude: readonly string[]) => {
      if (live.baseUrl === original) return exclude
      const readable = !isUnreadableProviderRouteEndpoint(live.baseUrl)
      if (readable && resolveProviderRouteBaseUrl(provider, live.baseUrl) === resolveProviderRouteBaseUrl(provider, original)) return exclude
      return [...exclude, ...listProviderOAuthCredentials(owner).map(account => account.credentialId).filter(id => !readable || !admitted.has(id))]
    }
  }
  const originalKeys = getProviderApiKeyEntries(channel)
  const admitted = new Map(originalKeys.filter(key => key.enabled !== false).map(key =>
    [key.id, keyRouteBinding(provider, original, key, originalKeys.length)]))
  return (live: ApiProviderConfig, exclude: readonly string[]) => {
    if (live.baseUrl === original) return exclude
    const liveKeys = getProviderApiKeyEntries(live)
    const unbound = liveKeys.filter(key => {
      const current = keyRouteBinding(provider, live.baseUrl, key, liveKeys.length)
      const frozen = keyRouteBinding(provider, original, key, liveKeys.length)
      return !current || !frozen || (frozen !== current && frozen !== admitted.get(key.id))
    })
    return [...exclude, ...unbound.map(key => key.id)]
  }
}

export function resolveApiProviderConfig(
  providerName: string | undefined,
  model: string | undefined,
  config: AppConfig,
  sessionId?: string,
  sampling?: PersonaSamplingParameters,
): ProviderConfig | null {
  if (!providerName) return null
  const channel = config.providers[providerName]
  if (!channel || !decideProviderModel(providerName, channel, model || channel.defaultModel || '', 'chat').available) return null
  const adapterId = normalizeProtocolAdapterId(channel.protocolAdapterId)
  const { maxOutputTokens = modelOutputLimit(channel, model || channel.defaultModel), ...parameters } = sampling ?? {}
  const runtime = !adapterId && channel.authType !== 'oauth' ? channel.localRuntime : undefined
  const local = (resolved: ProviderConfig): Partial<ProviderConfig> => {
    if (!runtime) return {}
    // Per-key alternate routes must never inherit a local executable or local sampling profile.
    if (localEndpoint(resolved.baseUrl) !== localEndpoint(channel.baseUrl)) throw new Error('local_endpoint_changed')
    const options = localOptionsFor(runtime, resolved.model ?? '')
    return {
      localRuntime: runtime,
      ...(options?.temperature !== undefined && { temperature: options.temperature }),
      ...(options?.topP !== undefined && { topP: options.topP }),
      ...(runtime.engine === 'ollama' && { openaiProtocol: 'chat_completions', modelProtocols: {} }),
    }
  }
  const withTurnSettings = (resolved: ProviderConfig | null) => resolved && ({
    ...(sessionId && { modelPolicyIssue: () => {
      const live = loadConfig().providers[providerName]
      return live ? decideProviderModel(providerName, live, resolved.model ?? '', 'chat').reason : 'channel_unavailable'
    } }),
    ...resolved, ...(adapterId ? { protocolAdapterId: adapterId } : {}), ...parameters,
    ...local(resolved),
    ...(maxOutputTokens === undefined ? {} : { maxTokens: maxOutputTokens }),
  })
  const liveOverrides = (baseUrl: string | undefined, modelId: string | undefined) =>
    () => resolveSavedModelCapabilities(loadConfig().providers[providerName], baseUrl, modelId)
  const keyless = resolveKeylessProviderConfig(providerName, model, config)
  if (keyless) return withTurnSettings(sessionId ? { ...keyless, liveModelOverrides: liveOverrides(keyless.baseUrl, keyless.model) } : keyless)
  // Admission needs a protocol/capability snapshot, but allocating a session's
  // round-robin identity belongs to the first actual model sampling.
  const selected = resolveCredentialConfig(providerName, model, config)
  if (!sessionId) return withTurnSettings(selected?.config ?? null)
  const providerConf = config.providers[providerName]
  if (!providerConf) return null
  const owner = oauthOwner(providerName)
  const configuredId = providerConf.authType === 'oauth'
    ? providerConf.activeOAuthCredentialId
      ?? (owner ? loadProviderOAuthCredentials(owner)?.credentialId : undefined)
    : providerConf.activeApiKeyId ?? getActiveProviderApiKeyEntry(providerConf)?.id
  // A configured but temporarily exhausted pool is still admitted so Core can
  // retain an explicit recoverable sampling failure, rather than lose the turn
  // behind a misleading "provider not configured" admission error.
  const initial = withTurnSettings(selected?.config ?? (configuredId ? resolveSelectedCredentialConfig(providerName, model, config, configuredId, true) : null))
  if (!initial) return null
  const routeExclusions = captureTurnRouteExclusions(providerName, providerConf)
  const admittedChannelBaseUrl = isUnreadableProviderRouteEndpoint(providerConf.baseUrl)
    ? providerConf.baseUrl
    : resolveProviderRouteBaseUrl(providerName, providerConf.baseUrl) ?? providerConf.baseUrl
  const initialCredentialId = selected?.credentialId ?? configuredId!
  let unavailableState: { retryAt?: number } = {}
  const selectForRequest = (exclude: readonly string[], pinLegacyContinuation = false): ProviderCredentialSelection | null => {
    unavailableState = {}
    const live = loadConfig()
    const liveProvider = live.providers[providerName]
    if (!liveProvider || !decideProviderModel(providerName, liveProvider, initial.model ?? '', 'chat').available || (liveProvider.authType === 'oauth') !== Boolean(initial.oauthCredentials)) return null
    // A pending pre-pool provider action continues on its admitted legacy route.
    // The pool service still enforces enablement/health and records assignment;
    // this request-local manual constraint never changes the saved strategy.
    const samplingProvider: ApiProviderConfig = {
      ...liveProvider, baseUrl: admittedChannelBaseUrl,
      ...(pinLegacyContinuation ? {
        keyRotationMode: 'manual',
        ...(initial.oauthCredentials ? { activeOAuthCredentialId: initialCredentialId } : { activeApiKeyId: initialCredentialId }),
      } : {}),
    }
    const current = resolveCredentialConfig(providerName, initial.model, {
      ...live, providers: { ...live.providers, [providerName]: samplingProvider },
    }, sessionId, routeExclusions(liveProvider, exclude), selection => { unavailableState = selection })
    if (!current) return null
    const next = current.config
    if (runtime && next.baseUrl !== initial.baseUrl) return null
    const sameCredential = initial.oauthCredentials
      ? next.oauthCredentials?.credentialId === initial.oauthCredentials.credentialId
      : !next.oauthCredentials && next.apiKey === initial.apiKey && next.authToken === initial.authToken && next.baseUrl === initial.baseUrl
    const fixed = samplingProvider.keyRotationMode !== 'failover' && samplingProvider.keyRotationMode !== 'round_robin'
    const singleCredential = !fixed && (samplingProvider.authType === 'oauth'
      ? owner && listProviderOAuthCredentials(owner)
        .filter(account => samplingProvider.oauthAccounts?.find(entry => entry.id === account.credentialId)?.enabled !== false).length === 1
      : getProviderApiKeyEntries(samplingProvider).filter(entry => entry.enabled !== false).length === 1)
    const {
      requestMode: _initialRequestMode,
      modelCapabilityOverrides: _initialOverrides,
      imageRequestMaxBytes: _initialBytes,
      finalOutputJsonSchemaCapabilityOverride: _initialSchema,
      visionCapabilityOverride: _initialVisionCapability,
      visionMediaTypesOverride: _initialVisionMediaTypes,
      ...admittedTurnConfig
    } = initial
    const keys = !initial.protocolAdapterId && !next.oauthCredentials && isBailianTokenPlanEndpoint(next.baseUrl)
      ? getProviderApiKeyEntries(samplingProvider) : []
    const key = keys.find(entry => entry.id === current.credentialId)
    const group = key && bailianTokenPlanQuotaGroup(samplingProvider, key)
    return { ...current,
      ...(group && { sharedQuotaCredentialIds: keys.filter(entry =>
        entry.id !== current.credentialId && bailianTokenPlanQuotaGroup(samplingProvider, entry) === group).map(entry => entry.id) }),
      // Compatibility permission, not a claim about the origin of old bytes.
      preserveLegacyContinuations: sameCredential && (fixed || singleCredential),
      config: {
        ...admittedTurnConfig,
        baseUrl: next.baseUrl,
        ...(next.requestMode ? { requestMode: next.requestMode } : {}),
        ...resolveProviderVisionOverrides(liveProvider, next.baseUrl, next.model),
        liveModelOverrides: liveOverrides(next.baseUrl, next.model),
        apiKey: next.apiKey,
        apiKeyEntryId: next.apiKeyEntryId,
        authToken: next.authToken,
        oauthCredentials: next.oauthCredentials,
        credentialIdentity: next.credentialIdentity,
        providerFetch: next.providerFetch,
        onOauthCredentialsUpdated: next.onOauthCredentialsUpdated,
      },
    }
  }
  return {
    ...initial,
    credentialRouting: {
      get staticSingleCredential(): boolean {
        if (initial.oauthCredentials || initial.providerFetch || !initial.apiKey) return false
        const live = loadConfig()
        const liveProvider = live.providers[providerName]
        if (!liveProvider || liveProvider.authType === 'oauth') return false
        const fixedOrSingle = (liveProvider.keyRotationMode !== 'failover' && liveProvider.keyRotationMode !== 'round_robin')
          || getProviderApiKeyEntries(liveProvider).filter(entry => entry.enabled !== false).length === 1
        if (!fixedOrSingle) return false
        const current = resolveCredentialConfig(providerName, initial.model, live)?.config
        return Boolean(current?.apiKey) && current!.apiKey === initial.apiKey && current!.baseUrl === initial.baseUrl
      },
      select: (exclude) => selectForRequest(exclude),
      selectForLegacyContinuation: (exclude) => selectForRequest(exclude, true),
      unavailable: () => unavailableState,
    },
  }
}

function resolveCredentialConfig(
  providerName: string,
  model: string | undefined,
  config: AppConfig,
  sessionId?: string,
  exclude?: readonly string[],
  onUnavailable?: (selection: { retryAt?: number }) => void,
): ProviderCredentialSelection | null {
  const providerConf = config.providers[providerName]
  if (!providerConf) return null
  const canFailover = providerConf.keyRotationMode === 'failover' || providerConf.keyRotationMode === 'round_robin'
  const excluded = new Set(exclude)
  for (;;) {
    const selection = selectProviderCredential(providerName, providerConf, sessionId, { exclude: [...excluded] })
    if (!selection.credentialId || excluded.has(selection.credentialId)) { onUnavailable?.(selection); return null }
    try {
      const resolved = resolveSelectedCredentialConfig(providerName, model, config, selection.credentialId)
      return resolved ? { ...selection, credentialId: selection.credentialId, config: resolved } : null
    } catch (error) {
      if (!canFailover || !(error instanceof Error) || error.message !== 'provider_endpoint_invalid'
        || isUnreadableProviderRouteEndpoint(providerConf.baseUrl)) {
        throw error
      }
      excluded.add(selection.credentialId)
    }
  }
}

export function resolveSelectedCredentialConfig(providerName: string, model: string | undefined, config: Pick<AppConfig, 'providers'>, credentialId: string, bootstrapOnly = false): ProviderConfig | null {
  const providerConf = config.providers[providerName]
  if (providerConf.authType === 'oauth') {
    resolveProviderRequestMode(providerName, providerConf)
    if (providerName !== OPENAI_CODEX_PROVIDER_ID && providerName !== 'xai' && providerName !== 'grok_subscription') return null
    return resolveOAuthProviderConfig(providerName, model, config, credentialId)
  }
  const entries = getProviderApiKeyEntries(providerConf)
  if (providerName === 'google-vertex') rememberVertexPoolEndpoints(providerConf.baseUrl, entries)
  const activeApiKey = entries.find(entry => entry.id === credentialId && (bootstrapOnly || entry.enabled !== false))
  if (!activeApiKey?.apiKey) {
    resolveProviderRequestMode(providerName, providerConf)
    return null
  }

  const baseUrl = resolveProviderCredentialRouteBaseUrl({
    provider: providerName,
    channelBaseUrl: providerConf.baseUrl,
    credential: activeApiKey,
    credentialCount: entries.length,
  })
  const requestMode = resolveCredentialRequestMode(providerName, providerConf, activeApiKey, baseUrl)
  const selectedModel = model || providerConf.defaultModel
  const visionOverrides = resolveProviderVisionOverrides(providerConf, baseUrl, selectedModel)

  return {
    provider: providerName,
    apiKey: activeApiKey.apiKey,
    apiKeyEntryId: activeApiKey.id,
    ...(providerConf.openaiProtocol ? { openaiProtocol: providerConf.openaiProtocol } : {}),
    ...(providerConf.modelProtocols && Object.keys(providerConf.modelProtocols).length > 0
      ? { modelProtocols: { ...providerConf.modelProtocols } } : {}),
    ...projectPromptCacheSettings(providerName, providerConf, providerConf.authType),
    ...(providerName === 'anthropic' && providerConf.anthropicThinkingTitles === true ? { anthropicThinkingTitles: true } : {}),
    ...(providerName === 'anthropic' && providerConf.anthropicResumptionTokens
      ? { anthropicResumptionTokens: providerConf.anthropicResumptionTokens } : {}),
    // A future, unreadable Chat value is not a legacy shared preference.
    ...(providerName === 'openai' && providerConf.openaiChatPromptCacheTtlUnavailable && !providerConf.openaiChatPromptCacheTtl
      ? { openaiChatPromptCacheTtl: '30m' as const } : {}),
    ...(requestMode === 'non_streaming' ? { requestMode: 'non_streaming' as const } : {}),
    baseUrl,
    model: selectedModel,
    ...(providerConf.temperature !== undefined ? { temperature: providerConf.temperature } : {}),
    maxTokens: providerConf.maxTokens,
    ...visionOverrides,
  }
}

/**
 * A local OpenAI-compatible service with no enabled key runs keyless: it has no
 * credential pool to route, and its requests carry no credentials. An enabled
 * key always wins and goes through the pool.
 */
function resolveKeylessProviderConfig(providerName: string, model: string | undefined, config: AppConfig): ProviderConfig | null {
  const providerConf = config.providers[providerName]
  if (!providerConf || providerConf.authType === 'oauth' || getProviderApiKeyEntries(providerConf).some(key => key.enabled !== false)) return null
  const baseUrl = resolveProviderRouteBaseUrl(providerName, providerConf.baseUrl)
  if (!allowsKeylessProviderAccess(providerName, providerConf.authType, baseUrl)) return null
  const selectedModel = model || providerConf.defaultModel
  return {
    provider: providerName,
    keyless: true,
    ...(providerConf.openaiProtocol ? { openaiProtocol: providerConf.openaiProtocol } : {}),
    ...(providerConf.modelProtocols && Object.keys(providerConf.modelProtocols).length > 0
      ? { modelProtocols: { ...providerConf.modelProtocols } } : {}),
    ...(resolveProviderRequestMode(providerName, providerConf) === 'non_streaming' ? { requestMode: 'non_streaming' as const } : {}),
    baseUrl,
    model: selectedModel,
    ...(providerConf.temperature !== undefined ? { temperature: providerConf.temperature } : {}),
    maxTokens: providerConf.maxTokens,
    ...resolveProviderVisionOverrides(providerConf, baseUrl, selectedModel),
  }
}

/** Capture an independent reviewer provider using the same Host credential owner as normal chat. */
export function resolveApprovalReviewerProvider(input: {
  selection: PermissionApprovalSettings['reviewerModel']
  executionRoute: Readonly<DirectModelExecutionRoute>
  providerConfig: ProviderConfig
  config: AppConfig
}): { executionRoute: Readonly<DirectModelExecutionRoute>; providerConfig: ProviderConfig } {
  if (!input.selection) {
    if (!input.providerConfig.credentialRouting) return { executionRoute: input.executionRoute, providerConfig: input.providerConfig }
    const { credentialRouting: _routing, ...providerConfig } = input.providerConfig
    return { executionRoute: input.executionRoute, providerConfig }
  }
  const { providerId, modelId } = input.selection
  const providerConfig = resolveApiProviderConfig(providerId, modelId, input.config)
  if (!providerConfig) throw new Error('approval_reviewer_model_unavailable')
  return { executionRoute: Object.freeze({ kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId, modelId }), providerConfig }
}

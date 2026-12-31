// SPDX-License-Identifier: MPL-2.0
import { resolveDirectModelProtocol } from './direct-model-protocol'
/**
 * Provider Manager — 管理和切换 AI Provider
 *
 * 根据 backendType 或 provider 名称自动选择正确的后端：
 * - claude_code → 始终走 Claude Code CLI 包装模式
 * - codex → provider-native Codex Agent Runtime
 * - grok_build → third-party Grok Build CLI runtime
 * - openai-codex → OpenAI Codex OAuth 订阅通道
 * - native_agent + API Key → Anthropic SDK 或 OpenAI SDK（直接调 API）
 */

import { ExternalAgentDispatch } from './provider-manager-external-dispatch'
import { governModelExecution } from '../providers/capabilities/model-execution-policy'
import { createProviderImagePreparation } from './provider-manager-image-preparation'
import { resolveProviderRuntimeConfigIdentity } from '../providers/auth/provider-config-identity'
import { bindDirectCredentialScope, createCredentialRoutedHarnessLease, type ProviderCredentialRouting } from './provider-manager-credential-routing'
import type {
  AIProvider,
  ChatParams,
  ChatChunk,
  DirectModelChatParams,
  ProviderConfig,
  ProviderSessionState,
  RoutedChatParams,
} from './types'
import {
  admitHarnessCoreModelDispatch,
  admitHarnessCoreSessionModelLease,
  createHarnessCoreModelDispatchLease,
  type HarnessCoreModelAdmission,
  type HarnessCoreModelDispatchLease,
  type HarnessCoreSessionModelLeaseInput,
} from './provider-manager-harness-core-model'
import {
  createProviderManagerBoundaryErrorStream,
  routedChatBoundaryError,
} from './provider-manager-route-boundary'
import { OpenAICompatibleProvider } from '../providers/openai-compatible/openai-compatible-core'
import { OpenAIResponsesProvider } from '../providers/openai-responses/provider'
import {
  allowedProtocolAdapterBaseProtocols,
  resolveEffectiveChannelProtocolPreference,
  selectedProtocolBaseUrl,
  supportsOpenAIProtocolSelection,
  supportsProtocolAdapterBinding,
} from '@shared/providers/openaiProtocol'
import { normalizeProtocolAdapterId } from '@shared/providers/providerAdapterContracts'
import { readInstalledProviderAdapterProtocolSync } from '../providers/adapters/provider-adapter-registry'
import { AnthropicMessagesProvider } from '../providers/anthropic/anthropic-messages'
import {
  resolveGoogleVertexAnthropicEndpoint,
} from '../providers/anthropic/vertex-anthropic-endpoint'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { GoogleGenerateContentProvider } from '../providers/google-generate-content/provider'
import {
  resolveGoogleGenerateContentEndpoint,
} from '../providers/google-generate-content/endpoint'
import { XaiResponsesProvider } from '../providers/xai/xai-responses-provider'
import { isXaiChannel } from '@shared/providers/providerOAuth'
import { OpenAICodexOAuthProvider } from '../providers/openai-codex/openai-codex-oauth-provider'
import { ClaudeCodeCliProvider } from '../providers/cli/claude-code'
import { ClaudeCodePersistentCliProvider } from '../providers/cli/claude-code-persistent'
import { CodexCliProvider } from '../providers/cli/codex-cli'
import { GrokBuildCliProvider, type GrokBuildToolPermissionRequester } from '../providers/cli/grok-build-cli'
import {
  GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL,
  requireProviderRouteBaseUrl,
  XAI_DEFAULT_BASE_URL,
  XAI_DEFAULT_MODEL,
} from '@shared/providers/providerDefaults'
import { resolveHarnessCoreMigrationScope, type ExecutionRoute } from '@shared/providers/executionRoute'
import type { ProviderToolCallReferenceProtocol } from '@shared/providers/providerToolCallReferenceContract'
import { readClaudeCodeRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import {
  isIssuedApprovalReviewerProviderTransportPolicy,
  type ApprovalReviewerProviderTransportPolicy,
} from '../providers/protocol/approval-reviewer-provider-transport-policy'
import {
  directApiProviderCacheKey,
  snapshotDirectApiProviderConfig,
  createOpenAICompatibleProviderCredentialKeyId,
  type ProviderDispatchCloser,
  debugClaudePersistentManager,
  isClaudePersistentProcessEnabled,
} from './provider-manager-routing'
export {
  createOpenAICompatibleProviderCredentialKeyId,
  isClaudePersistentProcessEnabled,
} from './provider-manager-routing'

type ProviderDispatchCancellation = Pick<ProviderDispatchCloser, 'sessionId' | 'cancel'>

export class ProviderManager {
  private providers = new Map<string, AIProvider>()
  private sessionProviders = new Map<string, AIProvider>()
  private readonly providerSessionOwnerIds = new WeakMap<AIProvider, string>()
  private inFlightProviders = new Map<string, AIProvider>()
  private inFlightProviderCounts = new Map<string, Map<AIProvider, number>>()
  private readonly providerDispatchReservations = new Map<AIProvider, number>()
  private readonly retiredDirectApiProviders = new Set<AIProvider>()
  private activeProvider: AIProvider | null = null
  private activeExecutionRoute: ExecutionRoute | null = null
  private sessionExecutionRoutes = new Map<string, ExecutionRoute>()
  private readonly sessionProviderRecency = new Map<string, true>()
  private readonly sessionProvidersAwaitingPersistence = new Set<string>()
  private readonly nativeExecutionProviders = new WeakSet<AIProvider>()
  private readonly directApiProviderConfigs = new WeakMap<AIProvider, Readonly<{
    policyConfig: Readonly<ProviderConfig>
    toolCallReferenceProtocol: ProviderToolCallReferenceProtocol
    provider: string
    baseUrl?: string
    model?: string
    credentialKeyId: string
    imageRequestMaxBytes?: ProviderConfig['imageRequestMaxBytes']
    visionCapabilityOverride?: ProviderConfig['visionCapabilityOverride']
    visionMediaTypesOverride?: ProviderConfig['visionMediaTypesOverride']
  }>>()
  private readonly directApiProviderRuntimeFingerprints = new WeakMap<AIProvider, string>()
  private readonly directApiProviderCredentialRouting = new WeakMap<AIProvider, ProviderCredentialRouting>()
  private readonly activeDispatchClosers = new Set<ProviderDispatchCancellation>()
  private readonly sessionDispatchClosers = new Map<string, Set<ProviderDispatchCancellation>>()

  constructor(private readonly options: Readonly<{
    isSessionDispatchActive?: (sessionId: string) => boolean
    requestGrokBuildToolPermission?: GrokBuildToolPermissionRequester
    /** Main-issued only for the disposable independent Reviewer runtime. */
    approvalReviewerProviderTransportPolicy?: ApprovalReviewerProviderTransportPolicy
  }> = {}) {}

  private directApiProviderRuntimeFingerprint(config: Readonly<ProviderConfig>): string {
    return resolveProviderRuntimeConfigIdentity(config).configRevision
  }

  private openAICodexOAuthRuntimeFingerprint(config: Readonly<ProviderConfig>): string {
    const reviewerTransport = isIssuedApprovalReviewerProviderTransportPolicy(
      this.options.approvalReviewerProviderTransportPolicy,
    )
    // Chat follows same-account token rotation; the disposable Reviewer keeps
    // the exact credential snapshot admitted for its independent turn.
    return resolveProviderRuntimeConfigIdentity(
      config, reviewerTransport ? 'exact_credentials' : 'same_principal',
    ).configRevision
  }

  private isProviderInFlight(provider: AIProvider): boolean {
    if ((this.providerDispatchReservations.get(provider) ?? 0) > 0) return true
    for (const counts of this.inFlightProviderCounts.values()) {
      if ((counts.get(provider) ?? 0) > 0) return true
    }
    return false
  }

  private retainProviderDispatch(provider: AIProvider): void {
    this.providerDispatchReservations.set(
      provider,
      (this.providerDispatchReservations.get(provider) ?? 0) + 1,
    )
  }

  private releaseProviderDispatch(provider: AIProvider): void {
    const remaining = (this.providerDispatchReservations.get(provider) ?? 1) - 1
    if (remaining > 0) {
      this.providerDispatchReservations.set(provider, remaining)
      return
    }
    this.providerDispatchReservations.delete(provider)
    this.disposeRetiredDirectApiProviderIfIdle(provider)
  }

  private retireDirectApiProvider(provider: AIProvider | undefined): void {
    if (!provider) return
    this.retiredDirectApiProviders.add(provider)
    this.disposeRetiredDirectApiProviderIfIdle(provider)
  }

  private disposeRetiredDirectApiProviderIfIdle(provider: AIProvider): void {
    if (
      !this.retiredDirectApiProviders.has(provider)
      || this.isProviderInFlight(provider)
      || [...this.sessionProviders.values()].includes(provider)
      || [...this.providers.values()].includes(provider)
    ) return
    this.retiredDirectApiProviders.delete(provider)
    this.nativeExecutionProviders.delete(provider)
    this.directApiProviderConfigs.delete(provider)
    this.directApiProviderRuntimeFingerprints.delete(provider)
    provider.destroy?.()
  }

  private bindSessionProvider(sessionId: string | undefined, provider: AIProvider): void {
    if (!sessionId) return
    this.sessionProviders.set(sessionId, provider)
    this.providerSessionOwnerIds.set(provider, sessionId)
    this.touchSessionProvider(sessionId)
  }

  private touchSessionProvider(sessionId: string): void {
    this.sessionProviderRecency.delete(sessionId)
    this.sessionProviderRecency.set(sessionId, true)
  }

  private deconfigureDirectApiProvider(providerName: string, sessionId?: string): void {
    const providerKey = directApiProviderCacheKey(providerName, sessionId)
    const provider = this.providers.get(providerKey)
    if (!provider) return
    if (sessionId) {
      this.cancelSessionDispatches(sessionId)
      if (this.sessionProviders.get(sessionId) === provider) {
        this.sessionProviders.delete(sessionId)
      }
      this.sessionExecutionRoutes.delete(sessionId)
      this.sessionProviderRecency.delete(sessionId)
      this.sessionProvidersAwaitingPersistence.delete(sessionId)
      provider.stop(sessionId)
    } else {
      provider.stop()
    }
    this.providers.delete(providerKey)
    if (this.activeProvider === provider) {
      this.activeProvider = null
      this.activeExecutionRoute = null
    }
    this.retireDirectApiProvider(provider)
  }
  /**
   * 按 backendType 切换到 CLI Provider
   *
   * claude_code 始终包装本地 Claude Code CLI，
   * Anthropic API Key 只用于独立的 API Provider，不会改变 claude_code 后端。
   */
  configureForBackend(
    backendType: 'claude_code' | 'codex' | 'grok_build',
    model?: string,
    sessionId?: string,
    persistedState?: ProviderSessionState | null,
  ) {
    if (
      backendType !== 'claude_code'
      && backendType !== 'codex'
      && backendType !== 'grok_build'
    ) {
      if (sessionId) {
        this.sessionProviders.delete(sessionId)
        this.sessionExecutionRoutes.delete(sessionId)
        this.sessionProviderRecency.delete(sessionId)
        this.sessionProvidersAwaitingPersistence.delete(sessionId)
      }
      this.activeProvider = null
      this.activeExecutionRoute = null
      throw new Error(`[ProviderManager] Unsupported CLI backend: ${String(backendType)}`)
    }
    const sessionScope = sessionId ?? 'global'

    switch (backendType) {
      case 'claude_code': {
        const usePersistent = isClaudePersistentProcessEnabled()
        debugClaudePersistentManager('configureForBackend', {
          sessionId: sessionId ?? null,
          model: model ?? null,
          mode: usePersistent ? 'persistent' : 'spawn',
        })
        const provider = this.getClaudeSubscriptionProvider(model, sessionScope, usePersistent)
        this.bindSessionProvider(sessionId, provider)
        this.restoreProviderState(provider, backendType, model, persistedState)
        this.activeProvider = provider
        console.log(
          `[ProviderManager] Claude Code → ${usePersistent ? '常驻 CLI' : 'CLI'} 包装模式:`,
          model,
        )
        break
      }
      case 'codex': {
        // Codex CLI app-server 是完整的 provider-native Agent Runtime；
        // OpenAI API/OAuth provider 仍是独立的 model API 通道。
        const cliKey = `cli-codex-${model ?? 'default'}-${sessionScope}`
        let cliProvider = this.providers.get(cliKey) as CodexCliProvider | undefined
        if (!cliProvider) {
          cliProvider = new CodexCliProvider(model)
          this.providers.set(cliKey, cliProvider)
        }
        this.bindSessionProvider(sessionId, cliProvider)
        this.restoreProviderState(cliProvider, backendType, model, persistedState)
        this.activeProvider = cliProvider
        console.log('[ProviderManager] Codex → CLI 模式 (使用本地 Codex 登录态):', model)
        break
      }
      case 'grok_build': {
        const cliKey = `cli-grok-build-${model ?? 'default'}-${sessionScope}`
        let cliProvider = this.providers.get(cliKey) as GrokBuildCliProvider | undefined
        if (!cliProvider) {
          cliProvider = new GrokBuildCliProvider(model, { requestToolPermission: this.options.requestGrokBuildToolPermission })
          this.providers.set(cliKey, cliProvider)
        }
        this.bindSessionProvider(sessionId, cliProvider)
        this.restoreProviderState(cliProvider, backendType, model, persistedState)
        this.activeProvider = cliProvider
        console.log('[ProviderManager] Grok Build → ACP CLI mode:', model)
        break
      }
    }
  }

  /**
   * Main-owned execution boundary. Direct models use Host credentials;
   * external agents use their runtime-owned authentication and transport.
   */
  configureForExecutionRoute(
    route: ExecutionRoute,
    options: Readonly<{
      providerConfig?: ProviderConfig | null
      sessionId?: string
      persistedState?: ProviderSessionState | null
    }> = {},
  ) {
    if (route.kind === 'external_agent') {
      this.configureForBackend(
        route.runtimeId,
        route.modelId,
        options.sessionId,
        options.persistedState,
      )
    } else {
      const providerConfig = options.providerConfig
      if (!providerConfig) {
        throw new Error('[ProviderManager] Direct model route requires a Host-resolved provider config.')
      }
      const configuredProvider = providerConfig.provider.trim().toLowerCase()
      if (configuredProvider !== route.providerId) {
        throw new Error(
          `[ProviderManager] Direct model route/provider mismatch: route=${route.providerId}, config=${configuredProvider}`,
        )
      }
      if (
        route.modelId
        && providerConfig.model
        && providerConfig.model !== route.modelId
      ) {
        throw new Error(
          `[ProviderManager] Direct model route/model mismatch: route=${route.modelId}, config=${providerConfig.model}`,
        )
      }
      const resolvedConfig = route.modelId && !providerConfig.model
        ? { ...providerConfig, model: route.modelId }
        : providerConfig
      if (!this.configureForApiProvider(resolvedConfig, options.sessionId)) {
        throw new Error(
          `[ProviderManager] Direct model provider could not be configured: ${route.providerId}`,
        )
      }
    }

    this.activeExecutionRoute = route
    if (options.sessionId) this.sessionExecutionRoutes.set(options.sessionId, route)
  }

  /** 配置 API Provider（API Key 或 OAuth 模式） */
  configure(config: ProviderConfig) {
    return this.configureForApiProvider(config)
  }

  configureForApiProvider(rawConfig: ProviderConfig, sessionId?: string): boolean {
    let config = snapshotDirectApiProviderConfig(rawConfig) as ProviderConfig
    const policyConfig = config
    const providerName = (config.provider || 'anthropic').toLowerCase()
    const adapterId = normalizeProtocolAdapterId(config.protocolAdapterId)
    if (adapterId && !supportsProtocolAdapterBinding(providerName)) {
      throw new Error('This channel does not support protocol adapters.')
    }
    const adapterProtocol = adapterId ? readInstalledProviderAdapterProtocolSync(adapterId) : undefined
    if (adapterProtocol && !allowedProtocolAdapterBaseProtocols(providerName).includes(adapterProtocol)) {
      throw new Error(`This channel does not support ${adapterProtocol} protocol adapters.`)
    }
    if (config.protocolAdapterId !== adapterId) config = { ...config, protocolAdapterId: adapterId }
    if (!adapterId) {
      const effectiveProtocol = supportsOpenAIProtocolSelection(providerName)
        ? resolveEffectiveChannelProtocolPreference({
            provider: providerName,
            baseUrl: config.baseUrl,
            model: config.model,
            openaiProtocol: config.openaiProtocol,
            modelProtocols: config.modelProtocols,
          })
        : config.openaiProtocol
      const baseUrl = selectedProtocolBaseUrl(providerName, config.baseUrl, effectiveProtocol)
      if (baseUrl !== config.baseUrl) config = { ...config, baseUrl }
    }
    if ((adapterProtocol === 'openai-compatible' || (!adapterId && config.openaiProtocol === 'chat_completions')) && providerName === 'minimax') {
      // The settings form may supply the preset's Anthropic URL alongside an explicit Chat selection or OpenAI adapter.
      const endpoint = config.baseUrl?.trim() || 'https://api.minimax.cn/v1'
      config = { ...config, baseUrl: endpoint.replace(/\/anthropic(?:\/v1)?\/?$/iu, '/v1') }
    }

    if (providerName === 'openai-codex') {
      const credentials = config.oauthCredentials
      const credentialId = credentials?.credentialId?.trim()
      const access = credentials?.access?.trim()
      if (
        credentials?.provider !== 'openai-codex'
        || !credentialId
        || credentials.credentialId !== credentialId
        || !access
        || credentials.access !== access
        || config.credentialIdentity !== `oauth:${credentialId}`
        || (Boolean(config.authToken) && config.authToken !== credentials.access)
      ) {
        this.deconfigureDirectApiProvider(providerName, sessionId)
        console.warn('[ProviderManager] OpenAI Codex OAuth owner identity is invalid.')
        return false
      }
      const providerKey = directApiProviderCacheKey(providerName, sessionId)
      const runtimeFingerprint = this.openAICodexOAuthRuntimeFingerprint(config)
      const previousProvider = this.providers.get(providerKey)
      let provider = previousProvider as OpenAICodexOAuthProvider | undefined
      if (
        provider
        && this.nativeExecutionProviders.has(provider)
        && this.directApiProviderRuntimeFingerprints.get(provider) === runtimeFingerprint
      ) {
        // Access and refresh tokens may rotate while the stable OAuth owner remains exact.
        provider.updateConfig(config)
      } else {
        if (previousProvider && this.isProviderInFlight(previousProvider)) {
          console.warn('[ProviderManager] OpenAI Codex provider config changed while its session owner is active.')
          return false
        }
        provider = new OpenAICodexOAuthProvider(config, {
          approvalReviewerProviderTransportPolicy:
            this.options.approvalReviewerProviderTransportPolicy,
        })
        this.providers.set(providerKey, provider)
        this.nativeExecutionProviders.add(provider)
      }
      this.directApiProviderRuntimeFingerprints.set(provider, runtimeFingerprint)
      this.directApiProviderConfigs.set(provider, Object.freeze({
        policyConfig,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        toolCallReferenceProtocol: 'openai-responses',
        provider: providerName,
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
        ...(config.model ? { model: config.model } : {}),
        credentialKeyId: config.credentialIdentity,
        ...(config.visionCapabilityOverride
          ? { visionCapabilityOverride: config.visionCapabilityOverride }
          : {}),
        ...(config.visionMediaTypesOverride !== undefined
          ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
          : {}),
      }))
      if (config.credentialRouting) this.directApiProviderCredentialRouting.set(provider, config.credentialRouting)
      this.bindSessionProvider(sessionId, provider)
      this.activeProvider = provider
      if (previousProvider !== provider) this.retireDirectApiProvider(previousProvider)
      console.log('[ProviderManager] 切换到 OpenAI Codex OAuth 订阅通道:', config.model)
      return true
    }

    if (isXaiChannel(providerName)) {
      const credential = config.apiKey || config.authToken
      if (!credential) {
        this.deconfigureDirectApiProvider(providerName, sessionId)
        console.warn('[ProviderManager] xAI provider 缺少 API Key 或 OAuth 登录态，忽略配置')
        return false
      }
      // xAI Responses turns can span several Host tool round-trips. Keep the
      // mutable provider owner scoped to the session so configuring another
      // conversation cannot replace this conversation's auth/endpoint.
      const providerKey = directApiProviderCacheKey(providerName, sessionId)
      const runtimeFingerprint = this.directApiProviderRuntimeFingerprint(config)
      const previousProvider = this.providers.get(providerKey)
      let provider = previousProvider as XaiResponsesProvider | undefined
      if (
        provider
        && this.nativeExecutionProviders.has(provider)
        && this.directApiProviderRuntimeFingerprints.get(provider) === runtimeFingerprint
      ) {
        // Reuse the immutable owner only when the complete runtime snapshot is exact.
      } else {
        if (previousProvider && this.isProviderInFlight(previousProvider)) {
          console.warn('[ProviderManager] xAI provider config changed while its session owner is active.')
          return false
        }
        provider = new XaiResponsesProvider(providerName === 'xai' ? config : { ...config, provider: 'xai' })
        this.providers.set(providerKey, provider)
        this.nativeExecutionProviders.add(provider)
      }
      this.directApiProviderRuntimeFingerprints.set(provider, runtimeFingerprint)
      const transcriptEndpoint = config.baseUrl || XAI_DEFAULT_BASE_URL
      this.directApiProviderConfigs.set(provider, Object.freeze({
        policyConfig,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        toolCallReferenceProtocol: 'openai-responses',
        provider: providerName,
        baseUrl: transcriptEndpoint,
        model: config.model || XAI_DEFAULT_MODEL,
        credentialKeyId: config.credentialIdentity
          ?? createOpenAICompatibleProviderCredentialKeyId({
            provider: providerName,
            endpoint: transcriptEndpoint,
            authenticationMethod: 'bearer_api_key',
            credential,
          }),
        ...(config.visionCapabilityOverride
          ? { visionCapabilityOverride: config.visionCapabilityOverride }
          : {}),
        ...(config.visionMediaTypesOverride !== undefined
          ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
          : {}),
      }))
      this.bindSessionProvider(sessionId, provider)
      this.activeProvider = provider
      if (config.credentialRouting) this.directApiProviderCredentialRouting.set(provider, config.credentialRouting)
      if (previousProvider !== provider) this.retireDirectApiProvider(previousProvider)
      console.log('[ProviderManager] 切换到 xAI OpenAI Responses 通道:', config.model)
      return true
    }

    if (!config.apiKey && !config.keyless) {
      this.deconfigureDirectApiProvider(providerName, sessionId)
      console.warn('[ProviderManager] API provider 缺少 API Key，忽略配置:', providerName)
      return false
    }
    const credentialAuthentication = config.apiKey
      ? { authenticationMethod: 'bearer_api_key', credential: config.apiKey } as const
      : { authenticationMethod: 'none' } as const
    const providerKey = directApiProviderCacheKey(providerName, sessionId)
    const runtimeFingerprint = this.directApiProviderRuntimeFingerprint(config)

    const protocol = resolveDirectModelProtocol(config, adapterProtocol)
    if (protocol === 'anthropic-messages') {
      const previousProvider = this.providers.get(providerKey)
      let provider = previousProvider instanceof AnthropicMessagesProvider ? previousProvider : undefined
      if (
        provider
        && this.nativeExecutionProviders.has(provider)
        && this.directApiProviderRuntimeFingerprints.get(provider) === runtimeFingerprint
      ) {
        // Reuse the immutable owner only when the complete runtime snapshot is exact.
      } else {
        if (previousProvider && this.isProviderInFlight(previousProvider)) {
          console.warn('[ProviderManager] Anthropic provider config changed while its session owner is active.')
          return false
        }
        provider = new AnthropicMessagesProvider(config)
        this.providers.set(providerKey, provider)
        this.nativeExecutionProviders.add(provider)
      }
      this.directApiProviderRuntimeFingerprints.set(provider, runtimeFingerprint)
      let transcriptEndpoint = requireProviderRouteBaseUrl(providerName, config.baseUrl)
      if (providerName === GOOGLE_VERTEX_PROVIDER_ID) {
        try {
          transcriptEndpoint = resolveGoogleVertexAnthropicEndpoint(config).canonicalEndpoint
        } catch {
          // Keep configured baseUrl when endpoint resolution is deferred.
        }
      }
      this.directApiProviderConfigs.set(provider, Object.freeze({
        policyConfig,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        toolCallReferenceProtocol: 'anthropic-messages',
        provider: providerName,
        baseUrl: transcriptEndpoint,
        ...(config.model ? { model: config.model } : {}),
        credentialKeyId: createOpenAICompatibleProviderCredentialKeyId({
          provider: providerName,
          endpoint: transcriptEndpoint,
          ...credentialAuthentication,
        }),
        ...(config.visionCapabilityOverride
          ? { visionCapabilityOverride: config.visionCapabilityOverride }
          : {}),
        ...(config.visionMediaTypesOverride !== undefined
          ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
          : {}),
      }))
      this.bindSessionProvider(sessionId, provider)
      this.activeProvider = provider
      if (previousProvider !== provider) this.retireDirectApiProvider(previousProvider)
      console.log('[ProviderManager] 切换到 Anthropic Messages API 模式:', providerName, config.model)
    } else if (protocol === 'google-generate-content') {
      const previousProvider = this.providers.get(providerKey)
      let provider = previousProvider instanceof GoogleGenerateContentProvider ? previousProvider : undefined
      if (
        provider
        && this.nativeExecutionProviders.has(provider)
        && this.directApiProviderRuntimeFingerprints.get(provider) === runtimeFingerprint
      ) {
        // Reuse the immutable owner only when the complete runtime snapshot is exact.
      } else {
        if (previousProvider && this.isProviderInFlight(previousProvider)) {
          console.warn('[ProviderManager] Google generateContent provider config changed while its session owner is active.')
          return false
        }
        provider = new GoogleGenerateContentProvider(config)
        this.providers.set(providerKey, provider)
        this.nativeExecutionProviders.add(provider)
      }
      this.directApiProviderRuntimeFingerprints.set(provider, runtimeFingerprint)
      let transcriptEndpoint = config.baseUrl || GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL
      try {
        transcriptEndpoint = resolveGoogleGenerateContentEndpoint(config).canonicalEndpoint
      } catch {
        // Keep configured baseUrl when endpoint resolution is deferred.
      }
      this.directApiProviderConfigs.set(provider, Object.freeze({
        policyConfig,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        toolCallReferenceProtocol: 'google-generate-content',
        provider: providerName,
        baseUrl: transcriptEndpoint,
        ...(config.model ? { model: config.model } : {}),
        credentialKeyId: createOpenAICompatibleProviderCredentialKeyId({
          provider: providerName,
          endpoint: transcriptEndpoint,
          ...credentialAuthentication,
        }),
        ...(config.visionCapabilityOverride
          ? { visionCapabilityOverride: config.visionCapabilityOverride }
          : {}),
        ...(config.visionMediaTypesOverride !== undefined
          ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
          : {}),
      }))
      this.bindSessionProvider(sessionId, provider)
      this.activeProvider = provider
      if (previousProvider !== provider) this.retireDirectApiProvider(previousProvider)
      console.log('[ProviderManager] 切换到 Google generateContent 原生 API 模式:', providerName, config.model)
    } else {
      const previousProvider = this.providers.get(providerKey)
      const useOpenAIResponses = protocol === 'openai-responses'
      let provider = (useOpenAIResponses
        ? previousProvider instanceof OpenAIResponsesProvider
        : previousProvider instanceof OpenAICompatibleProvider)
        ? previousProvider
        : undefined
      if (
        provider
        && this.nativeExecutionProviders.has(provider)
        && this.directApiProviderRuntimeFingerprints.get(provider) === runtimeFingerprint
      ) {
        // Reuse the immutable owner only when the complete runtime snapshot is exact.
      } else {
        if (previousProvider && this.isProviderInFlight(previousProvider)) {
          console.warn('[ProviderManager] OpenAI-compatible provider config changed while its session owner is active.')
          return false
        }
        provider = useOpenAIResponses ? new OpenAIResponsesProvider(config) : new OpenAICompatibleProvider(config)
        this.providers.set(providerKey, provider)
        this.nativeExecutionProviders.add(provider)
      }
      this.directApiProviderRuntimeFingerprints.set(provider, runtimeFingerprint)
      const transcriptEndpoint = requireProviderRouteBaseUrl(providerName, config.baseUrl)
      this.directApiProviderConfigs.set(provider, Object.freeze({
        policyConfig,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        toolCallReferenceProtocol: useOpenAIResponses ? 'openai-responses' : 'openai-compatible',
        provider: providerName,
        baseUrl: transcriptEndpoint,
        ...(config.model ? { model: config.model } : {}),
        credentialKeyId: createOpenAICompatibleProviderCredentialKeyId({
          provider: providerName,
          endpoint: transcriptEndpoint,
          ...credentialAuthentication,
        }),
        ...(config.visionCapabilityOverride
          ? { visionCapabilityOverride: config.visionCapabilityOverride }
          : {}),
        ...(config.visionMediaTypesOverride !== undefined
          ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
          : {}),
      }))
      this.bindSessionProvider(sessionId, provider)
      this.activeProvider = provider
      if (previousProvider !== provider) this.retireDirectApiProvider(previousProvider)
      console.log('[ProviderManager] 切换到 OpenAI 兼容模式:', providerName, config.model)
    }
    if (this.activeProvider) {
      if (config.credentialRouting) this.directApiProviderCredentialRouting.set(this.activeProvider, config.credentialRouting)
    }
    return true
  }

  private createHarnessCoreModelLease(
    admission: HarnessCoreModelAdmission,
    imagePreparation?: ReturnType<typeof createProviderImagePreparation>,
  ): HarnessCoreModelDispatchLease {
    const runtimeFingerprint = admission.ok
      ? this.directApiProviderRuntimeFingerprints.get(admission.owner.provider)
      : undefined
    const toolCallReferenceProtocol = admission.ok
      ? this.directApiProviderConfigs.get(admission.owner.provider)?.toolCallReferenceProtocol
      : undefined
    const lease = createHarnessCoreModelDispatchLease({
      admission,
      ...(runtimeFingerprint === undefined
        ? {} : { ownerIdentity: `hbs-direct-model-owner-v1:${runtimeFingerprint}` }),
      ...(toolCallReferenceProtocol === undefined
        ? {} : { toolCallReferenceProtocol }),
      retainProvider: (provider) => this.retainProviderDispatch(provider),
      releaseProvider: (provider) => this.releaseProviderDispatch(provider),
    })
    if (!admission.ok || !imagePreparation) return lease
    const config = this.directApiProviderConfigs.get(admission.owner.provider)?.policyConfig
    if (!config) return lease
    const provider = admission.owner.provider
    return governModelExecution(imagePreparation.wrap(lease, config, admission.boundary, admission.owner.harnessModel,
      provider instanceof OpenAIResponsesProvider || provider instanceof OpenAICodexOAuthProvider
        ? provider.prepareSessionTransport.bind(provider) : undefined), config)
  }

  acquireHarnessCoreModelDispatchLease(
    params: DirectModelChatParams,
  ): HarnessCoreModelDispatchLease {
    const admission = admitHarnessCoreModelDispatch({
      params, providers: this.sessionProviders, executionRoutes: this.sessionExecutionRoutes,
    })
    if (admission.ok && params.sessionId) {
      this.sessionProvidersAwaitingPersistence.add(params.sessionId)
    }
    const imagePreparation = createProviderImagePreparation()
    const lease = this.createHarnessCoreModelLease(admission, imagePreparation)
    return Object.freeze({ ...lease, release: () => { lease.release(); imagePreparation.dispose() } })
  }

  acquireHarnessCoreSessionModelLease(
    input: Readonly<HarnessCoreSessionModelLeaseInput>,
  ): HarnessCoreModelDispatchLease {
    const admission = admitHarnessCoreSessionModelLease({
      request: input,
      providers: this.sessionProviders,
      executionRoutes: this.sessionExecutionRoutes,
    })
    if (admission.ok) this.sessionProvidersAwaitingPersistence.add(input.sessionId)
    const imagePreparation = createProviderImagePreparation()
    const initialLease = this.createHarnessCoreModelLease(admission, imagePreparation)
    const routing = admission.ok ? this.directApiProviderCredentialRouting.get(admission.owner.provider) : undefined
    if (!admission.ok || !initialLease.model || !routing) {
      const config = admission.ok && this.directApiProviderConfigs.get(admission.owner.provider)?.policyConfig
      return Object.freeze({ ...(config ? bindDirectCredentialScope(initialLease, config) : initialLease),
        release: () => { initialLease.release(); imagePreparation.dispose() },
      })
    }
    const boundary = admission.boundary
    const routedLease = createCredentialRoutedHarnessLease({
      provider: boundary.executionRoute.providerId,
      initialLease,
      routing,
      acceptsRequest: (request) => request.sessionId === boundary.sessionId
        && (request.modelId === undefined || request.modelId === boundary.modelIdentity),
      acquire: (config) => {
        // Revalidate the admitted route after tools/awaits; never resurrect a cleared session.
        const current = admitHarnessCoreSessionModelLease({
          request: input, providers: this.sessionProviders, executionRoutes: this.sessionExecutionRoutes,
        })
        if (!current.ok) return this.createHarnessCoreModelLease(current, imagePreparation)
        if (config.provider !== boundary.executionRoute.providerId
            || (boundary.modelIdentity !== undefined && config.model !== boundary.modelIdentity)
            || !this.configureForApiProvider(config, boundary.sessionId)) {
          return Object.freeze({ error: { type: 'error' as const, content: 'The provider request owner changed. Retry when the active request completes.' }, release: () => undefined })
        }
        return this.createHarnessCoreModelLease(admitHarnessCoreSessionModelLease({
          request: input, providers: this.sessionProviders, executionRoutes: this.sessionExecutionRoutes,
        }), imagePreparation)
      },
    })
    return Object.freeze({ ...routedLease, release: () => { routedLease.release(); imagePreparation.dispose() } })
  }

  private reserveExternalProvider(provider: AIProvider, sessionId?: string): () => void {
    this.retainProviderDispatch(provider)
    if (sessionId) {
      this.providerSessionOwnerIds.set(provider, sessionId)
      this.sessionProvidersAwaitingPersistence.add(sessionId)
      const counts = this.inFlightProviderCounts.get(sessionId) ?? new Map<AIProvider, number>()
      counts.set(provider, (counts.get(provider) ?? 0) + 1)
      this.inFlightProviderCounts.set(sessionId, counts)
      this.inFlightProviders.set(sessionId, provider)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (sessionId) {
        const counts = this.inFlightProviderCounts.get(sessionId)
        const remaining = (counts?.get(provider) ?? 1) - 1
        if (remaining > 0) counts?.set(provider, remaining)
        else counts?.delete(provider)
        if (!counts || counts.size === 0) {
          this.inFlightProviderCounts.delete(sessionId)
          this.inFlightProviders.delete(sessionId)
        } else if (this.inFlightProviders.get(sessionId) === provider) {
          this.inFlightProviders.set(sessionId, counts.keys().next().value as AIProvider)
        }
      }
      this.releaseProviderDispatch(provider)
    }
  }

  sendRoutedMessage(params: RoutedChatParams): AsyncGenerator<ChatChunk> {
    const dispatchSessionId = typeof params.sessionId === 'string' && params.sessionId.trim()
      ? params.sessionId
      : undefined
    const configuredRoute = dispatchSessionId
      ? this.sessionExecutionRoutes.get(dispatchSessionId)
      : this.activeExecutionRoute
    const boundaryError = routedChatBoundaryError(params, configuredRoute)
    if (boundaryError) return createProviderManagerBoundaryErrorStream(boundaryError)
    if (configuredRoute?.kind !== 'external_agent') {
      return createProviderManagerBoundaryErrorStream(
        'legacy_direct_model_dispatch_forbidden',
      )
    }
    const provider = dispatchSessionId ? this.sessionProviders.get(dispatchSessionId) : this.activeProvider
    if (!provider) return createProviderManagerBoundaryErrorStream('provider_unavailable')
    return new ExternalAgentDispatch({
      provider,
      reserveProvider: (owner, id) => this.reserveExternalProvider(owner, id),
      registerDispatch: closer => {
        this.registerDispatchCloser(closer)
        return () => this.unregisterDispatchCloser(closer)
      },
      replacePersistentProvider: (owner, request) => this.replacePersistentClaudeProvider(owner, request),
    }).dispatch(params, configuredRoute)
  }

  stop(sessionId?: string) {
    if (!sessionId) {
      return
    }
    this.cancelSessionDispatches(sessionId)
    const providers = new Set<AIProvider>([
      ...(this.inFlightProviderCounts.get(sessionId)?.keys() ?? []),
      ...(this.inFlightProviders.get(sessionId) ? [this.inFlightProviders.get(sessionId)!] : []),
      ...(this.sessionProviders.get(sessionId) ? [this.sessionProviders.get(sessionId)!] : []),
    ])
    for (const provider of providers) provider.stop(sessionId)
  }

  get currentProviderName(): string {
    return this.activeProvider?.name ?? 'none'
  }

  /**
   * Compaction may replace Host-owned message history only. A provider-native
   * thread must keep managed replacement disabled until an explicit rehydrate
   * protocol can atomically move that thread to a fresh provider session.
   */
  getSessionContextHistoryOwnership(sessionId: string): AIProvider['contextHistoryOwnership'] {
    const provider = this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId)
    return provider?.contextHistoryOwnership ?? 'provider_thread'
  }

  getSessionProviderName(sessionId: string): string | undefined {
    return (this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId))?.name
  }

  /** Speculation must never select a provider, rotate credentials, or reserve a model lease. */
  warmVoiceSessionTransport(sessionId: string, modelId: string, signal?: AbortSignal): void {
    const route = this.sessionExecutionRoutes.get(sessionId)
    const provider = this.sessionProviders.get(sessionId)
    const routing = provider ? this.directApiProviderCredentialRouting.get(provider) : undefined
    if (signal?.aborted || route?.kind !== 'direct_model' || route.modelId !== modelId) return
    const isOpenAI = route.providerId === 'openai' && provider instanceof OpenAIResponsesProvider
      && (!routing || routing.staticSingleCredential === true)
    const isCodex = route.providerId === 'openai-codex' && provider instanceof OpenAICodexOAuthProvider
    if (!isOpenAI && !isCodex) return
    const config = this.directApiProviderConfigs.get(provider)?.policyConfig
    if (config?.provider !== route.providerId || config.model !== modelId || config.verificationProbe || config.modelPolicyIssue?.()) return
    provider.prepareSessionTransport(sessionId, modelId, signal)
  }

  /** Run a Codex-style generate:false prewarm on an already admitted OpenAI or ChatGPT subscription session socket. */
  prewarmOpenAIVoiceSession(
    sessionId: string,
    modelId: string,
    buildRequest: (config: Readonly<ProviderConfig>) => import('../providers/openai-responses/responses-websocket').OpenAIResponsesPrewarmRequest | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const route = this.sessionExecutionRoutes.get(sessionId)
    const provider = this.sessionProviders.get(sessionId)
    const routing = provider ? this.directApiProviderCredentialRouting.get(provider) : undefined
    if (signal?.aborted || route?.kind !== 'direct_model' || route.modelId !== modelId) return Promise.resolve()
    const isOpenAI = route.providerId === 'openai' && provider instanceof OpenAIResponsesProvider
      && (!routing || routing.staticSingleCredential === true)
    const isCodex = route.providerId === 'openai-codex' && provider instanceof OpenAICodexOAuthProvider
    if (!isOpenAI && !isCodex) return Promise.resolve()
    const config = this.directApiProviderConfigs.get(provider)?.policyConfig
    if (config?.provider !== route.providerId || config.model !== modelId || config.verificationProbe || config.modelPolicyIssue?.()) {
      return Promise.resolve()
    }
    const request = buildRequest(config)
    if (!request) return Promise.resolve()
    return provider.prewarmSessionTransport(sessionId, request, signal)
  }

  hasSessionHarnessCoreModel(sessionId: string): boolean {
    const route = this.sessionExecutionRoutes.get(sessionId)
    if (!route || resolveHarnessCoreMigrationScope(route) !== 'core_required') return false
    const provider = this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId)
    return typeof provider?.harnessModel?.stream === 'function'
  }

  supportsSessionFinalOutputSchema(sessionId: string): boolean {
    const provider = this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId)
    return provider?.harnessModel?.capabilities?.finalOutputJsonSchema === true
  }

  hasSessionHarnessCoreToolModel(sessionId: string): boolean {
    const route = this.sessionExecutionRoutes.get(sessionId)
    if (!route || resolveHarnessCoreMigrationScope(route) !== 'core_required') return false
    const provider = this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId)
    return typeof provider?.harnessModel?.stream === 'function'
      && provider.harnessModel.capabilities?.toolCalls === true
  }

  /**
   * Non-secret identity of the exact immutable direct-model owner configured
   * for a session. Main-derived Harness Core projections bind to this value so
   * endpoint, credentials, transport hooks, and capability overrides cannot
   * drift across turns while reusing a checkpoint.
   */
  getSessionHarnessCoreModelOwnerIdentity(sessionId: string): string | undefined {
    const provider = this.sessionProviders.get(sessionId)
      ?? this.inFlightProviders.get(sessionId)
    const fingerprint = provider
      ? this.directApiProviderRuntimeFingerprints.get(provider)
      : undefined
    return fingerprint ? `hbs-direct-model-owner-v1:${fingerprint}` : undefined
  }

  getSessionState(sessionId: string): ProviderSessionState | null {
    const provider = this.sessionProviders.get(sessionId) ?? this.inFlightProviders.get(sessionId)
    return provider?.getSessionState?.() ?? null
  }

  clearSession(sessionId: string) {
    this.cancelSessionDispatches(sessionId)
    const provider = this.sessionProviders.get(sessionId)
    const inFlight = this.inFlightProviders.get(sessionId)
    const activeProviders = new Set<AIProvider>([
      ...(this.inFlightProviderCounts.get(sessionId)?.keys() ?? []),
      ...(inFlight ? [inFlight] : []),
      ...(provider ? [provider] : []),
    ])
    for (const activeProvider of activeProviders) activeProvider.stop(sessionId)

    this.sessionProviders.delete(sessionId)
    this.sessionExecutionRoutes.delete(sessionId)
    this.sessionProviderRecency.delete(sessionId)
    this.sessionProvidersAwaitingPersistence.delete(sessionId)
    this.inFlightProviders.delete(sessionId)
    this.inFlightProviderCounts.delete(sessionId)

    const retiredProviders = new Set(activeProviders)
    for (const [key, cachedProvider] of this.providers.entries()) {
      if (this.providerSessionOwnerIds.get(cachedProvider) !== sessionId) continue
      retiredProviders.add(cachedProvider)
      this.providers.delete(key)
    }

    if (this.activeProvider && activeProviders.has(this.activeProvider)) {
      this.activeProvider = null
      this.activeExecutionRoute = null
    }
    for (const retiredProvider of retiredProviders) {
      this.retireDirectApiProvider(retiredProvider)
    }
  }

  /**
   * Keeps only a small hot set of idle per-session Provider owners. Their
   * resumable state is persisted by the chat composition root immediately
   * before this runs, so an evicted session can be reconstructed on demand.
   * Active dispatches are never evicted.
   */
  trimIdleSessionProviders(
    maxRetainedSessions = 8,
    persistedSessionId?: string,
  ): void {
    if (!Number.isSafeInteger(maxRetainedSessions) || maxRetainedSessions < 0) {
      throw new TypeError('provider_manager_idle_session_retention_invalid')
    }
    if (persistedSessionId && this.sessionProviders.has(persistedSessionId)) {
      this.sessionProvidersAwaitingPersistence.delete(persistedSessionId)
      this.touchSessionProvider(persistedSessionId)
    }
    for (const sessionId of [...this.sessionProviderRecency.keys()]) {
      if (this.sessionProviderRecency.size <= maxRetainedSessions) break
      const provider = this.sessionProviders.get(sessionId)
      if (
        this.options.isSessionDispatchActive?.(sessionId)
        || this.sessionProvidersAwaitingPersistence.has(sessionId)
        || (provider ? this.isProviderInFlight(provider) : false)
        || this.inFlightProviderCounts.has(sessionId)
        || this.inFlightProviders.has(sessionId)
        || this.sessionDispatchClosers.has(sessionId)
      ) {
        continue
      }
      this.clearSession(sessionId)
    }
  }

  destroyAll() {
    this.cancelAllDispatches()
    const providers = new Set<AIProvider>()

    for (const provider of this.providers.values()) {
      providers.add(provider)
    }
    for (const provider of this.sessionProviders.values()) {
      providers.add(provider)
    }
    for (const provider of this.inFlightProviders.values()) {
      providers.add(provider)
    }
    for (const counts of this.inFlightProviderCounts.values()) {
      for (const provider of counts.keys()) providers.add(provider)
    }
    for (const provider of this.providerDispatchReservations.keys()) providers.add(provider)
    for (const provider of this.retiredDirectApiProviders) providers.add(provider)
    if (this.activeProvider) {
      providers.add(this.activeProvider)
    }

    for (const provider of providers) {
      provider.stop()
      provider.destroy?.()
    }

    this.providers.clear()
    this.sessionProviders.clear()
    this.sessionExecutionRoutes.clear()
    this.sessionProviderRecency.clear()
    this.sessionProvidersAwaitingPersistence.clear()
    this.inFlightProviders.clear()
    this.inFlightProviderCounts.clear()
    this.providerDispatchReservations.clear()
    this.retiredDirectApiProviders.clear()
    this.activeProvider = null
    this.activeExecutionRoute = null
  }

  private registerDispatchCloser(closer: ProviderDispatchCancellation) {
    this.activeDispatchClosers.add(closer)
    if (!closer.sessionId) return
    const sessionClosers = this.sessionDispatchClosers.get(closer.sessionId) ?? new Set()
    sessionClosers.add(closer)
    this.sessionDispatchClosers.set(closer.sessionId, sessionClosers)
  }

  private unregisterDispatchCloser(closer: ProviderDispatchCancellation) {
    this.activeDispatchClosers.delete(closer)
    if (!closer.sessionId) return
    const sessionClosers = this.sessionDispatchClosers.get(closer.sessionId)
    if (!sessionClosers) return
    sessionClosers.delete(closer)
    if (sessionClosers.size === 0) {
      this.sessionDispatchClosers.delete(closer.sessionId)
    }
  }

  private cancelSessionDispatches(sessionId: string) {
    const closers = [...(this.sessionDispatchClosers.get(sessionId) ?? [])]
    for (const closer of closers) {
      closer.cancel()
    }
  }

  private cancelAllDispatches() {
    const closers = [...this.activeDispatchClosers]
    for (const closer of closers) {
      closer.cancel()
    }
  }

  private getClaudeSubscriptionProvider(
    model: string | undefined,
    sessionScope: string,
    usePersistent: boolean,
  ): ClaudeCodeCliProvider | ClaudeCodePersistentCliProvider {
    const key = `${usePersistent ? 'persistent' : 'cli'}-claude-${model ?? 'default'}-${sessionScope}`
    let provider = this.providers.get(key) as ClaudeCodeCliProvider | ClaudeCodePersistentCliProvider | undefined
    if (!provider) {
      debugClaudePersistentManager('create subscription provider', {
        sessionScope,
        model: model ?? null,
        providerType: usePersistent ? 'persistent' : 'spawn',
      })
      provider = usePersistent
        ? this.createClaudePersistentProvider(model)
        : this.createClaudeCliProvider(model)
      this.providers.set(key, provider)
    }
    return provider
  }

  private createClaudeCliProvider(model?: string) {
    return new ClaudeCodeCliProvider(model)
  }

  private createClaudePersistentProvider(model?: string) {
    return new ClaudeCodePersistentCliProvider(model)
  }

  private replacePersistentClaudeProvider(provider: AIProvider, params: ChatParams) {
    const sessionScope = params.sessionId ?? 'global'
    const model = readClaudeCodeRuntimeConfig(params.externalAgentConfig)?.model || params.model
    const state = provider.getSessionState?.() ?? null
    const fallbackProvider = this.getClaudeSubscriptionProvider(model, sessionScope, false)

    debugClaudePersistentManager('prepare fallback to spawn provider', {
      sessionId: params.sessionId ?? null,
      model: model ?? null,
      hadResumeToken: typeof state?.resumeToken === 'string',
    })
    this.restoreProviderState(fallbackProvider, 'claude_code', model, state)

    if (params.sessionId && this.sessionProviders.get(params.sessionId) === provider) {
      this.bindSessionProvider(params.sessionId, fallbackProvider)
    }
    if (this.activeProvider === provider) {
      this.activeProvider = fallbackProvider
    }

    for (const [key, cachedProvider] of this.providers.entries()) {
      if (cachedProvider === provider) {
        this.providers.delete(key)
      }
    }

    this.retireDirectApiProvider(provider)

    return fallbackProvider
  }

  private restoreProviderState(
    provider: AIProvider,
    backendType: string,
    model: string | undefined,
    persistedState?: ProviderSessionState | null,
  ) {
    if (!persistedState || !provider.restoreSessionState) {
      return
    }
    if (persistedState.backendType && persistedState.backendType !== backendType) {
      return
    }
    if (persistedState.model && model && persistedState.model !== model) {
      return
    }
    provider.restoreSessionState(persistedState)
  }
}

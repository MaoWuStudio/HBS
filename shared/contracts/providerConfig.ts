// SPDX-License-Identifier: MPL-2.0
import type { LocalRuntimeSettings } from './localRuntime'
import type { ProviderModelPolicy } from '../providers/modelDirectory'
import type { ExplicitModelProtocol, OpenAIProtocolPreference } from '../providers/openaiProtocol'
import type { OpenAIChatPromptCacheTtl, OpenAIPromptCacheRetention, OpenAIPromptCacheTtl } from '../providers/openaiPromptCacheTtl'
import type { AnthropicPromptCacheTtl } from '../providers/anthropicPromptCacheTtl'
import type { KimiPromptCacheTtl } from '../providers/kimiPromptCacheTtl'
import type { ContextWindowOverride, EndpointScopedContextWindowOverrides } from '../providers/contextWindowOverrides'
import type { EndpointScopedProviderVisionOverrides } from '../providers/providerVisionOverrides'
import type { EndpointProviderRequestModes, ProviderRequestMode, ProviderRequestModeIssues } from '../providers/providerRequestMode'

export type ProviderAuthType = 'api_key' | 'oauth'
export type ProviderApiKeyRotationMode = 'manual' | 'failover' | 'round_robin'

export const PROVIDER_ICON_MAX_EDGE = 256
export const PROVIDER_ICON_MAX_DATA_URL_CHARS = 262_144

export function isProviderIconDataUrl(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= PROVIDER_ICON_MAX_DATA_URL_CHARS
    && /^data:image\/(?:webp|png);base64,[a-zA-Z0-9+/]+={0,2}$/u.test(value)
}

export interface ProviderPromptCacheSettings {
  openaiPromptCacheTtl?: OpenAIPromptCacheTtl
  openaiChatPromptCacheTtl?: OpenAIChatPromptCacheTtl
  metaPromptCacheRetention?: OpenAIPromptCacheRetention
  openaiPromptCacheRetention?: OpenAIPromptCacheRetention
  anthropicPromptCacheTtl?: AnthropicPromptCacheTtl
  kimiPromptCacheTtl?: KimiPromptCacheTtl
  kimiChatPromptCacheTtl?: KimiPromptCacheTtl
  kimiMessagesPromptCacheTtl?: KimiPromptCacheTtl
  qwenPromptCacheTtl?: 'default' | '5m' | '1h'
  qwenKimiPromptCacheTtl?: 'default' | '5m' | '1h'
  geminiCacheWritesEnabled?: boolean
}

export interface ProviderOAuthAccountMetadata {
  id: string
  name: string
  enabled: boolean
}

export interface RendererProviderOAuthAccount extends ProviderOAuthAccountMetadata {
  accountId?: string
  expires?: number
}

export interface ProviderCredentialPoolSettings {
  lowQuotaAvoidance?: boolean
  thresholdPercent?: number
  /** Amount thresholds are chosen per reported currency; no invented balance percentage. */
  balanceThresholds?: Record<string, number>
}

/**
 * Non-secret provider key metadata projected from Main to Renderer. The actual
 * credential never crosses the read boundary.
 */
export interface RendererProviderApiKeyEntry {
  id: string
  name: string
  configured: true
  /** Display-only prefix/suffix hint; never a replacement credential. */
  maskedKey?: string
  /** User-assigned subscription or seat label within this channel. */
  quotaGroup?: string
  /** Optional credential-scoped endpoint override (e.g. per-project Vertex AI Cloud API keys). */
  baseUrl?: string
  /** The saved credential-scoped route could not be read; isolate this entry until repaired. */
  baseUrlUnavailable?: true
  /** Non-secret GCP project identifier derived from a stored Vertex Service Account JSON. */
  serviceAccountProjectId?: string
  enabled: boolean
  createdAt?: string
  updatedAt?: string
  lastTestedAt?: string
  lastStatus?: 'unknown' | 'ok' | 'error'
  note?: string
}

/** Renderer-safe provider settings. No field in this DTO may contain a secret. */
export interface RendererApiProviderConfig extends ProviderPromptCacheSettings {
  anthropicThinkingTitles?: boolean
  /** Total additional output tokens across native Claude resumptions. Absent disables the beta. */
  anthropicResumptionTokens?: number
  localRuntime?: LocalRuntimeSettings
  openaiChatPromptCacheTtlUnavailable?: true
  protocolAdapterId?: string | null
  /** An unreadable saved binding can be repaired without projecting its raw contents. */
  protocolAdapterIdUnavailable?: true
  openaiProtocol?: OpenAIProtocolPreference
  /** Per-model explicit protocol overrides on multi-protocol channels. */
  modelProtocols?: Record<string, ExplicitModelProtocol>
  requestModesByEndpoint?: EndpointProviderRequestModes
  requestModeIssues?: ProviderRequestModeIssues
  displayName?: string
  customIcon?: string
  authType?: ProviderAuthType
  oauthAccountId?: string
  oauthExpires?: number
  /** Null means credential state could not be read. */
  oauthConfigured?: boolean | null
  oauthAccounts?: RendererProviderOAuthAccount[]
  activeOAuthCredentialId?: string
  credentialPool?: ProviderCredentialPoolSettings
  baseUrl?: string
  /** The saved route could not be read; its credentials have no default destination. */
  baseUrlUnavailable?: true
  defaultModel?: string
  temperature?: number
  maxTokens?: number
  apiKeys: RendererProviderApiKeyEntry[]
  /** An empty projection is not proof that there are no saved keys. */
  apiKeysUnavailable?: true
  activeApiKeyId?: string
  keyRotationMode?: ProviderApiKeyRotationMode
  modelPolicy?: ProviderModelPolicy
  modelAllowlist?: string[]
  /** Missing mode preserves legacy empty-list defaults; explicit empty means none selected. */
  modelAllowlistMode?: 'implicit' | 'explicit'
  /** Some stored selection data could not be read. Valid entries remain usable; preserve the raw preference until repaired. */
  modelAllowlistUnavailable?: true
  visionOverridesByEndpoint?: EndpointScopedProviderVisionOverrides
  /** Display-only migration signal; the deprecated map never crosses IPC. */
  legacyContextWindowOverridesPresent: boolean
  contextWindowOverridesByEndpoint?: EndpointScopedContextWindowOverrides
}

/** Copies one saved credential in Host without returning its value to Renderer. */
export interface ProviderApiKeyCopyRequest {
  provider: string
  keyId: string
}

interface ProviderApiKeyMutationMetadata {
  id: string
  name: string
  enabled: boolean
  note?: string
  /** Omission preserves the binding across key resets. Null explicitly unlinks it. */
  quotaGroup?: string | null
  /** Optional credential-scoped endpoint; null clears an existing per-key override. */
  baseUrl?: string | null
}

export type ProviderApiKeyMutation =
  | (ProviderApiKeyMutationMetadata & {
      action: 'preserve'
    })
  | (ProviderApiKeyMutationMetadata & {
      action: 'replace'
      apiKey: string
    })

/**
 * Renderer intent for one provider update. A metadata-only update leaves
 * credentials untouched. Credential edits use preserve, replace and deletedApiKeyIds.
 */
export interface ProviderConfigUpdate extends ProviderPromptCacheSettings {
  anthropicThinkingTitles?: boolean
  anthropicResumptionTokens?: number | null
  /** First-run wizard only. Bind untouched built-in roles to the confirmed chat model. */
  initializeChatDefaults?: true
  localRuntime?: LocalRuntimeSettings
  protocolAdapterId?: string | null
  /** Channel-level choice shared by its credentials; auto restores endpoint-based routing. */
  openaiProtocol?: OpenAIProtocolPreference
  /** Per-model explicit protocol overrides; supply `{}` to clear all overrides. */
  modelProtocols?: Record<string, ExplicitModelProtocol>
  /** Applies to the resulting source endpoint, retaining preferences for other endpoints. */
  requestMode?: ProviderRequestMode
  /** Edit the endpoint override of this saved credential when it owns the request route. */
  requestModeKeyId?: string
  provider: string
  displayName?: string
  /** Custom channel icon data URL; null restores the default provider icon. */
  customIcon?: string | null
  authType?: ProviderAuthType
  oauthAccounts?: ProviderOAuthAccountMetadata[]
  activeOAuthCredentialId?: string
  credentialPool?: ProviderCredentialPoolSettings
  apiKeyMutations?: ProviderApiKeyMutation[]
  apiKeyOrder?: string[]
  deletedApiKeyIds?: string[]
  activeApiKeyId?: string
  keyRotationMode?: ProviderApiKeyRotationMode
  modelPolicy?: ProviderModelPolicy
  modelAllowlist?: string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  contextWindowOverridesByEndpoint?: EndpointScopedContextWindowOverrides
  /** Atomic update of one model; null restores its provider default. */
  contextWindowOverride?: { endpointFingerprint: string; model: string; modelVersion?: string; value: ContextWindowOverride | null }
  visionOverridesByEndpoint?: EndpointScopedProviderVisionOverrides
  baseUrl?: string
  model?: string
  /** Null restores the model or protocol default. */
  maxTokens?: number | null
}

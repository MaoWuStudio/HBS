// SPDX-License-Identifier: MPL-2.0
import { realtimeEndpoint, realtimeModels } from '@shared/providers/capabilities/realtimeVoice'
import { SEED_AUDIO_MODEL } from '@shared/contracts/modalityRouting'
/**
 * ModelFetcher — 从 API 和 CLI 本地缓存获取可用模型列表
 *
 * 窗口能力优先级：
 * 1. endpoint + model 用户覆盖
 * 2. 当前 API/CLI/app-server 路由返回的 metadata
 * 3. provider 自有版本化目录（例如 Codex models cache）
 * 4. models.dev maintained catalog 的 exact provider + model 记录
 * 5. unknown
 */

import { AnthropicInferenceClient } from '../anthropic/anthropic-inference-client'
import { claude56Limits } from '@shared/providers/capabilities/anthropic'
import { OpenAIInferenceClient as OpenAI, readOpenAIBufferedInference } from '../protocol/openai-inference-client'
import { createModelCatalogRequestSignal, type ModelCatalogRequestOptions } from './model-catalog-request'
import { readDeclaredOperations } from './directory-modalities'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import path from 'path'
import {
  appendCappedStderr,
  resolveCliSpawnCommand,
  sanitizeCliStderr,
  terminateChildProcess,
} from '../cli/process-utils'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from '../cli/runtime-locale-guard-port'
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  isOfficialGoogleGenerateContentBaseUrl,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  OPENAI_CODEX_FALLBACK_MODELS,
  OPENAI_CODEX_MODEL,
  OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION,
  resolveOfficialOpenAICodexEndpoint,
  resolveOfficialOpenAIEndpoint,
  requireProviderRouteBaseUrl,
  resolveProviderRouteBaseUrl,
  XAI_DEFAULT_BASE_URL,
  XAI_DEFAULT_MODEL,
} from '@shared/providers/providerDefaults'
import { gatewayCatalogHint } from '@shared/providers/capabilities/catalog'
import type { ProviderCatalogModel as ModelEntry } from '@shared/providers/providerModelCatalog'
export type { ProviderCatalogModel as ModelEntry } from '@shared/providers/providerModelCatalog'
import { bindOfficialCatalogEndpoint } from '../capabilities/main-context-capability-registry'
import { officialOpenAIParameterPolicy } from '@shared/providers/capabilities/openai'
import { isHunyuanChatModel, isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { isOfficialMetaEndpoint, META_MEDIA } from '@shared/providers/capabilities/meta'
import { isOfficialMimoEndpoint } from '@shared/providers/capabilities/xiaomi'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import { GROK_5_BETA, grokReasoningPolicy, isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { supportsGeminiCatalogThinking } from '@shared/providers/capabilities/google'
import { isModernOpenAIGptModel } from '@shared/providers/modelIdentity'
import { HUNYUAN_3D_MODELS, isGeminiTranscribe1Model, isNonChatGeminiCatalogModelId, supportsVertexTranscribe1 } from '@shared/contracts/modalityRouting'
import { officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import { subscriptionPreset, subscriptionRoute, type SUBSCRIPTION_PRESETS } from '@shared/providers/subscriptionPresets'
import { isXaiChannel } from '@shared/providers/providerOAuth'
import type { CompatibleModelPolicy } from '@shared/providers/capabilities/types'
import { normalizeGoogleGenerateContentBaseUrl } from '../google-generate-content/endpoint'
import type {
  CodexReasoningLevel,
  ConfigurableReasoningTier,
  ModelReasoningCapability,
} from '@shared/runtime/reasoningRuntime'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import {
  buildContextWindowCapabilityIdentity,
  deriveContextWindowCapacity,
  fingerprintProviderEndpoint,
  type ContextWindowSource,
  type ContextWindowStatus,
} from '@shared/providers/modelCapabilities'
import { modelToolsIdentity } from '../capabilities/model-evidence-identity'
import {
  readProviderStructuredToolsCapability,
} from '../capabilities/provider-structured-tools-capability'
import {
  isTrustedMaintainedCatalogRoute,
  lookupMaintainedModel,
  type MaintainedModelCatalog,
  type MaintainedModelCatalogSnapshot,
} from './maintained-model-catalog'
import { openAICompatibleClientAuth } from '../openai-compatible/openai-compatible-client-auth'
import {
  ANTHROPIC_API_VERSION_2026_10_21,
  ANTHROPIC_LEGACY_API_VERSION,
  anthropicClientWireOptions,
  createAnthropicRelayAuthFallbackFetch,
  isOfficialAnthropicMessagesEndpoint,
  normalizeAnthropicSdkBaseUrl,
} from '../anthropic/anthropic-client-options'
import { resolveProviderHostFetch, restrictLoopbackFetch } from '../protocol/host-fetch'
import { DesktopOllamaApi } from '../local/desktop-ollama-api'
import { resolveModelContextWindow, type ContextWindowOverride } from '@shared/providers/contextWindowOverrides'
import { longContextThreshold } from '../capabilities/long-context-pricing'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import {
  fetchGoogleVertexModels,
  lookupGoogleVertexContextLimit,
  lookupGoogleVertexDisplayName,
} from './google-vertex-models'
import {
  fetchBailianModelRecords, fetchOpenAIModelRecords, fetchXaiModelRecords, isBailianCatalogRoute, officialReferenceModels, parseModelShutdownDate, readClaudeModelMetadata,
} from './official-provider-model-catalog'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CacheItem {
  data: ModelEntry[]
  ts: number
}

export interface ApiModelConfig {
  /** Installed package identity, generation, execution digest and catalog declaration. */
  adapterIdentity?: string
  capabilityRoute?: Pick<import('../../ai/types').ProviderConfig, 'openaiProtocol' | 'modelProtocols' | 'protocolAdapterId' | 'baseUrl'>
  includeModalities?: boolean
  messagesCatalog?: true
  googleCatalog?: true
  ollamaCatalog?: true
  /** Desktop managed channels have no HTTP listener. Project registrations without probing loopback. */
  managedInventory?: ModelEntry[]
  /** Host discovery lifetime; never part of the credential/catalog cache identity. */
  request?: ModelCatalogRequestOptions
  apiKey?: string
  /** Host-approved local OpenAI-compatible endpoint used without a key; discovery sends no credentials. */
  keyless?: true
  baseUrl?: string
  /** Main-process-owned authenticated transport used for OAuth model discovery. */
  authenticatedFetch?: typeof fetch
  oauthConfigured?: boolean
  /** Stable login identity; never the rotating OAuth bearer. */
  credentialIdentity?: string
  /** Version reported to provider-owned dynamic model catalogs. */
  clientVersion?: string
  /** Product/backend route used to partition capability discovery. */
  productRoute?: string
  /** Endpoint-scoped exact model-id overrides; authoritative effective capacities. */
  contextWindowOverrides?: Record<string, ContextWindowOverride>
}

function fingerprintApiModelConfig(config: ApiModelConfig): string {
  return createHash('sha256')
    .update(JSON.stringify([config.adapterIdentity, config.capabilityRoute]))
    .update(config.messagesCatalog ? 'anthropic-messages\0' : '')
    .update(config.googleCatalog ? 'google-generate-content\0' : '')
    .update(config.managedInventory ? JSON.stringify(config.managedInventory) : '')
    .update(config.ollamaCatalog ? 'ollama-tags\0' : '')
    .update(config.apiKey ?? '')
    .update('\0')
    .update(config.oauthConfigured ? 'oauth' : '')
    .update('\0')
    .update(config.credentialIdentity ?? '')
    .update('\0')
    .update(config.baseUrl ?? '')
    .update('\0')
    .update(config.clientVersion ?? '')
    .update('\0')
    .update(config.productRoute ?? '')
    .update('\0')
    .update(JSON.stringify(Object.entries(config.contextWindowOverrides ?? {}).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
    .slice(0, 16)
}

// ---------------------------------------------------------------------------
// ModelFetcher
// ---------------------------------------------------------------------------

const CACHE_TTL = 5 * 60 * 1000 // 5 分钟
export const MODEL_FETCHER_CACHE_MAX_ENTRIES = 64

const CODEX_MODEL_LIST_TIMEOUT_MS = 8_000

const CODEX_FALLBACK_MODELS: ModelEntry[] = [
  ...OPENAI_CODEX_FALLBACK_MODELS.map((id) => ({
    id,
    displayName: codexFallbackModelDisplayName(id),
    supportsThinking: true,
    provider: 'openai-codex',
    contextWindowStatus: 'unknown' as const,
    inputModalities: Object.freeze(['image', 'text']),
  })),
]

const CLAUDE_CODE_FALLBACK_MODELS: ModelEntry[] = [
  { id: 'sonnet', displayName: 'Claude Sonnet', supportsThinking: true, provider: 'anthropic', contextWindowStatus: 'unknown', inputModalities: Object.freeze(['image', 'text']) },
  { id: 'opus', displayName: 'Claude Opus', supportsThinking: true, provider: 'anthropic', contextWindowStatus: 'unknown', inputModalities: Object.freeze(['image', 'text']) },
]

/** Legacy offline fallback only. Never add it to a successful credential catalog. */
export const XAI_RESPONSES_FALLBACK_MODELS: ModelEntry[] = [
  {
    id: XAI_DEFAULT_MODEL,
    displayName: xaiDisplayName(XAI_DEFAULT_MODEL),
    supportsThinking: true,
    provider: 'xai',
    contextWindowStatus: 'unknown',
    inputModalities: Object.freeze(['image', 'text']),
  },
]

function codexFallbackModelDisplayName(id: string): string {
  return openAIDisplayName(id)
}

function normalizeContextWindow(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const tokens = Math.trunc(value)
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
  }
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim().replace(/,/g, '').toLowerCase()
  if (!normalized) {
    return undefined
  }
  const millionHint = normalized.match(/^(\d+(?:\.\d+)?)\s*m(?:illion)?(?:\s*tokens?)?$/)
  if (millionHint) {
    const numeric = Number(millionHint[1])
    const tokens = Math.round(numeric * 1_000_000)
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
  }
  const kiloHint = normalized.match(/^(\d+(?:\.\d+)?)\s*k(?:\s*tokens?)?$/)
  if (kiloHint) {
    const numeric = Number(kiloHint[1])
    const tokens = Math.round(numeric * 1_000)
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
  }
  const numeric = Number(normalized.replace(/\s*tokens?$/, ''))
  const tokens = Math.trunc(numeric)
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

const BASE_CONTEXT_WINDOW_KEYS = [
  'contextWindow',
  'context_window',
  'context_length',
  'maxContextTokens',
  'max_context_tokens',
  'max_context_length',
  'max_model_len',
] as const

const EFFECTIVE_CONTEXT_WINDOW_KEYS = [
  'effectiveContextWindow',
  'effective_context_window',
  'max_input_tokens',
  'maxInputTokens',
  'max_input_token_length',
  'inputTokenLimit',
  'input_token_limit',
] as const

const MAX_INPUT_CONTEXT_WINDOW_KEYS = ['max_input_tokens', 'maxInputTokens', 'max_input_token_length', 'inputTokenLimit', 'input_token_limit'] as const

const CONTEXT_WINDOW_CONTAINER_KEYS = [
  'top_provider',
  'limits',
  'token_limits',
  'capabilities',
  'model_info',
] as const

function readContextWindowField(
  record: Record<string, unknown>,
  keys: readonly string[],
  depth = 0,
): number | undefined {
  for (const key of keys) {
    const parsed = normalizeContextWindow(record[key])
    if (parsed) return parsed
  }

  if (depth >= CONTEXT_WINDOW_CONTAINER_KEYS.length) return undefined
  for (const key of CONTEXT_WINDOW_CONTAINER_KEYS) {
    const nested = record[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const parsed = readContextWindowField(nested as Record<string, unknown>, keys, depth + 1)
      if (parsed) return parsed
    }
  }
  return undefined
}

function readContextWindowFromRecord(record: Record<string, unknown>): number | undefined {
  const direct = readContextWindowField(record, BASE_CONTEXT_WINDOW_KEYS)
  if (direct) return direct
  const limit = record.limit && typeof record.limit === 'object' && !Array.isArray(record.limit)
    ? record.limit as Record<string, unknown>
    : undefined
  return limit ? normalizeContextWindow(limit.context) : undefined
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const values = value
    .map((item) => {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
      const record = item as Record<string, unknown>
      const effort = record.effort
        ?? record.reasoningEffort
        ?? record.reasoning_effort
        ?? record.level
        ?? record.id
      return typeof effort === 'string' ? effort : undefined
    })
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return values.length > 0 ? values : undefined
}

function normalizeModelInputModalities(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined
  const modalities = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    const normalized = item.trim().toLowerCase()
    if (!normalized || normalized.length > 64 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
      return undefined
    }
    modalities.add(normalized)
  }
  return Object.freeze([...modalities].sort())
}

function readModelInputModalitiesFromRecord(record: Record<string, unknown>) {
  for (const key of [
    'input',
    'input_modalities',
    'inputModalities',
    'supported_input_modalities',
    'supportedInputModalities',
  ]) {
    const parsed = normalizeModelInputModalities(record[key])
    if (parsed !== undefined) return parsed
  }
  if (typeof record.supports_image_in === 'boolean' || typeof record.supports_video_in === 'boolean') {
    return Object.freeze(['text', ...(record.supports_image_in === true ? ['image'] : []), ...(record.supports_video_in === true ? ['video'] : [])])
  }
  for (const containerKey of ['modalities', 'capabilities', 'architecture']) {
    const container = record[containerKey]
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue
    const values = container as Record<string, unknown>
    for (const key of ['input', 'input_modalities', 'inputModalities']) {
      const parsed = normalizeModelInputModalities(values[key])
      if (parsed !== undefined) return parsed
    }
    if (typeof values.vision === 'boolean') {
      return Object.freeze(values.vision ? ['image'] : [])
    }
    const imageInput = values.image_input && typeof values.image_input === 'object' && !Array.isArray(values.image_input)
      ? (values.image_input as Record<string, unknown>).supported
      : undefined
    const pdfInput = values.pdf_input && typeof values.pdf_input === 'object' && !Array.isArray(values.pdf_input)
      ? (values.pdf_input as Record<string, unknown>).supported
      : undefined
    if (typeof imageInput === 'boolean' || typeof pdfInput === 'boolean') {
      return Object.freeze([
        'text',
        ...(imageInput === true ? ['image'] : []),
        ...(pdfInput === true ? ['pdf'] : []),
      ].sort())
    }
  }
  const modelInfo = record.model_info && typeof record.model_info === 'object' && !Array.isArray(record.model_info)
    ? record.model_info as Record<string, unknown>
    : undefined
  if (modelInfo && typeof modelInfo.supports_vision === 'boolean') {
    return Object.freeze(modelInfo.supports_vision ? ['image', 'text'] : ['text'])
  }
  return undefined
}

function mapReasoningLevelToTier(value: string): {
  tier: ConfigurableReasoningTier
  codexReasoningLevel: CodexReasoningLevel
} | undefined {
  switch (value.trim().toLowerCase().replace(/[\s_-]+/g, '')) {
    case 'minimal':
    case 'min':
      return { tier: 'low', codexReasoningLevel: 'minimal' }
    case 'low':
      return { tier: 'low', codexReasoningLevel: 'low' }
    case 'medium':
    case 'mid':
      return { tier: 'mid', codexReasoningLevel: 'medium' }
    case 'high':
      return { tier: 'high', codexReasoningLevel: 'high' }
    case 'xhigh':
    case 'extrahigh':
      return { tier: 'xhigh', codexReasoningLevel: 'xhigh' }
    case 'maximum':
    case 'max':
    case 'ultra':
      // Codex exposes Ultra as a product mode but normalizes it to Max on the wire.
      return { tier: 'max', codexReasoningLevel: 'max' }
    default:
      return undefined
  }
}

function codexReasoningLevelRank(level: CodexReasoningLevel) {
  switch (level) {
    case 'minimal': return 0
    case 'low': return 1
    case 'medium': return 2
    case 'high': return 3
    case 'xhigh': return 4
    case 'max': return 5
  }
}

function readReasoningLevelsFromRecord(record: Record<string, unknown>): string[] | undefined {
  const thinking = record.thinking
  if (
    thinking && typeof thinking === 'object' && !Array.isArray(thinking)
    && (thinking as Record<string, unknown>).supported === false
  ) {
    return []
  }
  const effort = record.effort
  if (effort && typeof effort === 'object' && !Array.isArray(effort)) {
    const effortRecord = effort as Record<string, unknown>
    const levels = readStringArray(effortRecord.supported_levels)
    if (levels) return levels
    if (effortRecord.supported === true) {
      const anthropicLevels = (['low', 'medium', 'high', 'xhigh', 'max'] as const).filter((level) => {
        const entry = effortRecord[level]
        return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)
          && (entry as Record<string, unknown>).supported === true)
      })
      if (anthropicLevels.length > 0) return anthropicLevels
    }
  }
  const keys = [
    'supported_reasoning_levels',
    'supportedReasoningLevels',
    'supported_reasoning_efforts',
    'supportedReasoningEfforts',
    'reasoning_levels',
    'reasoningLevels',
    'reasoning_efforts',
    'reasoningEfforts',
  ]
  for (const key of keys) {
    const levels = readStringArray(record[key])
    if (levels) return levels
  }
  for (const key of ['capabilities', 'limits']) {
    const nested = record[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const levels = readReasoningLevelsFromRecord(nested as Record<string, unknown>)
      if (levels) return levels
    }
  }
  return undefined
}

function normalizePercentage(value: unknown): number | undefined {
  const text = typeof value === 'string' ? value.trim().replace(/%$/, '') : value
  const numeric = typeof text === 'number' ? text : Number(text)
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined
  if (numeric <= 1) return numeric * 100
  return numeric <= 100 ? numeric : undefined
}

export function readEffectiveContextWindowFromRecord(
  record: Record<string, unknown>,
  advertisedContextWindow: number | undefined,
): number | undefined {
  const explicitEffectiveContextWindow = readContextWindowField(record, EFFECTIVE_CONTEXT_WINDOW_KEYS)
  if (explicitEffectiveContextWindow) return explicitEffectiveContextWindow

  if (!advertisedContextWindow) return undefined
  const percentageKeys = ['effectiveContextWindowPercent', 'effective_context_window_percent'] as const
  const readPercentage = (candidate: Record<string, unknown>, depth = 0): number | undefined => {
    for (const key of percentageKeys) {
      const percentage = normalizePercentage(candidate[key])
      if (percentage) return percentage
    }
    if (depth >= CONTEXT_WINDOW_CONTAINER_KEYS.length) return undefined
    for (const key of CONTEXT_WINDOW_CONTAINER_KEYS) {
      const nested = candidate[key]
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const percentage = readPercentage(nested as Record<string, unknown>, depth + 1)
        if (percentage) return percentage
      }
    }
    return undefined
  }
  const percentage = readPercentage(record)
  return percentage
    ? Math.floor(advertisedContextWindow * percentage / 100)
    : undefined
}

function readMaxReasoningBudgetFromRecord(record: Record<string, unknown>): number | undefined {
  const keys = [
    'max_reasoning_tokens',
    'maxReasoningTokens',
    'max_reasoning_token_length',
    'max_thinking_tokens',
    'maxThinkingTokens',
  ]
  for (const key of keys) {
    const parsed = normalizeContextWindow(record[key])
    if (parsed) return parsed
  }
  for (const key of ['capabilities', 'limits', 'token_limits']) {
    const nested = record[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const parsed = readMaxReasoningBudgetFromRecord(nested as Record<string, unknown>)
      if (parsed) return parsed
    }
  }
  return undefined
}

function readModelVersionFromRecord(record: Record<string, unknown>): string | undefined {
  for (const key of ['model_version', 'modelVersion', 'version', 'revision']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 256)
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

function normalizeIsoReleaseDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64 || !/^\d{4}-\d{2}-\d{2}(?:$|[T\s])/u.test(trimmed)) return undefined
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return undefined
  return trimmed
}

function readReleaseDateFromRecord(record: Record<string, unknown>): string | undefined {
  for (const key of ['release_date', 'releaseDate', 'created_at', 'createdAt']) {
    const normalized = normalizeIsoReleaseDate(record[key])
    if (normalized) return normalized
  }
  const created = record.created
  // Ignore epoch 0 / placeholder timestamps (e.g. Ollama's `created: 0`).
  if (typeof created === 'number' && Number.isFinite(created) && created > 946_684_800) {
    const ms = created > 1e12 ? created : created * 1000
    const date = new Date(ms)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  return undefined
}

export function readCompactionCompatibilityIdFromRecord(
  record: Record<string, unknown>,
): string | undefined {
  for (const key of [
    'comp_hash',
    'compHash',
    'compaction_hash',
    'compactionHash',
    'compaction_compatibility_id',
    'compactionCompatibilityId',
  ]) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 256)
  }
  for (const key of ['capabilities', 'compaction']) {
    const nested = record[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const value = readCompactionCompatibilityIdFromRecord(nested as Record<string, unknown>)
      if (value) return value
    }
  }
  return undefined
}

function readReasoningSummarySupportFromRecord(record: Record<string, unknown>): boolean | undefined {
  for (const key of ['supports_reasoning_summary_parameter', 'supportsReasoningSummaryParameter']) {
    if (typeof record[key] === 'boolean') return record[key]
  }
  return undefined
}

export function readModelReasoningCapabilityFromRecord(
  record: Record<string, unknown>, levels = readReasoningLevelsFromRecord(record),
): ModelReasoningCapability | undefined {
  if (!levels) return undefined
  const supportsReasoningSummary = readReasoningSummarySupportFromRecord(record)
  const mappedLevels = levels
    .map(mapReasoningLevelToTier)
    .filter((level): level is { tier: ConfigurableReasoningTier; codexReasoningLevel: CodexReasoningLevel } => Boolean(level))
  const supportedTiers = [...new Set(mappedLevels.map((level) => level.tier))]
  if (supportedTiers.length === 0) {
    return {
      source: 'provider_metadata',
      supportedTiers: [],
      ...(typeof supportsReasoningSummary === 'boolean' ? { supportsReasoningSummary } : {}),
    }
  }
  const codexReasoningLevelByTier: Partial<Record<ConfigurableReasoningTier, CodexReasoningLevel>> = {}
  for (const level of mappedLevels) {
    const existing = codexReasoningLevelByTier[level.tier]
    if (!existing || codexReasoningLevelRank(level.codexReasoningLevel) > codexReasoningLevelRank(existing)) {
      codexReasoningLevelByTier[level.tier] = level.codexReasoningLevel
    }
  }
  const maxBudgetTokens = readMaxReasoningBudgetFromRecord(record)
  return {
    source: 'provider_metadata',
    supportedTiers,
    codexReasoningLevelByTier,
    ...(maxBudgetTokens ? { maxBudgetTokens } : {}),
    ...(typeof supportsReasoningSummary === 'boolean' ? { supportsReasoningSummary } : {}),
  }
}

// https://docs.volcengine.com/docs/ark/models-api
function readArkFeatures(value: unknown) {
  const record = (item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? item as Record<string, unknown> : undefined
  const features = record(value)
  const thinking = record(features?.thinking)?.type
  const tools = record(features?.tools)
  const schema = record(features?.structured_outputs)?.json_schema
  return {
    thinking: thinking === 'enabled' ? true : thinking === 'disabled' ? false : undefined,
    tools: typeof tools?.function_calling === 'boolean' ? tools.function_calling : undefined,
    webSearch: typeof tools?.web_search === 'boolean' ? tools.web_search : undefined,
    structured: typeof schema === 'boolean' ? schema : undefined,
  }
}

function withContextWindow(entry: Omit<ModelEntry, 'contextWindow' | 'advertisedContextWindow' | 'autoCompactTriggerTokens' | 'contextWindowSource' | 'contextWindowStatus' | 'reasoningCapability' | 'modelVersion'> & {
  contextWindow?: number
  advertisedContextWindow?: number
  autoCompactTriggerTokens?: number
  contextWindowSource?: ContextWindowSource
  contextWindowStatus?: ContextWindowStatus
  reasoningCapability?: ModelReasoningCapability
  modelVersion?: string
}, raw?: Record<string, unknown>, { ark, limits }: {
  ark?: ReturnType<typeof readArkFeatures>
  limits?: CompatibleModelPolicy['limits']
} = {}): ModelEntry {
  const rawContextWindow = raw ? readContextWindowFromRecord(raw) : undefined
  const maximumTokens = raw ? normalizeContextWindow(raw.max_context_window ?? raw.maxContextWindow) : entry.contextWindowOptions?.maximumTokens
  const advertisedContextWindow = entry.advertisedContextWindow
    ?? rawContextWindow
    ?? entry.contextWindow
    ?? (limits && maximumTokens ? Math.min(limits.context, maximumTokens) : limits?.context)
  const explicitEffectiveContextWindow = raw
    ? readEffectiveContextWindowFromRecord(raw, advertisedContextWindow)
    : undefined
  let capacity = deriveContextWindowCapacity({
    baseTokens: advertisedContextWindow,
    effectiveTokens: explicitEffectiveContextWindow,
  })
  // An account's smaller window can already yield a lower input budget.
  // A documented input maximum only constrains the estimate, never explicit metadata.
  if (limits?.input && !explicitEffectiveContextWindow && capacity && capacity.effectiveTokens > limits.input) {
    capacity = deriveContextWindowCapacity({ baseTokens: advertisedContextWindow, effectiveTokens: limits.input })
  }
  const contextWindow = capacity?.effectiveTokens
  const autoCompactTriggerTokens = entry.autoCompactTriggerTokens
    ?? (raw ? normalizeContextWindow(raw.auto_compact_token_limit) : undefined)
    ?? capacity?.autoCompactTriggerTokens
  const maximumInputTokens = raw ? readContextWindowField(raw, MAX_INPUT_CONTEXT_WINDOW_KEYS) : undefined
  // Gemini's inputTokenLimit is already an input maximum, not a total window
  // requiring another reserve. Use input units for its selector as well.
  const defaultWindowTokens = advertisedContextWindow ?? maximumInputTokens
  const maximumWindowTokens = maximumTokens ?? (entry.provider !== 'openai-codex' ? advertisedContextWindow ?? maximumInputTokens : undefined)
  const contextWindowOptions = {
    ...(defaultWindowTokens ? { defaultTokens: defaultWindowTokens } : {}),
    ...(contextWindow ? { defaultEffectiveTokens: contextWindow } : {}),
    // Codex advertises its default separately from its maximum. Other model
    // catalogs report a single capacity; retain that declared window as maximum.
    ...(maximumWindowTokens ? { maximumTokens: maximumWindowTokens } : {}),
    ...(autoCompactTriggerTokens ? { defaultAutoCompactTriggerTokens: autoCompactTriggerTokens } : {}),
  }
  const contextWindowSource = entry.contextWindowSource
    ?? (entry.contextWindow
      ? 'provider_catalog'
      : rawContextWindow || explicitEffectiveContextWindow
        ? 'provider_metadata'
        : limits ? 'provider_catalog' : undefined)
  if (contextWindowSource && ['provider_metadata', 'provider_catalog', 'maintained_catalog'].includes(contextWindowSource)) Object.assign(contextWindowOptions, { defaultSource: contextWindowSource })
  const contextWindowStatus = entry.contextWindowStatus ?? (contextWindow ? 'known' : 'unknown')
  const reasoningCapability = ark?.thinking === false
    ? { source: 'provider_metadata' as const, supportedTiers: [] }
    : entry.reasoningCapability ?? (raw ? readModelReasoningCapabilityFromRecord(raw) : undefined)
  const modelVersion = entry.modelVersion ?? (raw ? readModelVersionFromRecord(raw) : undefined)
  const releaseDate = entry.releaseDate ?? (raw ? readReleaseDateFromRecord(raw) : undefined)
  const compactionCompatibilityId = entry.compactionCompatibilityId
    ?? (raw ? readCompactionCompatibilityIdFromRecord(raw) : undefined)
  const inputModalities = entry.inputModalities
    ?? (raw ? readModelInputModalitiesFromRecord(raw) : undefined)
  const nested = raw?.modalities && typeof raw.modalities === 'object' ? raw.modalities as Record<string, unknown> : undefined
  const outputModalities = raw && readStringArray(raw.output_modalities ?? raw.outputModalities ?? nested?.output_modalities ?? nested?.output)
  const attributes = (values: unknown) => Array.isArray(values) ? values.flatMap((value: unknown) =>
    typeof value === 'string' && value.trim() ? [value.trim()] : []) : []
  const supportedGenerationMethods = attributes(raw?.supportedGenerationMethods ?? raw?.supported_generation_methods ?? raw?.supportedActions ?? raw?.supported_actions)
  const declaredOperations = raw && readDeclaredOperations(raw, inputModalities, outputModalities)
  const assumeChat = declaredOperations?.chat ?? !Object.values(declaredOperations ?? {}).includes(true)
  const productLine = raw?.productLine ?? raw?.product_line ?? raw?.line
  const baseModelId = raw?.baseModelId ?? raw?.base_model_id
  const aliases = attributes(raw?.aliases)
  const fields = raw?.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities as Record<string, unknown> : undefined
  const asserted = (value: unknown) => value === true || Boolean(value && typeof value === 'object' && 'supported' in value && value.supported === true)
  const metadata = [
    ...(asserted(fields?.streaming) ? ['stream' as const] : []),
    ...((ark?.tools ?? (asserted(fields?.tool_calling) || asserted(fields?.tools))) ? ['tools' as const] : []),
    ...((ark?.structured ?? asserted(fields?.structured_outputs)) ? ['structured' as const] : []),
  ]
  const maxOutputTokens = entry.maxOutputTokens
    ?? (raw ? readContextWindowField(raw, ['max_output_tokens', 'maxOutputTokens', 'max_output_token_length', 'outputTokenLimit', 'output_token_limit']) : undefined)
    ?? limits?.output
  return {
    ...entry,
    ...(Object.keys(contextWindowOptions).length ? { contextWindowOptions } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(advertisedContextWindow && contextWindow && advertisedContextWindow > contextWindow
      ? { advertisedContextWindow }
      : {}),
    ...(autoCompactTriggerTokens ? { autoCompactTriggerTokens } : {}),
    ...(contextWindow && contextWindowSource ? { contextWindowSource } : {}),
    contextWindowStatus,
    ...(reasoningCapability ? { reasoningCapability } : {}),
    ...(typeof productLine === 'string' && productLine.trim() && { productLine: productLine.trim() }),
    ...(typeof baseModelId === 'string' && baseModelId.trim() && { baseModelId: baseModelId.trim() }),
    ...(declaredOperations && { declaredOperations }),
    ...(modelVersion ? { modelVersion } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(compactionCompatibilityId ? { compactionCompatibilityId } : {}),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...((metadata.length || ark?.tools !== undefined || ark?.structured !== undefined) && !entry.capabilities
      && { capabilities: [...(assumeChat ? ['chat' as const] : []), ...metadata] }),
    ...(ark?.webSearch !== undefined && { arkWebSearch: ark.webSearch }),
    ...(aliases.length ? { aliases } : {}),
    ...(outputModalities?.length ? { outputModalities } : {}),
    ...(supportedGenerationMethods?.length ? { supportedGenerationMethods } : {}),
  }
}

export function modelCatalogRouteKey(kind: 'api' | 'cli', routeId: string) {
  return `${kind}:${routeId}`
}

function attachModelRouteIdentity(models: readonly ModelEntry[], input: {
  provider: string
  backendType: string
  productRoute: string
  endpoint?: string
  routeVersion?: string
}) {
  // Match the endpoint used by Main even when the channel left its official address implicit.
  const endpoint = input.backendType === 'native_agent' && ['google', 'anthropic', 'xai', 'xai_api', 'volcengine', 'tencent_hunyuan', 'xiaomi_mimo', 'meta_muse', 'openai-codex'].includes(input.provider)
    ? resolveProviderRouteBaseUrl(input.provider, input.endpoint) : input.endpoint
  const endpointFingerprint = fingerprintProviderEndpoint(endpoint)
  return models.map((model) => {
    const contextWindowIdentity = buildContextWindowCapabilityIdentity({
      provider: input.provider,
      backendType: input.backendType,
      productRoute: input.productRoute,
      endpointFingerprint,
      model: model.id,
      modelVersion: model.modelVersion ?? input.routeVersion ?? model.id,
    })
    if (contextWindowIdentity && input.backendType === 'native_agent') bindOfficialCatalogEndpoint(contextWindowIdentity, endpoint)
    return {
      ...model,
      contextWindowStatus: model.contextWindow ? 'known' as const : 'unknown' as const,
      ...(contextWindowIdentity ? { contextWindowIdentity } : {}),
    }
  })
}

function applyEndpointModelContextWindowOverrides(
  models: ModelEntry[],
  provider: string,
  config: ApiModelConfig,
) {
  const overrides = config.contextWindowOverrides
  const direct = (!config.productRoute || config.productRoute === provider)
    && !config.adapterIdentity && !config.capabilityRoute?.protocolAdapterId
  return models.map((model) => {
    // Keep provider defaults and maximum separate from the selected window.
    // Existing numeric overrides are already effective capacities.
    const version = model.modelVersion ?? config.clientVersion
    const versionedKey = version && version !== model.id ? `${model.id}@${version}` : undefined
    const override = (versionedKey ? overrides?.[versionedKey] : undefined) ?? overrides?.[model.id]
    const defaults = model.contextWindowOptions ?? {
      defaultTokens: model.advertisedContextWindow, defaultEffectiveTokens: model.contextWindow,
    }
    const threshold = direct ? longContextThreshold(provider, config.baseUrl, model.id, defaults) : undefined
    if (!override && !threshold && !defaults.longContextThresholdTokens) return model
    const { longContextThresholdTokens: _previousThreshold, ...windowDefaults } = defaults
    const contextWindowOptions = { ...windowDefaults, ...(threshold && { longContextThresholdTokens: threshold }), selection: override }
    const capacity = resolveModelContextWindow(contextWindowOptions)
    if (!capacity) {
      const { contextWindow: _window, advertisedContextWindow: _advertised, autoCompactTriggerTokens: _trigger, ...rest } = model
      return { ...rest, contextWindowOptions, contextWindowSource: 'unknown' as const, contextWindowStatus: 'unknown' as const }
    }
    const overriddenModel = { ...model }
    delete overriddenModel.advertisedContextWindow
    return {
      ...overriddenModel,
      contextWindowOptions,
      contextWindow: capacity.effectiveTokens,
      ...(capacity.baseTokens ? { advertisedContextWindow: capacity.baseTokens } : {}),
      autoCompactTriggerTokens: capacity.autoCompactTriggerTokens,
      contextWindowSource: override ? 'user_override' as const : defaults.defaultSource ?? model.contextWindowSource,
      contextWindowStatus: 'known' as const,
    }
  })
}

function usesDirectCatalogKey(config: ApiModelConfig) {
  return Boolean(config.apiKey && !config.oauthConfigured && !config.authenticatedFetch
    && !config.adapterIdentity && !config.capabilityRoute?.protocolAdapterId)
}

/** Manual entries and older TokenHub snapshots can lack a window or carry
 * the previous generic estimate. Preserve explicit account metadata. */
function projectSavedHunyuanWindow(model: ModelEntry, baseUrl?: string): ModelEntry {
  if (model.provider !== 'tencent_hunyuan' || model.contextWindowOptions?.selection !== undefined) return model
  const { limits } = resolveCompatibleModelPolicy({ provider: model.provider, baseUrl }, model.id)
  if (!limits?.input) return model
  if (!model.contextWindow && !model.advertisedContextWindow
    && !model.contextWindowOptions?.defaultTokens && !model.contextWindowOptions?.defaultEffectiveTokens) {
    return withContextWindow({ ...model, contextWindowStatus: 'known', contextWindowSource: 'provider_catalog' }, undefined, { limits })
  }
  if (model.contextWindowSource !== 'provider_catalog'
    || model.advertisedContextWindow !== limits.context || model.contextWindow === limits.input) return model
  const previous = deriveContextWindowCapacity({ baseTokens: limits.context })!
  if (model.contextWindow !== previous.effectiveTokens || model.autoCompactTriggerTokens !== previous.autoCompactTriggerTokens) return model
  const { autoCompactTriggerTokens: _previousTrigger, ...entry } = model
  return withContextWindow(entry, undefined, { limits })
}

function canUseMaintainedContextWindow(model: ModelEntry) {
  if (!model.contextWindow) return true
  return model.contextWindowSource === 'maintained_catalog'
    || model.contextWindowSource === 'user_override'
    || model.contextWindowSource === 'heuristic'
    || model.contextWindowSource === 'fallback'
    || model.contextWindowSource === 'unknown'
}

function trustedCatalogRoute(provider: string, config: ApiModelConfig) {
  return !config.capabilityRoute?.protocolAdapterId && isTrustedMaintainedCatalogRoute({
    providerId: provider, selectedBaseUrl: config.baseUrl, productRoute: config.productRoute,
  })
}

function applyCatalogModelMetadata(
  models: ModelEntry[],
  provider: string,
  snapshot: MaintainedModelCatalogSnapshot | null,
  config: ApiModelConfig,
  trusted: boolean,
) {
  const vertex = trusted && provider === GOOGLE_VERTEX_PROVIDER_ID
  if (provider === GOOGLE_VERTEX_PROVIDER_ID && !supportsVertexTranscribe1(config.baseUrl)) {
    models = models.filter(model => !isGeminiTranscribe1Model(model.id))
  }
  if (!snapshot && !vertex) return models
  return models.map((discovered) => {
    const rawVertexId = discovered.id.replace(/^google\//u, '')
    const vertexDisplayName = vertex
      && (!discovered.displayName || discovered.displayName === discovered.id || discovered.displayName === rawVertexId)
      ? lookupGoogleVertexDisplayName(discovered.id)
      : undefined
    const normalizedDiscovered = vertexDisplayName && vertexDisplayName !== discovered.displayName
      ? { ...discovered, displayName: vertexDisplayName }
      : discovered
    const reference = vertex && !normalizedDiscovered.contextWindow
      ? lookupGoogleVertexContextLimit(normalizedDiscovered.id)
      : undefined
    let model = reference ? withContextWindow({
      ...normalizedDiscovered,
      contextWindowSource: 'provider_catalog',
      contextWindowStatus: 'known',
      catalogSourceUrl: reference.sourceUrl,
    }, reference) : normalizedDiscovered
    if (!snapshot) return model
    const inherited = !trusted && !config.capabilityRoute?.protocolAdapterId && !config.adapterIdentity && !config.oauthConfigured
      ? gatewayCatalogHint(provider, model.id) : undefined
    const maintained = inherited
      ? lookupMaintainedModel(snapshot, inherited.providerId, inherited.modelId)
      : trusted ? lookupMaintainedModel(snapshot, provider, model.id, config.baseUrl) : undefined
    if (!maintained) return model
    // A gateway's vendor prefix can suggest capacity, never its tools or supported input types.
    const hints = maintained.hints
    if (!inherited && !model.modelVersion && maintained.modelVersion) model = { ...model, modelVersion: maintained.modelVersion }
    if (hints) {
      model = {
        ...model,
        ...(model.maxOutputTokens === undefined && hints.limit && { maxOutputTokens: hints.limit.output }),
        ...(!inherited && {
          catalogHints: hints,
          ...(model.outputModalities === undefined && hints.modalities && { outputModalities: hints.modalities.output }),
          ...(model.declaredThinking === undefined && hints.reasoning && { supportsThinking: true }),
        }),
      }
    }
    const inputModalities = model.inputModalities ?? (inherited ? undefined : maintained.inputModalities)
    const releaseDate = model.releaseDate
      ?? (inherited ? undefined : maintained.releaseDate)
    if (!canUseMaintainedContextWindow(model) || maintained.contextWindow === undefined) {
      return (inputModalities === undefined || inputModalities === model.inputModalities)
        && (releaseDate === undefined || releaseDate === model.releaseDate)
        ? model
        : {
            ...model,
            ...(inputModalities === undefined ? {} : { inputModalities }),
            ...(releaseDate === undefined ? {} : { releaseDate }),
          }
    }
    const capacity = deriveContextWindowCapacity({ baseTokens: maintained.contextWindow })!
    return {
      ...model,
      contextWindow: capacity.effectiveTokens,
      contextWindowOptions: { defaultTokens: maintained.contextWindow, defaultEffectiveTokens: capacity.effectiveTokens,
        maximumTokens: maintained.contextWindow, defaultAutoCompactTriggerTokens: capacity.autoCompactTriggerTokens, defaultSource: 'maintained_catalog' as const },
      advertisedContextWindow: maintained.contextWindow,
      autoCompactTriggerTokens: capacity.autoCompactTriggerTokens,
      contextWindowSource: 'maintained_catalog' as const,
      contextWindowStatus: 'known' as const,
      contextWindowCatalogIdentity: snapshot.identity,
      ...(releaseDate ? { releaseDate } : {}),
      ...(inputModalities === undefined ? {} : { inputModalities }),
    }
  })
}

function applyProviderStructuredToolsCapabilities(
  models: ModelEntry[],
  provider: string,
  config: ApiModelConfig,
) {
  // Native Responses providers own their tool protocol; the legacy
  // OpenAI-compatible capability projection must not classify them.
  if (provider === 'openai-codex' || isXaiChannel(provider)) return models
  return models.map((model) => ({
    ...model,
    structuredToolsCapability: readProviderStructuredToolsCapability(
      modelToolsIdentity({ ...config.capabilityRoute, provider, model: model.id, baseUrl: config.capabilityRoute?.baseUrl ?? config.baseUrl,
        apiKeyEntryId: config.credentialIdentity, apiKey: config.apiKey }, model.modelVersion),
    ),
  }))
}

export interface ModelFetcherOptions {
  /** Main must inject the maintained catalog; omitted/null keeps this service offline. */
  maintainedCatalog?: MaintainedModelCatalog | null
  /** Publishes a cold/background catalog enrichment without delaying model discovery. */
  onMaintainedCatalogUpdate?: (models: Readonly<Record<string, readonly ModelEntry[]>>) => void
}

export interface ModelFetchAllOptions {
  force?: boolean
}

export class ModelFetcher {
  private cache = new BoundedLruMap<string, CacheItem>(MODEL_FETCHER_CACHE_MAX_ENTRIES)
  private readonly maintainedCatalog: MaintainedModelCatalog | null
  private readonly onMaintainedCatalogUpdate?: ModelFetcherOptions['onMaintainedCatalogUpdate']
  private fetchGeneration = 0

  constructor(options: ModelFetcherOptions = {}) {
    this.maintainedCatalog = options.maintainedCatalog ?? null
    this.onMaintainedCatalogUpdate = options.onMaintainedCatalogUpdate
  }

  /**
   * 获取所有可用模型
   * - apiConfigs: 有 API Key 的 provider 配置
   * - cliBackends: CLI 后端状态（已安装/可用）
   */
  async fetchAll(
    apiConfigs: Record<string, ApiModelConfig>,
    cliBackends?: Array<{
      id: string
      installed: boolean
      available: boolean
      version?: string
      productRoute?: string
      models?: readonly ModelEntry[]
    }>,
    options: ModelFetchAllOptions = {},
  ): Promise<Record<string, ModelEntry[]>> {
    const fetchGeneration = ++this.fetchGeneration
    const results: Record<string, ModelEntry[]> = {}
    const tasks: Array<Promise<void>> = []
    const cachedMaintainedCatalog = this.maintainedCatalog?.peek?.() ?? null
    const maintainedRoutes = new Set<string>()
    const discoveredApiModels = new Map<string, ModelEntry[]>()

    // 1. CLI 自有目录或本地缓存（不读取 HBS API 凭据）
    if (cliBackends) {
      for (const backend of cliBackends) {
        if (!backend.available) continue

        const cliProvider = cliToApiProvider[backend.id]
        if (!cliProvider) continue

        // Grok's authentication probe already runs `grok models`; reuse that
        // live result instead of issuing a second command or borrowing xAI API models.
        const discovery = backend.id === 'grok_build'
          ? Promise.resolve(backend.models ?? [])
          : this.fetchFromCliCache(backend.id, {
            version: backend.version,
            productRoute: backend.productRoute,
          })
        tasks.push(
          discovery
            .then(async (models) => {
              if (models.length > 0 || backend.id === 'grok_build') {
                results[modelCatalogRouteKey('cli', backend.id)] = attachModelRouteIdentity(models, {
                  provider: cliProvider,
                  backendType: backend.id,
                  productRoute: backend.productRoute ?? backend.id,
                  endpoint: `cli:${backend.id}`,
                  routeVersion: backend.version,
                })
              }
            })
            .catch(() => {}),
        )
      }
    }

    // 2. API Key 拉取（如果 CLI 缓存没覆盖到）
    for (const [provider, config] of Object.entries(apiConfigs)) {
      if (!config.apiKey && !config.oauthConfigured && !config.keyless) continue

      tasks.push(
        this.fetchFromApi(provider, config, options.force === true)
          .then((models) => {
            // API 结果优先级更高（更实时），覆盖 CLI 缓存
            if (models.length > 0) {
              discoveredApiModels.set(provider, models)
              const trusted = trustedCatalogRoute(provider, config)
              if (trusted) maintainedRoutes.add(provider)
              const modelsWithMetadata = applyCatalogModelMetadata(models, provider, cachedMaintainedCatalog, config, trusted)
              results[modelCatalogRouteKey('api', provider)] = attachModelRouteIdentity(
                applyEndpointModelContextWindowOverrides(modelsWithMetadata, provider, config),
                {
                  provider,
                  backendType: 'native_agent',
                  productRoute: config.productRoute ?? provider,
                  endpoint: config.baseUrl,
                  routeVersion: config.clientVersion,
                },
              )
            }
          })
          .catch((err) => {
            console.warn(`[ModelFetcher] ${provider} API 拉取失败:`, err?.message ?? err)
          }),
      )
    }

    await Promise.allSettled(tasks)
    for (const [provider, apiConfig] of Object.entries(apiConfigs)) {
      const routeKey = modelCatalogRouteKey('api', provider)
      const models = results[routeKey]
      if (!models) continue
      const enrichedModels = applyProviderStructuredToolsCapabilities(models, provider, apiConfig)
      results[routeKey] = enrichedModels
      // Compatibility alias for older renderers. Route-aware consumers must
      // use api:<provider> or cli:<backend> and never join on provider alone.
      results[provider] = enrichedModels
    }
    for (const backend of cliBackends ?? []) {
      const provider = cliToApiProvider[backend.id]
      const routeModels = results[modelCatalogRouteKey('cli', backend.id)]
      if (provider && routeModels && !results[provider]) {
        results[provider] = routeModels
      }
    }
    this.scheduleMaintainedCatalogRefresh(
      maintainedRoutes,
      {
        apiConfigs,
        cachedCatalogIdentity: cachedMaintainedCatalog?.identity,
        discoveredApiModels,
        fetchGeneration,
        results,
      },
    )
    return results
  }

  private scheduleMaintainedCatalogRefresh(
    maintainedRoutes: ReadonlySet<string>,
    input: Readonly<{
      apiConfigs: Readonly<Record<string, ApiModelConfig>>
      cachedCatalogIdentity?: string
      discoveredApiModels: ReadonlyMap<string, readonly ModelEntry[]>
      fetchGeneration: number
      results: Readonly<Record<string, ModelEntry[]>>
    }>,
  ) {
    if (!this.maintainedCatalog || maintainedRoutes.size === 0) return

    // The public catalog only enriches bounded model metadata. Provider and CLI model
    // discovery does not wait for this optional network request. This aggregate
    // read honors the public catalog's freshness policy.
    void this.maintainedCatalog.get().then((snapshot) => {
      if (
        !snapshot
        || snapshot.identity === input.cachedCatalogIdentity
        || input.fetchGeneration !== this.fetchGeneration
      ) return

      const nextResults: Record<string, ModelEntry[]> = { ...input.results }
      let changed = false
      for (const provider of maintainedRoutes) {
        const config = input.apiConfigs[provider]
        const routeKey = modelCatalogRouteKey('api', provider)
        const discoveredModels = input.discoveredApiModels.get(provider)
        if (!config || !discoveredModels) continue

        const enrichedModels = applyProviderStructuredToolsCapabilities(
          attachModelRouteIdentity(
            applyEndpointModelContextWindowOverrides(
              applyCatalogModelMetadata([...discoveredModels], provider, snapshot, config, trustedCatalogRoute(provider, config)),
              provider, config,
            ),
            {
              provider,
              backendType: 'native_agent',
              productRoute: config.productRoute ?? provider,
              endpoint: config.baseUrl,
              routeVersion: config.clientVersion,
            },
          ),
          provider,
          config,
        )
        nextResults[routeKey] = enrichedModels
        nextResults[provider] = enrichedModels
        changed = true
      }
      if (changed && this.onMaintainedCatalogUpdate) {
        // Publish after the caller has committed the synchronous discovery
        // result; otherwise an already-resolved refresh could be overwritten by
        // the handler's immediately following registry replacement.
        setTimeout(() => {
          if (input.fetchGeneration === this.fetchGeneration) {
            try {
              this.onMaintainedCatalogUpdate?.(nextResults)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              console.debug(`[ModelFetcher] Maintained model catalog publish failed: ${message}`)
            }
          }
        }, 0)
      }
    }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        console.debug(`[ModelFetcher] Maintained model catalog unavailable: ${message}`)
      })
  }

  // ─── CLI 本地缓存读取 ───

  /** 从 CLI 本地缓存文件读取模型列表 */
  async fetchFromCliCache(
    cliId: string,
    route: { version?: string; productRoute?: string } = {},
  ): Promise<ModelEntry[]> {
    const cacheKey = `cli_${cliId}_${createHash('sha256')
      .update(route.productRoute ?? cliId)
      .update('\0')
      .update(route.version ?? '')
      .digest('hex')
      .slice(0, 16)}`
    const cached = this.cache.get(cacheKey)
    if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data
    if (cached) this.cache.delete(cacheKey)

    let models: ModelEntry[]
    switch (cliId) {
      case 'codex':
        models = await this.readCodexModelsInfo()
        break
      case 'claude_code':
        models = this.readClaudeModelsInfo()
        break
      default:
        models = []
    }

    if (models.length > 0) {
      this.cache.set(cacheKey, { data: models, ts: Date.now() })
    }
    return models
  }

  /** Codex: prefer app-server model/list; cache is only a fallback. */
  private async readCodexModelsInfo(): Promise<ModelEntry[]> {
    const cachedModels = this.readCodexModelsCacheFallback()
    const appServerModels = await this.fetchCodexModelsFromAppServer()
    if (appServerModels.length > 0) {
      console.log(`[ModelFetcher] Codex app-server: ${appServerModels.length} models`)
      return enrichCodexAppServerModels(appServerModels, cachedModels)
    }

    return cachedModels
  }

  private async fetchCodexModelsFromAppServer(): Promise<ModelEntry[]> {
    const invocation = resolveCliSpawnCommand('codex', ['app-server'])

    return await new Promise<ModelEntry[]>((resolve) => {
      let proc: ReturnType<typeof spawn> | null = null
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      let settled = false
      let stdoutBuffer = ''
      let stderrBuf = ''
      let requestCounter = 0
      const pending = new Map<string, {
        resolve: (value: unknown) => void
        reject: (error: Error) => void
      }>()

      const finish = (models: ModelEntry[]) => {
        if (settled) return
        settled = true
        if (timeoutHandle) clearTimeout(timeoutHandle)
        for (const request of pending.values()) request.reject(new Error('Codex model-list probe ended'))
        pending.clear()
        terminateChildProcess(proc)
        resolve(models)
      }

      const warnAndFinish = (error?: unknown) => {
        if (settled) return
        const message = error instanceof Error ? error.message : String(error ?? '')
        const stderr = sanitizeCliStderr('codex', stderrBuf)
        console.warn('[ModelFetcher] Codex app-server model/list 失效:', (stderr || message).slice(0, 200))
        finish([])
      }

      const write = (payload: Record<string, unknown>) => {
        if (settled || !proc?.stdin) throw new Error('Codex model-list probe is closed')
        proc.stdin.write(`${JSON.stringify(payload)}\n`)
      }

      const request = (method: string, params?: Record<string, unknown>) => {
        requestCounter += 1
        const id = `model-list-${requestCounter}`
        return new Promise<unknown>((resolveRequest, rejectRequest) => {
          pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
          write({ id, method, ...(params ? { params } : {}) })
        })
      }

      const notify = (method: string, params?: Record<string, unknown>) => {
        write({ method, ...(params ? { params } : {}) })
      }

      try {
        const localeGuard = createRuntimeProcessLocaleGuard()
        const stdoutDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
        const stderrDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
        proc = spawn(invocation.command, invocation.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
          env: localeGuard.env,
        })

        timeoutHandle = setTimeout(() => {
          warnAndFinish(new Error('timeout'))
        }, CODEX_MODEL_LIST_TIMEOUT_MS)

        proc.stdin?.on('error', warnAndFinish)
        proc.stdout?.on('data', (data: Buffer) => {
          if (settled) return
          stdoutBuffer += stdoutDecoder.decode(data)
          const lines = stdoutBuffer.split(/\r?\n/)
          stdoutBuffer = lines.pop() ?? ''

          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed) continue

            let message: unknown
            try {
              message = JSON.parse(trimmed)
            } catch {
              continue
            }
            if (!message || typeof message !== 'object' || Array.isArray(message)) continue
            const msgRecord = message as Record<string, unknown>

            if (typeof msgRecord.id !== 'string') continue
            const pendingRequest = pending.get(msgRecord.id)
            if (!pendingRequest) continue
            pending.delete(msgRecord.id)

            if (msgRecord.error !== undefined && msgRecord.error !== null) {
              const errorRecord = typeof msgRecord.error === 'object' && !Array.isArray(msgRecord.error)
                ? msgRecord.error as Record<string, unknown>
                : undefined
              pendingRequest.reject(new Error(
                typeof errorRecord?.message === 'string'
                  ? errorRecord.message
                  : JSON.stringify(msgRecord.error),
              ))
            } else {
              pendingRequest.resolve(msgRecord.result)
            }
          }
        })

        proc.stderr?.on('data', (data: Buffer) => {
          stderrBuf = appendCappedStderr(stderrBuf, stderrDecoder.decode(data))
        })

        proc.on('error', warnAndFinish)
        proc.on('close', () => {
          stderrBuf = appendCappedStderr(stderrBuf, stderrDecoder.flush())
          stdoutBuffer += stdoutDecoder.flush()
          if (!settled) warnAndFinish(new Error('closed'))
        })
      } catch (error) {
        warnAndFinish(error)
        return
      }

      request('initialize', {
        clientInfo: {
          name: 'HongBaoShu',
          version: '1.0.0',
        },
        capabilities: null,
      })
        .then(() => {
          notify('initialized')
          return request('model/list', { includeHidden: false })
        })
        .then((result) => {
          finish(normalizeCodexAppServerModels(result))
        })
        .catch(warnAndFinish)
    })
  }

  private readCodexModelsCacheFallback(): ModelEntry[] {
    const cachePath = path.join(homedir(), '.codex', 'models_cache.json')
    if (!existsSync(cachePath)) return CODEX_FALLBACK_MODELS

    try {
      const raw = readFileSync(cachePath, 'utf-8')
      const data: unknown = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return CODEX_FALLBACK_MODELS
      }
      const rawModels = (data as Record<string, unknown>).models
      const models: ModelEntry[] = []

      for (const m of Array.isArray(rawModels) ? rawModels : []) {
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue
        const modelRecord = m as Record<string, unknown>
        // 只显示 visibility=list 的模型
        if (modelRecord.visibility !== 'list' || typeof modelRecord.slug !== 'string' || !modelRecord.slug.trim()) continue
        const slug = modelRecord.slug.trim()
        const displayNameHint = typeof modelRecord.display_name === 'string' ? modelRecord.display_name : undefined
        const reasoningLevels = Array.isArray(modelRecord.supported_reasoning_levels)
          ? modelRecord.supported_reasoning_levels
          : []

        models.push(withContextWindow({
          id: slug,
          displayName: openAIDisplayName(slug, displayNameHint),
          supportsThinking: reasoningLevels.length > 0,
          provider: 'openai',
          contextWindowSource: 'provider_catalog',
        }, modelRecord))
      }

      const merged = mergeModels(
        models.filter((model) => model.id !== 'gpt-5.5'),
        CODEX_FALLBACK_MODELS,
      )
      console.log(`[ModelFetcher] Codex 本地缓存: ${merged.length} 个模型`)
      return merged
    } catch (err) {
      console.warn('[ModelFetcher] Codex 缓存读取失败:', err)
      return CODEX_FALLBACK_MODELS
    }
  }

  /** Claude Code: 从 settings.json 读取已知模型信息 */
  private readClaudeModelsInfo(): ModelEntry[] {
    // Claude Code 没有 models_cache。
    // 这里仅在检测到本地 Claude 凭据文件存在时返回一组静态已知模型，
    // 不会消费 OAuth token，也不会用 Claude 凭据直连 Anthropic API。
    const credsPath = path.join(homedir(), '.claude', '.credentials.json')
    if (!existsSync(credsPath)) return []

    // Claude Code 已登录时，返回已知的 Anthropic 当前模型
    // 后续显式配置的 Anthropic API key 拉取会覆盖这个列表
    return CLAUDE_CODE_FALLBACK_MODELS
  }

  // ─── API 拉取 ───

  /** Uncached discovery for saved catalogs, isolated draft previews and connection tests.
   * Errors are deliberately not converted to fallback success here.
   */
  async fetchProviderCatalog(provider: string, config: ApiModelConfig): Promise<ModelEntry[]> {
    return this.requestApiModels(provider, config)
  }

  /** Reapply current metadata/overrides to a durable snapshot without making a request. */
  projectProviderCatalog(provider: string, config: ApiModelConfig, models: ModelEntry[]): ModelEntry[] {
    const trusted = trustedCatalogRoute(provider, config)
    let saved = models
    if (usesDirectCatalogKey(config)) {
      if (provider === 'tencent_hunyuan') saved = models.map(model => projectSavedHunyuanWindow(model, config.baseUrl))
      if (trusted && (provider === 'xai' || provider === 'xai_api') && isOfficialXaiEndpoint(config.baseUrl)) {
        // Old snapshots may predate the published window. Do not introduce a new catalog member.
        saved = models.map(model => model.id === GROK_5_BETA.id && !model.contextWindow && !model.advertisedContextWindow
          && !model.contextWindowOptions?.defaultTokens && !model.contextWindowOptions?.defaultEffectiveTokens
          ? withContextWindow({ ...model, contextWindowStatus: 'known', contextWindowSource: 'provider_catalog' },
            undefined, { limits: { context: GROK_5_BETA.contextWindow } })
          : model)
      }
    }
    return applyProviderStructuredToolsCapabilities(attachModelRouteIdentity(
      applyEndpointModelContextWindowOverrides(
        applyCatalogModelMetadata(saved, provider, this.maintainedCatalog?.peek?.() ?? null, config, trusted),
        provider, config,
      ),
      {
        provider,
        backendType: 'native_agent',
        productRoute: config.productRoute ?? provider,
        endpoint: config.baseUrl,
        routeVersion: config.clientVersion,
      },
    ), provider, config)
  }

  /** 根据 provider 从 API 拉取 */
  private async fetchFromApi(
    provider: string,
    config: ApiModelConfig,
    force = false,
  ): Promise<ModelEntry[]> {
    const cacheKey = `api_${provider}_${fingerprintApiModelConfig(config)}`
    const cached = this.cache.get(cacheKey)
    if (!force && cached && Date.now() - cached.ts < CACHE_TTL) return cached.data

    let models: ModelEntry[]
    try {
      models = await this.requestApiModels(provider, config)
    } catch (error) {
      if (cached) return cached.data
      if (provider === 'openai-codex') return CODEX_FALLBACK_MODELS
      if (isXaiChannel(provider)) return XAI_RESPONSES_FALLBACK_MODELS.map(row => ({ ...row, provider }))
      throw error
    }
    this.cache.set(cacheKey, { data: models, ts: Date.now() })
    return models
  }

  private async requestApiModels(provider: string, config: ApiModelConfig): Promise<ModelEntry[]> {
    const signal = createModelCatalogRequestSignal(config.request)
    if (subscriptionPreset(provider)) requireProviderRouteBaseUrl(provider, config.baseUrl)
    if (provider === 'doubao_voice') {
      // There is no chat /models route. Discovery never opens a billable socket.
      signal?.throwIfAborted()
      if (!config.apiKey || config.capabilityRoute?.protocolAdapterId || !realtimeEndpoint(provider, config.baseUrl)) {
        throw new Error('provider_endpoint_invalid')
      }
      return config.includeModalities ? realtimeModels.doubao_voice.map(({ id, label }) => ({
        id, displayName: label, provider, supportsThinking: false, capabilities: ['live'], catalogSource: 'official_reference',
      })) : []
    }
    try {
      const binding = config.capabilityRoute?.protocolAdapterId
      const models = binding
        ? await (await import('../adapters/provider-adapter-catalog')).fetchAdapterCatalog(
          binding, provider, config, signal,
          (ownedSignal, messages) => this.fetchApiModels(provider, {
            ...config, ...(messages && { messagesCatalog: true }),
          }, ownedSignal),
        ).then(rows => rows.map(row => {
          if (!('metadata' in row)) return row
          const { metadata, ...entry } = row
          return withContextWindow({ ...entry, provider }, metadata)
        }))
        : await this.fetchApiModels(provider, config, signal)
      signal?.throwIfAborted()
      // Contributor variants have different data terms. Even a plugin using the
      // standard catalog must not opt a user in. Explicit wire IDs stay intact.
      return provider === 'meta_muse' && isOfficialMetaEndpoint(config.baseUrl)
        ? models.filter(model => !/-contributor$/iu.test(model.id.trim())) : models
    } catch (error) { signal?.throwIfAborted(); throw error }
  }

  private async fetchApiModels(provider: string, config: ApiModelConfig, signal?: AbortSignal): Promise<ModelEntry[]> {
    let models: ModelEntry[]
    if (config.managedInventory) return config.managedInventory
    const plan = !config.capabilityRoute?.protocolAdapterId && subscriptionRoute(provider, config.baseUrl)
    if (plan) {
      if (!config.apiKey) throw new Error('No API key is configured.')
      const endpoint = requireProviderRouteBaseUrl(provider, config.baseUrl)
      const reference = officialReferenceModels(provider, endpoint) ?? []
      // MiniMax publishes a reference list rather than an account inventory.
      // A missing list route is not evidence of successful authentication.
      if (plan.protocol !== 'anthropic_messages') {
        try {
          const found = await this.fetchOpenAIModels(config, endpoint, plan.id, signal)
          const hints = new Map(reference.map(model => [model.id, model]))
          return found.map(model => {
            const hint = hints.get(model.id)
            if (!hint) return model
            const entry = { ...model, inputModalities: model.inputModalities ?? hint.inputModalities }
            if (entry.contextWindow || !hint.contextWindow) return entry
            return withContextWindow({ ...entry, contextWindow: hint.contextWindow, contextWindowStatus: 'known' })
          })
        } catch (error) {
          if (!(error && typeof error === 'object' && 'status' in error && (error.status === 404 || error.status === 405))) throw error
        }
      }
      return reference.map(model => withContextWindow(model))
    }
    if (config.ollamaCatalog && config.baseUrl) {
      // /v1/models omits the cloud origin of user-named aliases. The native
      // inventory uses the same IDs as the desktop panel and does not run a model.
      const tags = await new DesktopOllamaApi(config.baseUrl).files(signal ?? new AbortController().signal)
      return tags.filter(row => !/embed|moderation/iu.test(row.name)).map(row => ({
        id: row.name, displayName: row.name, provider, supportsThinking: false,
        ...(row.cloud && { ollamaCloud: true }),
      }))
    }
    if (config.messagesCatalog) {
      // The dual-protocol services publish one model catalog for both wire formats.
      const official = officialDualProtocolEndpoints(provider, config.baseUrl)
      if (official) config = { ...config, baseUrl: official.openai }
      else {
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        return this.fetchAnthropicModels(config.apiKey, requireProviderRouteBaseUrl(provider, config.baseUrl), signal, provider)
      }
    }
    if (config.googleCatalog) {
      if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
      return this.fetchGeminiModels(config.apiKey, signal, requireProviderRouteBaseUrl(provider, config.baseUrl), provider, config.includeModalities)
    }
    switch (provider) {
      case 'openai-codex':
        if (!config.authenticatedFetch) throw new Error('OAuth credentials are unavailable.')
        models = await this.fetchOpenAICodexModels(config, signal)
        break
      case 'anthropic':
        if (!config.apiKey) throw new Error('No API key is configured.')
        models = await this.fetchAnthropicModels(config.apiKey, config.baseUrl, signal)
        break
      case 'openai':
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        models = await this.fetchOpenAIModels(config, config.baseUrl, 'openai', signal)
        break
      case GOOGLE_VERTEX_PROVIDER_ID:
        if (!config.apiKey) throw new Error('No Vertex AI Cloud credential is configured.')
        models = (await fetchGoogleVertexModels(config.apiKey, config.baseUrl, { signal }))
          .filter((model) => config.includeModalities || !isNonChatGeminiCatalogModelId(model.id))
        break
      case 'google':
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        models = config.apiKey && isTrustedMaintainedCatalogRoute({
          providerId: 'google',
          selectedBaseUrl: config.baseUrl,
          productRoute: config.productRoute,
        })
          ? await this.fetchGeminiModels(config.apiKey, signal, undefined, 'google', config.includeModalities)
          : await this.fetchOpenAIModels(config, config.baseUrl, 'google', signal)
        break
      case 'deepseek':
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        models = await this.fetchOpenAIModels(config, config.baseUrl || DEEPSEEK_DEFAULT_BASE_URL, 'deepseek', signal)
        break
      case 'qwen': {
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        const baseUrl = resolveProviderRouteBaseUrl(provider, config.baseUrl)!
        models = isBailianCatalogRoute(baseUrl)
          ? (await fetchBailianModelRecords(config.apiKey ?? '', baseUrl, signal)).map((raw) => withContextWindow({
              id: raw.id as string, displayName: getOpenAICompatibleDisplayName(raw) || raw.id as string,
              supportsThinking: Array.isArray(raw.capabilities)
                ? raw.capabilities.includes('Reasoning')
                : Boolean(resolveCompatibleModelPolicy({ provider, baseUrl }, raw.id as string).reasoning), provider,
            }, raw))
          : await this.fetchOpenAIModels(config, baseUrl, provider, signal)
        break
      }
      case 'moonshotai':
      case 'zhipuai':
      case 'minimax': {
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        const baseUrl = resolveProviderRouteBaseUrl(provider, config.baseUrl)!
        models = officialReferenceModels(provider, baseUrl)?.map((model) => withContextWindow(model))
          ?? await this.fetchOpenAIModels(config, baseUrl, provider, signal)
        break
      }
      case 'tencent_hunyuan':
      case 'meta_muse':
      case 'xiaomi_mimo':
      case 'volcengine': {
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        models = await this.fetchOpenAIModels(config, resolveProviderRouteBaseUrl(provider, config.baseUrl), provider, signal)
        break
      }
      case 'xai_api':
      case 'grok_subscription':
      case 'xai': {
        if (!config.authenticatedFetch && !config.apiKey) throw new Error('No API key or OAuth credential is configured.')
        models = await this.fetchXaiModels(config.baseUrl?.trim() || XAI_DEFAULT_BASE_URL, config, signal)
        if (provider !== 'xai') models = models.map(row => ({ ...row, provider }))
        break
      }
      default:
        if (!config.apiKey && !config.keyless) throw new Error('No API key is configured.')
        models = await this.fetchOpenAIModels(config, requireProviderRouteBaseUrl(provider, config.baseUrl), 'compatible', signal)
    }

    return models
  }

  private async fetchOpenAICodexModels(config: ApiModelConfig, signal?: AbortSignal): Promise<ModelEntry[]> {
    const baseUrl = (config.baseUrl?.trim() || 'https://chatgpt.com/backend-api').replace(/\/+$/, '')
    const codexBaseUrl = baseUrl.endsWith('/codex/responses')
      ? baseUrl.slice(0, -'/responses'.length)
      : baseUrl.endsWith('/codex')
        ? baseUrl
        : `${baseUrl}/codex`
    const url = new URL(`${codexBaseUrl}/models`)
    url.searchParams.set(
      'client_version',
      config.clientVersion?.trim() || OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION,
    )
    const response = await config.authenticatedFetch!(url, {
      headers: { Accept: 'application/json' },
      signal,
    })
    if (!response.ok) throw new Error(`ChatGPT subscription models API ${response.status}`)

    const payload: unknown = await response.json()
    if (!payload || typeof payload !== 'object') throw new Error('Invalid ChatGPT models response.')
    const record = payload as Record<string, unknown>
    const items = Array.isArray(record.models) ? record.models : Array.isArray(record.data) ? record.data : null
    if (!items) throw new Error('Invalid ChatGPT models response.')
    const official = !config.adapterIdentity && !config.capabilityRoute?.protocolAdapterId && resolveOfficialOpenAICodexEndpoint(baseUrl)
    const models: ModelEntry[] = []
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rawModel = item as Record<string, unknown>
      if (rawModel.visibility !== 'list') continue
      const id = typeof rawModel.slug === 'string'
        ? rawModel.slug.trim()
        : typeof rawModel.id === 'string'
          ? rawModel.id.trim()
          : ''
      if (!id) continue
      const displayName = typeof rawModel.display_name === 'string' && rawModel.display_name.trim()
        ? rawModel.display_name.trim()
        : openAIDisplayName(id)
      const reasoningLevels = readStringArray(rawModel.supported_reasoning_levels)
      models.push(withContextWindow({
        id,
        displayName,
        supportsThinking: Boolean(reasoningLevels?.length),
        provider: 'openai-codex',
        ...(official && typeof rawModel.supports_reasoning_effort_updates === 'boolean'
          && { codexReasoningEffortUpdates: rawModel.supports_reasoning_effort_updates }),
      }, rawModel))
    }

    console.log(`[ModelFetcher] ChatGPT subscription API: ${models.length} models`)
    return models
  }

  private async fetchAnthropicModels(apiKey: string | undefined, baseUrl?: string, signal?: AbortSignal, provider = 'anthropic'): Promise<ModelEntry[]> {
    const normalizedBaseUrl = normalizeAnthropicSdkBaseUrl(baseUrl)
    const official = provider.trim().toLowerCase() === 'anthropic' && isOfficialAnthropicMessagesEndpoint(baseUrl)
    const client = new AnthropicInferenceClient({
      ...(apiKey ? anthropicClientWireOptions(apiKey, provider, baseUrl) : { apiKey: null, authToken: null, defaultHeaders: {
        'anthropic-version': official ? ANTHROPIC_API_VERSION_2026_10_21 : ANTHROPIC_LEGACY_API_VERSION,
        'x-api-key': null,
        Authorization: null,
      } }),
      ...(normalizedBaseUrl ? { baseURL: normalizedBaseUrl } : {}),
      fetch: apiKey
        ? createAnthropicRelayAuthFallbackFetch(restrictLoopbackFetch(baseUrl, resolveProviderHostFetch()), { apiKey, provider, baseUrl })
        : restrictLoopbackFetch(baseUrl, resolveProviderHostFetch()),
      openTelemetry: false,
    })
    const models: ModelEntry[] = []
    const page = await client.models.list({ limit: 100 }, { signal })

    for await (const model of page) {
      const item: unknown = model
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rawModel = item as Record<string, unknown>
      const id = typeof rawModel.id === 'string' ? rawModel.id.trim() : ''
      if (!id) continue
      const capabilities = rawModel.capabilities && typeof rawModel.capabilities === 'object'
        ? rawModel.capabilities as Record<string, unknown>
        : null
      const thinking = capabilities?.thinking && typeof capabilities.thinking === 'object'
        ? capabilities.thinking as Record<string, unknown>
        : null
      const reference = official ? claude56Limits(id) : undefined
      models.push(withContextWindow({
        id,
        displayName: getOpenAICompatibleDisplayName(rawModel) || id,
        supportsThinking: thinking?.supported === true || (thinking?.supported === undefined && Boolean(reference)),
        provider,
        ...(reference && { maxOutputTokens: reference.outputTokenLimit }),
        ...(official ? readClaudeModelMetadata(rawModel, id, readModelReasoningCapabilityFromRecord(rawModel)) : {}),
        ...(official && typeof rawModel.max_tokens === 'number' && Number.isSafeInteger(rawModel.max_tokens) && rawModel.max_tokens > 0
          ? { maxOutputTokens: rawModel.max_tokens } : {}),
      }, rawModel, reference ? { limits: { context: reference.contextWindow } } : {}))
    }

    console.log(`[ModelFetcher] Anthropic API: ${models.length} 个模型`)
    return models
  }

  private async fetchOpenAIModels(
    config: ApiModelConfig,
    baseUrl: string | undefined,
    route: 'openai' | 'compatible' | 'deepseek' | 'google' | 'qwen' | 'moonshotai' | 'zhipuai' | 'minimax' | 'volcengine' | 'tencent_hunyuan' | 'xiaomi_mimo' | 'meta_muse' | typeof SUBSCRIPTION_PRESETS[number]['id'],
    signal?: AbortSignal,
  ): Promise<ModelEntry[]> {
    const { apiKey, includeModalities } = config
    const providerHint = route === 'compatible' ? 'openai' : route
    const official = providerHint === 'openai' && resolveOfficialOpenAIEndpoint(baseUrl) !== undefined
    const directKey = usesDirectCatalogKey(config)
    const officialHy = directKey && providerHint === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(baseUrl)
    const officialMeta = directKey && providerHint === 'meta_muse' && isOfficialMetaEndpoint(baseUrl)
    const officialMimo = directKey && providerHint === 'xiaomi_mimo' && isOfficialMimoEndpoint(baseUrl)
    const officialArk = directKey && providerHint === 'volcengine' && isOfficialArkEndpoint(baseUrl)
    const endpoint = providerHint === 'openai' && baseUrl
      ? resolveOfficialOpenAIEndpoint(baseUrl) ?? baseUrl
      : baseUrl
    const client = new OpenAI({
      ...openAICompatibleClientAuth(apiKey),
      baseURL: endpoint || OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
      fetch: restrictLoopbackFetch(endpoint, resolveProviderHostFetch()),
    })
    const entries = route === 'openai' && official && directKey
      ? await fetchOpenAIModelRecords(client, signal)
      : (await readOpenAIBufferedInference(client, client.models.list({}, { signal }), { signal })).data
    const models: ModelEntry[] = []

    for (const model of entries) {
      const item: unknown = model
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rawModel = item as Record<string, unknown>
      const modelId = typeof rawModel.id === 'string' ? rawModel.id.trim() : ''
      if (!modelId) continue
      const id = modelId.toLowerCase()
      if (id.includes('embed') || id.includes('moderation')) continue
      if (officialMeta && !/^muse-(?:wonder|spark|ember)(?:-|$)/u.test(id)) {
        const media = META_MEDIA.find(item => item.id === modelId)
        if (includeModalities && media) models.push({
          id: modelId, provider: providerHint, displayName: media.label, supportsThinking: false,
          capabilities: media.kind === 'image' ? ['image', 'image-edit'] : [media.kind],
        })
        continue
      }
      if (officialArk && id === SEED_AUDIO_MODEL) {
        if (includeModalities) models.push({ id, displayName: 'Seed Audio 1.5', provider: providerHint, supportsThinking: false, capabilities: ['audio'] })
        continue
      }
      const hy3d = officialHy && HUNYUAN_3D_MODELS.find(entry => entry.id === id)
      if (hy3d) {
        if (includeModalities) models.push({
          id: hy3d.id, displayName: hy3d.label, provider: providerHint, supportsThinking: false, capabilities: ['model3d'],
          ...(rawModel.status === 'offline' && { lifecycle: 'retired' as const }),
          ...(rawModel.status === 'pre-offline' && { lifecycle: 'deprecated' as const }),
        })
        continue
      }
      if (officialHy && (rawModel.status === 'offline' || (!isHunyuanChatModel(id) && id !== 'kimi-k3.2-flash'))) continue
      const shutdownDate = official ? parseModelShutdownDate(rawModel.shutdown_date) : undefined
      const lifecycle = shutdownDate === undefined ? {} : { shutdownDate }
      const modalities = rawModel.modalities && typeof rawModel.modalities === 'object' && !Array.isArray(rawModel.modalities)
        ? rawModel.modalities as Record<string, unknown> : undefined
      const outputs = readStringArray(rawModel.output_modalities ?? rawModel.outputModalities ?? modalities?.output_modalities ?? modalities?.output)
      const mediaOnly = /(?:^|\/)gpt-live-/iu.test(id) || (outputs ? !outputs.includes('text') :
        id.includes('tts') || id.includes('whisper') || id.includes('dall-e') || id.includes('image') || id.includes('transcribe')
        || id.includes('realtime') || id.includes('audio') || /(?:^|[/:])sora(?:$|[-_.])/u.test(id)
        || id.includes('seedream') || id.includes('seedance') || isNonChatGeminiCatalogModelId(id)
        || officialMimo && /(?:^|-)asr(?:-|$)/u.test(id)
        || officialArk && typeof rawModel.domain === 'string' && /^(?:3DGeneration|Audio)$/iu.test(rawModel.domain.trim())
        || typeof rawModel.domain === 'string' && /^(?:imagegeneration|videogeneration|3d|asr|tts)$/iu.test(rawModel.domain.trim()))
      if (typeof rawModel.domain === 'string' && rawModel.domain.trim().toLowerCase() === 'embedding') continue
      if (mediaOnly) {
        if (includeModalities) models.push(withContextWindow({
          ...lifecycle, id: modelId, displayName: getOpenAICompatibleDisplayName(rawModel) ?? modelId, provider: providerHint,
          supportsThinking: false, capabilities: [],
          ...(outputs ? { outputModalities: outputs } : typeof rawModel.domain === 'string'
            && /^videogeneration$/iu.test(rawModel.domain.trim()) ? { outputModalities: ['video'] } : {}),
        }, rawModel))
        continue
      }

      const capabilities = rawModel.capabilities && typeof rawModel.capabilities === 'object'
        ? rawModel.capabilities as Record<string, unknown>
        : null
      const ark = officialArk ? readArkFeatures(rawModel.features) : undefined
      const declaredThinking = ark?.thinking ?? (typeof rawModel.supports_reasoning === 'boolean'
        ? rawModel.supports_reasoning
        : typeof rawModel.thinking === 'boolean'
          ? rawModel.thinking
          : typeof capabilities?.reasoning === 'boolean' ? capabilities.reasoning : undefined)
      const policy: CompatibleModelPolicy = providerHint === 'tencent_hunyuan' && !officialHy
        ? {}
        : resolveCompatibleModelPolicy({ provider: providerHint, baseUrl: endpoint, protocolAdapterId: config.capabilityRoute?.protocolAdapterId }, id)
      const supportsThinking = declaredThinking ?? (readReasoningLevelsFromRecord(rawModel)?.length
        ? true
        : providerHint === 'deepseek'
          ? id === 'deepseek-flash' || id.includes('reasoner') || id.includes('v4')
          : providerHint === 'google'
            ? supportsGeminiCatalogThinking(id)
            : providerHint === 'volcengine'
              ? Boolean(policy.reasoning) || id.startsWith('doubao-seed-') || id.includes('-thinking-')
              : Boolean(policy.reasoning) || isModernOpenAIGptModel(id)
                || (official && Boolean(officialOpenAIParameterPolicy({ model: id, endpoint })?.efforts.length)))

      const displayName = getOpenAICompatibleDisplayName(rawModel) || (providerHint === 'deepseek'
        ? deepSeekDisplayName(modelId)
        : providerHint !== 'openai'
          ? modelId
          : openAIDisplayName(modelId))

      // The public lists currently return IDs without limits. Prefer any values
      // the account API starts reporting over the documented model defaults.
      const entry = withContextWindow({
        ...(officialHy && rawModel.status === 'pre-offline' && { lifecycle: 'deprecated' as const }),
        ...lifecycle,
        id: modelId,
        displayName,
        supportsThinking,
        ...(declaredThinking !== undefined && { declaredThinking }),
        provider: providerHint,
      }, rawModel, { ark, limits: directKey ? policy.limits : undefined })
      if (officialHy && id === 'hy3' && entry.inputModalities === undefined) entry.inputModalities = ['text']
      if (directKey && (providerHint === 'moonshotai' || (providerHint === 'kimi_code' && modelId !== 'k3-256k')) && policy.vision && entry.inputModalities === undefined) {
        entry.inputModalities = ['text', 'image', 'video']
      }
      models.push(entry.inputModalities === undefined && policy.vision
        ? { ...entry, inputModalities: ['text', 'image'] } : entry)
    }

    let resolvedModels = models
    if (providerHint === 'openai' && (!includeModalities || !baseUrl || resolveOfficialOpenAIEndpoint(baseUrl))) {
      resolvedModels = [...models].sort((a, b) => b.id.localeCompare(a.id))
    }
    console.log(`[ModelFetcher] ${providerHint} API: ${resolvedModels.length} 个模型`)
    return resolvedModels
  }

  private async fetchGeminiModels(
    apiKey: string | undefined,
    signal?: AbortSignal,
    baseUrl?: string,
    provider = 'google',
    includeModalities = false,
  ): Promise<ModelEntry[]> {
    const requestFetch = restrictLoopbackFetch(baseUrl, resolveProviderHostFetch())
    const official = isOfficialGoogleGenerateContentBaseUrl(baseUrl)
    const canonicalBase = normalizeGoogleGenerateContentBaseUrl(baseUrl)
    const url = new URL(`${canonicalBase}/models`)
    if (official) url.searchParams.set('pageSize', '100')
    const requestedTokens = new Set<string>()
    const models: ModelEntry[] = []

    while (true) {
      const response = await requestFetch(url.toString(), {
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
        },
        signal,
      })
      if (!response.ok) throw new Error(`Gemini API ${response.status}`)

      const payload: unknown = await response.json()
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Invalid Gemini models response.')
      }
      const data = payload as Record<string, unknown>
      if (!Array.isArray(data.models)) {
        // Multi-protocol gateways configured for Gemini generateContent may still expose an OpenAI-style /models payload.
        if (!official && Array.isArray(data.data)) {
          for (const item of data.data) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const rawModel = item as Record<string, unknown>
            const id = typeof rawModel.id === 'string' ? rawModel.id.trim().replace(/^models\//u, '') : ''
            if (!id || isNonChatGeminiCatalogModelId(id)) continue
            models.push(withContextWindow({
              id,
              displayName: getOpenAICompatibleDisplayName(rawModel) || id,
              supportsThinking: typeof rawModel.thinking === 'boolean'
                ? rawModel.thinking
                : supportsGeminiCatalogThinking(id),
              provider,
            }, rawModel))
          }
          break
        }
        throw new Error('Invalid Gemini models response.')
      }
      const nextPageToken = data.nextPageToken
      if (nextPageToken !== undefined && typeof nextPageToken !== 'string') {
        throw new Error('Invalid Gemini models pagination token.')
      }

      for (const model of data.models) {
        if (!model || typeof model !== 'object' || Array.isArray(model)) continue
        const rawModel = model as Record<string, unknown>
        const methods = rawModel.supportedGenerationMethods ?? rawModel.supported_generation_methods ?? rawModel.supportedActions ?? rawModel.supported_actions
        const id = typeof rawModel.name === 'string' ? rawModel.name.trim().replace(/^models\//, '') : ''
        if (!id) continue
        if (isNonChatGeminiCatalogModelId(id) || (official || methods !== undefined) &&
          (!Array.isArray(methods) || !methods.includes('generateContent'))) {
          if (includeModalities && !/embed|moderation/iu.test(id)) models.push(withContextWindow({
            id, displayName: typeof rawModel.displayName === 'string' ? rawModel.displayName : id, provider,
            supportsThinking: false, capabilities: [],
          }, rawModel))
          continue
        }
        // Gemini 4+ models share a unified context window (input + thinking + output)
        // even though AI Studio reports the limit under `inputTokenLimit`; apply the
        // standard 5% reserve so Studio matches Vertex AI's catalog and `tokens.md`.
        const isUnifiedGemini4Window = /^gemini-(?:helium|(?:[4-9]|\d{2,}))(?:$|[.-])/u.test(id)
        const rawInputTokenLimit = isUnifiedGemini4Window
          ? normalizeContextWindow(rawModel.inputTokenLimit)
          : undefined
        const effectiveRawModel = rawInputTokenLimit
          ? (() => {
              const { inputTokenLimit: _ignored, ...rest } = rawModel
              return rest
            })()
          : rawModel
        models.push(withContextWindow({
          id,
          displayName: getOpenAICompatibleDisplayName(rawModel) || id,
          supportsThinking: typeof rawModel.thinking === 'boolean' ? rawModel.thinking : supportsGeminiCatalogThinking(id),
          ...(typeof rawModel.thinking === 'boolean' && { declaredThinking: rawModel.thinking }),
          ...(official && rawModel.thinking === false && {
            reasoningCapability: { source: 'provider_metadata', supportedTiers: [], supportsReasoningSummary: false },
          }),
          provider,
          ...(rawInputTokenLimit
            ? {
                advertisedContextWindow: rawInputTokenLimit,
                contextWindowSource: 'provider_metadata' as const,
              }
            : {}),
        }, effectiveRawModel))
      }

      if (!nextPageToken) break
      if (requestedTokens.has(nextPageToken)) throw new Error('Gemini models pagination did not advance.')
      requestedTokens.add(nextPageToken)
      url.searchParams.set('pageToken', nextPageToken)
    }

    console.log(`[ModelFetcher] Gemini API: ${models.length} 个模型`)
    return models
  }

  private async fetchXaiModels(baseUrl: string, config: ApiModelConfig, signal?: AbortSignal): Promise<ModelEntry[]> {
    const officialKey = usesDirectCatalogKey(config) && isOfficialXaiEndpoint(baseUrl)
    const rows = await fetchXaiModelRecords(baseUrl.replace(/\/+$/u, ''), {
      headers: {
        Accept: 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      signal,
    }, resolveProviderHostFetch(config.authenticatedFetch), officialKey)
    const models: ModelEntry[] = []
    for (const raw of rows) {
      const { id } = raw
      if (!officialKey && !isXaiLanguageModelId(id)) continue
      const beta = officialKey && id === GROK_5_BETA.id
      const reasoningCapability = officialKey ? readXaiReasoningCapability(raw) : undefined
      const declaredThinking = reasoningCapability ? reasoningCapability.supportedTiers.length > 0
        : typeof raw.supports_reasoning === 'boolean' ? raw.supports_reasoning : undefined
      models.push(withContextWindow({
        id,
        displayName: xaiDisplayName(id, getOpenAICompatibleDisplayName(raw) ?? (beta ? 'Grok 5 Beta' : undefined)),
        ...(beta && { inputModalities: readModelInputModalitiesFromRecord(raw) ?? ['image', 'text'] }),
        supportsThinking: declaredThinking ?? !grokReasoningPolicy(id, officialKey).nonReasoning,
        ...(declaredThinking !== undefined && { declaredThinking }),
        reasoningCapability,
        provider: 'xai',
      }, raw, beta ? { limits: { context: GROK_5_BETA.contextWindow } } : undefined))
    }
    console.log(`[ModelFetcher] xAI API: ${models.length} models`)
    return models
  }
}

/** CLI 后端到 API provider 的映射 */
const cliToApiProvider: Record<string, string> = {
  claude_code: 'anthropic',
  codex: 'openai',
  grok_build: 'xai',
}

function deepSeekDisplayName(modelId: string): string {
  switch (modelId) {
    case 'deepseek-flash':
      return 'DeepSeek Flash'
    case 'deepseek-v4.1-flash':
      return 'DeepSeek V4.1 Flash'
    case 'deepseek-v4-pro':
      return 'DeepSeek V4 Pro'
    case 'deepseek-v4-flash':
      return 'DeepSeek V4 Flash'
    case 'deepseek-chat':
      return 'DeepSeek Chat'
    case 'deepseek-reasoner':
      return 'DeepSeek Reasoner'
    default:
      return modelId
  }
}

function readXaiReasoningCapability(raw: Record<string, unknown>): ModelReasoningCapability | undefined {
  const caps = raw.capabilities
  const effort = caps && typeof caps === 'object' && 'reasoning_effort' in caps ? caps.reasoning_effort : undefined
  if (raw.supports_reasoning === false || (Array.isArray(effort) && !effort.length)) {
    return { source: 'provider_metadata', supportedTiers: [], xaiAllowsOff: false }
  }
  const levels = readStringArray(effort)
  if (!levels) return undefined
  // Normalize once so a provider's array order cannot change the effective minimum.
  const beta = raw.id === GROK_5_BETA.id
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => levels.includes(level) && !(beta && level === 'xhigh'))
  const capability = readModelReasoningCapabilityFromRecord(raw, efforts)
  const xaiAllowsOff = !beta && levels.includes('none')
  if (!capability || (!capability.supportedTiers.length && !xaiAllowsOff)) return undefined
  return { ...capability, xaiAllowsOff }
}

function isXaiLanguageModelId(modelId: string): boolean {
  const normalized = modelId.toLowerCase()
  if (!normalized.startsWith('grok-')) return false
  return !/(?:embed|image|imagine|moderation|realtime|tts|audio|voice|video|transcrib|whisper)/.test(normalized)
}

function xaiDisplayName(modelId: string, displayName?: string): string {
  if (displayName?.trim()) return displayName.trim()
  return modelId.replace(/^grok-(?=\d)/iu, 'Grok ')
}

function getOpenAICompatibleDisplayName(model: Record<string, unknown>): string | undefined {
  for (const value of [model.display_name, model.displayName, model.name]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function mergeModels(primary: ModelEntry[], fallback: ModelEntry[]): ModelEntry[] {
  const byId = new Map<string, ModelEntry>()
  for (const model of [...fallback, ...primary]) {
    byId.set(model.id, model)
  }
  return [...byId.values()]
}

/**
 * Codex app-server's model/list currently omits limit metadata. Enrich only
 * matching models from the local Codex cache when that cache carries actual
 * provider metadata; never replace an app-server-advertised limit with a
 * generic HBS fallback.
 */
export function enrichCodexAppServerModels(
  appServerModels: ModelEntry[],
  cachedModels: ModelEntry[],
): ModelEntry[] {
  const cachedById = new Map(cachedModels.map((model) => [model.id.toLowerCase(), model]))
  return appServerModels.map((model) => {
    const cached = cachedById.get(model.id.toLowerCase())
    const cachedHasProviderContext = (cached?.contextWindowSource === 'provider_catalog'
      || cached?.contextWindowSource === 'provider_metadata')
      && typeof cached.contextWindow === 'number'
    const appServerHasProviderContext = model.contextWindowSource === 'provider_metadata'
      && typeof model.contextWindow === 'number'
    const useCachedContext = cachedHasProviderContext && !appServerHasProviderContext

    if (!cached) return model
    return {
      ...model,
      supportsThinking: model.supportsThinking || cached.supportsThinking,
      ...(useCachedContext
        ? {
            contextWindow: cached.contextWindow,
            contextWindowSource: cached.contextWindowSource,
            ...(cached.advertisedContextWindow
              ? { advertisedContextWindow: cached.advertisedContextWindow }
              : {}),
            ...(cached.autoCompactTriggerTokens
              ? { autoCompactTriggerTokens: cached.autoCompactTriggerTokens }
              : {}),
          }
        : {}),
      ...(model.reasoningCapability ? {} : cached.reasoningCapability
        ? { reasoningCapability: cached.reasoningCapability }
        : {}),
    }
  })
}

function normalizeCodexAppServerModels(result: unknown): ModelEntry[] {
  if (!result || typeof result !== 'object') return []

  const record = result as Record<string, unknown>
  const rawModels = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : []

  const models: ModelEntry[] = []
  for (const rawModel of rawModels) {
    if (!rawModel || typeof rawModel !== 'object') continue
    const model = rawModel as Record<string, unknown>
    if (model.hidden === true) continue

    const id = typeof model.id === 'string'
      ? model.id
      : typeof model.model === 'string'
        ? model.model
        : ''
    if (!id) continue

    models.push(withContextWindow({
      id,
      displayName: typeof model.displayName === 'string'
        ? model.displayName
        : openAIDisplayName(id),
      supportsThinking: Array.isArray(model.supportedReasoningEfforts)
        && model.supportedReasoningEfforts.length > 0,
      provider: 'openai',
    }, model))
  }

  return models
}

function openAIDisplayName(modelId: string, displayName?: string): string {
  const normalized = modelId.toLowerCase()
  switch (normalized) {
    case 'gpt-6.2-sol':
      return 'GPT-6.2-Sol'
    case 'gpt-6.3-astra':
      return 'GPT-6.3-Astra'
    case 'gpt-6.2-astra':
      return 'GPT-6.2-Astra'
    case 'gpt-6.1-terra':
      return 'GPT-6.1 Terra'
    case 'gpt-6.1-sol':
      return 'GPT-6.1-Sol'
    case 'gpt-6-astra':
      return 'GPT-6-Astra'
    case 'gpt-6-sol':
      return 'GPT-6-Sol'
    case 'gpt-6-luna':
      return 'GPT-6-Luna'
    default:
      return displayName?.trim() || modelId
  }
}

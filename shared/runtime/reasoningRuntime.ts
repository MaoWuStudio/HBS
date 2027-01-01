// SPDX-License-Identifier: MPL-2.0
import { isClaudeWithoutXhigh, isDirectClaudeEndpoint, resolveAnthropicThinkingOffMode, type AnthropicThinkingOffMode } from '../providers/capabilities/anthropic'
import { describeGoogleReasoningCapability } from '../providers/capabilities/google'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  isGoogleVertexAnthropicModel,
} from '../providers/googleVertex'
import {
  isModernOpenAIGptModel,
  normalizeCanonicalModelSlug,
  supportsNativeApplyPatchModel,
} from '../providers/modelIdentity'
import {
  officialOpenAIParameterPolicy,
  resolveOfficialOpenAICodexReasoningSupport,
  resolveOfficialOpenAIReasoningSupport,
} from '../providers/capabilities/openai'
import { grokReasoningPolicy, isOfficialXaiEndpoint } from '../providers/capabilities/xai'
import { resolveCompatibleModelPolicy } from '../providers/capabilities/resolve'
import { isXaiChannel } from '../providers/providerOAuth'
import { DEEPSEEK_REASONING_EFFORTS } from '../providers/capabilities/deepseek'
import { THREE_TIERS } from '../providers/capabilities/types'

export type ReasoningTier = 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'

export type ConfigurableReasoningTier = Exclude<ReasoningTier, 'off'>
export type CodexReasoningLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ClaudeEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Exact, model-level reasoning limits reported by a provider or a first-party
 * CLI model directory.  This deliberately narrows the generic provider
 * capability; it never enables a request shape the provider family lacks.
 */
export interface ModelReasoningCapability {
  source: 'provider_metadata'
  anthropicOffMode?: Exclude<AnthropicThinkingOffMode, 'unknown'>
  anthropicThinkingType?: 'adaptive' | 'enabled'
  anthropicEffort?: boolean
  /** Present when the official Grok catalog declared accepted reasoning efforts. */
  xaiAllowsOff?: boolean
  supportedTiers: readonly ConfigurableReasoningTier[]
  codexReasoningLevelByTier?: Partial<Record<ConfigurableReasoningTier, CodexReasoningLevel>>
  maxBudgetTokens?: number
  supportsReasoningSummary?: boolean
}

export type ReasoningRequestShape =
  | 'none'
  | 'claude-effort'
  | 'codex-reasoning-level'
  | 'codex-responses-reasoning'
  | 'openai-responses-reasoning'
  | 'openai-chat-reasoning'
  | 'gemini-thinking-budget'
  | 'deepseek-reasoning-content'
  | 'provider-managed-hidden'

export type PromptEnvelopeReasoningMode =
  | 'native-reasoning-field'
  | 'hidden-provider'
  | 'visible-brief-plan'
  | 'disabled'

export interface ReasoningCapability {
  /** A protocol off contract, separate from effort and local thinking display. */
  offMode?: AnthropicThinkingOffMode
  /** A documented default for an old preference below the model's minimum effort. */
  minimumTier?: ConfigurableReasoningTier
  requestShape: ReasoningRequestShape
  promptEnvelopeReasoningMode: PromptEnvelopeReasoningMode
  /** Model metadata wins when present; otherwise this is a provider-family default. */
  source: 'provider_metadata' | 'provider_family' | 'unavailable'
  supportedTiers: readonly ConfigurableReasoningTier[]
  codexReasoningLevelByTier?: Partial<Record<ConfigurableReasoningTier, CodexReasoningLevel>>
  maxBudgetTokens?: number
  supportsBudgetTokens: boolean
  supportsEffort: boolean
  supportsReasoningLevel: boolean
  supportsStreamingThinking: boolean
  supportsReasoningSummary: boolean
  supportsStreamingReasoningSummary: boolean
  exposesProviderReasoning: boolean
}

export interface ReasoningRuntimeConfigPayload {
  tier: ReasoningTier
  enabled: boolean
  budgetTokens?: number
  codexReasoningLevel?: 'none' | CodexReasoningLevel
  claudeEffort?: ClaudeEffortLevel
  deepseekReasoningEffort?: 'low' | 'high' | 'max'
  requestShape: ReasoningRequestShape
  summary: {
    requested: boolean
    supported: boolean
    streaming: boolean
  }
  capability: ReasoningCapability
}

const CHAT_REASONING_BUDGETS: Record<ReasoningTier, number | undefined> = {
  off: undefined,
  low: 4096,
  mid: 10000,
  high: 32000,
  xhigh: 64000,
  max: 100000,
}

const CODEX_REASONING_LEVELS: Record<ReasoningTier, 'none' | CodexReasoningLevel> = {
  off: 'none',
  low: 'low',
  mid: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

const CLAUDE_EFFORTS: Record<ReasoningTier, ClaudeEffortLevel | undefined> = {
  off: undefined,
  low: 'low',
  mid: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

const ALL_CONFIGURABLE_REASONING_TIERS: readonly ConfigurableReasoningTier[] = ['low', 'mid', 'high', 'xhigh', 'max']
const XAI_CONFIGURABLE_REASONING_TIERS: readonly ConfigurableReasoningTier[] = ['low', 'mid', 'high']
const XAI_XHIGH_CONFIGURABLE_REASONING_TIERS: readonly ConfigurableReasoningTier[] = ['low', 'mid', 'high', 'xhigh']

// Manual thinking is the wire contract for these legacy Claude families, and
// their documented output caps bound which preset budgets can succeed.
// Current and unlisted Anthropic models retain the adaptive-effort attempt path.
// https://platform.claude.com/docs/en/build-with-claude/extended-thinking
const CLAUDE_NON_THINKING_LEGACY_MODEL = /^claude-3(?:-5)?-(?:haiku|sonnet|opus)(?:-|$)/u
const CLAUDE_MANUAL_THINKING_32K_MODEL = /^claude-opus-4(?:-[01])?(?:-\d{8})?$/u
const CLAUDE_MANUAL_THINKING_64K_MODEL = /^(?:claude-(?:opus|sonnet|haiku)-4-5(?:-\d{8})?|claude-sonnet-4(?:-0)?(?:-\d{8})?|claude-3-7-sonnet(?:-\d{8}|-latest)?)$/u
const CLAUDE_MANUAL_32K_REASONING_TIERS: readonly ConfigurableReasoningTier[] = ['low', 'mid']
const CLAUDE_MANUAL_64K_REASONING_TIERS: readonly ConfigurableReasoningTier[] = ['low', 'mid', 'high']

function normalizeClaudeModelId(model: string): string {
  return normalizeCanonicalModelSlug(model)
    .replace(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/u, '$1-$2')
    .replace(/^claude-3\.([57])-/u, 'claude-3-$1-')
}

function resolveLegacyClaudeReasoningContract(normalizedModel: string): {
  readonly supportsBudgetTokens: boolean
  readonly supportedTiers: readonly ConfigurableReasoningTier[]
} | undefined {
  if (CLAUDE_NON_THINKING_LEGACY_MODEL.test(normalizedModel)) {
    return { supportsBudgetTokens: false, supportedTiers: [] }
  }
  if (CLAUDE_MANUAL_THINKING_32K_MODEL.test(normalizedModel)) {
    return { supportsBudgetTokens: true, supportedTiers: CLAUDE_MANUAL_32K_REASONING_TIERS }
  }
  if (CLAUDE_MANUAL_THINKING_64K_MODEL.test(normalizedModel)) {
    return { supportsBudgetTokens: true, supportedTiers: CLAUDE_MANUAL_64K_REASONING_TIERS }
  }
  return undefined
}

type BaseReasoningCapability = Omit<ReasoningCapability, 'source' | 'supportedTiers' | 'maxBudgetTokens'>

function withModelReasoningCapability(
  capability: BaseReasoningCapability,
  supportedTiers: readonly ConfigurableReasoningTier[],
  modelCapability?: ModelReasoningCapability | null,
): ReasoningCapability {
  const normalizedSupportedTiers = [...new Set(supportedTiers)]
  if (!modelCapability) {
    return {
      ...capability,
      source: normalizedSupportedTiers.length > 0 ? 'provider_family' : 'unavailable',
      supportedTiers: normalizedSupportedTiers,
    }
  }

  const reportedTiers = new Set(modelCapability.supportedTiers)
  const narrowedTiers = normalizedSupportedTiers.filter((tier) => reportedTiers.has(tier))
  return {
    ...capability,
    source: 'provider_metadata',
    supportedTiers: narrowedTiers,
    ...(typeof modelCapability.supportsReasoningSummary === 'boolean'
      ? {
          supportsReasoningSummary: capability.supportsReasoningSummary
            && modelCapability.supportsReasoningSummary,
          supportsStreamingReasoningSummary: capability.supportsStreamingReasoningSummary
            && modelCapability.supportsReasoningSummary,
        }
      : {}),
    ...(modelCapability.codexReasoningLevelByTier
      ? { codexReasoningLevelByTier: modelCapability.codexReasoningLevelByTier }
      : {}),
    ...(capability.supportsBudgetTokens && typeof modelCapability.maxBudgetTokens === 'number'
      ? { maxBudgetTokens: modelCapability.maxBudgetTokens }
      : {}),
  }
}

function normalizeText(value: string | null | undefined) {
  return (value ?? '').trim().toLowerCase()
}

export function readReasoningTier(value: unknown): ReasoningTier | undefined {
  return value === 'off'
    || value === 'low'
    || value === 'mid'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
    ? value
    : undefined
}

export function normalizeReasoningTier(value: unknown, fallback: ReasoningTier = 'mid'): ReasoningTier {
  return readReasoningTier(value) ?? fallback
}

export function getReasoningBudgetForTier(
  tier: ReasoningTier,
): number | undefined {
  return CHAT_REASONING_BUDGETS[tier]
}

export function getCodexReasoningLevelForTier(
  tier: ReasoningTier,
): 'none' | CodexReasoningLevel {
  return CODEX_REASONING_LEVELS[tier]
}

export function getClaudeEffortForTier(
  tier: ReasoningTier,
): ClaudeEffortLevel | undefined {
  return CLAUDE_EFFORTS[tier]
}

export function getDeepSeekReasoningEffortForTier(
  tier: ReasoningTier,
): 'low' | 'high' | 'max' | undefined {
  return tier === 'off' ? undefined : DEEPSEEK_REASONING_EFFORTS[tier]
}

export function resolveReasoningCapability(input: {
  backendType?: string | null
  provider?: string | null
  apiProvider?: string | null
  model?: string | null
  endpoint?: string | null
  endpointFingerprint?: string | null
  modelCapability?: ModelReasoningCapability | null
}): ReasoningCapability {
  const backendType = normalizeText(input.backendType)
  const apiProvider = normalizeText(input.apiProvider)
  const provider = apiProvider || normalizeText(input.provider)
  const model = normalizeText(input.model)
  const canonicalModel = normalizeCanonicalModelSlug(model)
  const providerOrModel = `${provider} ${model}`

  const vertexAnthropicModel = provider === GOOGLE_VERTEX_PROVIDER_ID && isGoogleVertexAnthropicModel(model)
  if (backendType === 'claude_code' || provider === 'anthropic' || vertexAnthropicModel) {
    const normalizedClaudeModel = normalizeClaudeModelId(model)
    const official = provider === 'anthropic' && backendType !== 'claude_code' && isDirectClaudeEndpoint(input)
    const metadata = official ? input.modelCapability : undefined
    const legacyClaude = backendType === 'claude_code' || metadata?.anthropicThinkingType === 'adaptive'
      ? undefined : resolveLegacyClaudeReasoningContract(normalizedClaudeModel)
    const fallbackTiers = (official || backendType === 'claude_code') && !input.modelCapability && isClaudeWithoutXhigh(normalizedClaudeModel)
      ? ALL_CONFIGURABLE_REASONING_TIERS.filter(tier => tier !== 'xhigh') : ALL_CONFIGURABLE_REASONING_TIERS
    const supportsEffort = legacyClaude ? legacyClaude.supportedTiers.length > 0 : true
    return withModelReasoningCapability({
      ...(backendType === 'claude_code' ? {} : { offMode: metadata?.anthropicOffMode ?? resolveAnthropicThinkingOffMode({ ...input, provider, model: normalizedClaudeModel }) }),
      requestShape: 'claude-effort',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: backendType === 'claude_code' || metadata?.anthropicThinkingType === 'enabled' || Boolean(legacyClaude?.supportsBudgetTokens),
      supportsEffort,
      supportsReasoningLevel: false,
      supportsStreamingThinking: supportsEffort,
      supportsReasoningSummary: false,
      supportsStreamingReasoningSummary: false,
      exposesProviderReasoning: supportsEffort,
    }, legacyClaude?.supportedTiers ?? fallbackTiers, input.modelCapability)
  }

  if (backendType === 'codex') {
    return withModelReasoningCapability({
      requestShape: 'codex-reasoning-level',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort: true,
      supportsReasoningLevel: true,
      supportsStreamingThinking: true,
      supportsReasoningSummary: true,
      supportsStreamingReasoningSummary: true,
      exposesProviderReasoning: true,
    }, ALL_CONFIGURABLE_REASONING_TIERS, input.modelCapability)
  }

  if (provider === 'google' || provider === 'google-vertex' || providerOrModel.includes('gemini')) {
    const googleReasoning = describeGoogleReasoningCapability(model)
    const thinking = input.modelCapability?.supportedTiers.length !== 0
    return withModelReasoningCapability({
      ...(thinking && googleReasoning.offMode ? { offMode: googleReasoning.offMode } : {}),
      requestShape: thinking ? 'gemini-thinking-budget' : 'none',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort: thinking,
      supportsReasoningLevel: false,
      supportsStreamingThinking: thinking,
      supportsReasoningSummary: thinking,
      supportsStreamingReasoningSummary: thinking,
      exposesProviderReasoning: thinking,
      codexReasoningLevelByTier: googleReasoning.codexReasoningLevelByTier,
    }, googleReasoning.supportedTiers, input.modelCapability)
  }

  if (provider === 'openai-codex') {
    const alwaysReasons = resolveOfficialOpenAICodexReasoningSupport(input) === 'mandatory'
    return withModelReasoningCapability({
      ...(alwaysReasons ? { offMode: 'unsupported', minimumTier: 'low' } : {}),
      requestShape: 'codex-responses-reasoning',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort: true,
      supportsReasoningLevel: true,
      supportsStreamingThinking: true,
      supportsReasoningSummary: true,
      supportsStreamingReasoningSummary: true,
      exposesProviderReasoning: true,
    }, ALL_CONFIGURABLE_REASONING_TIERS, input.modelCapability)
  }

  if (isXaiChannel(provider) || providerOrModel.includes('grok')) {
    const official = isXaiChannel(provider) && backendType !== 'grok_build' && isOfficialXaiEndpoint(input.endpoint, input.endpointFingerprint)
    const metadata = !official && input.modelCapability?.xaiAllowsOff !== undefined ? undefined : input.modelCapability
    const grok = grokReasoningPolicy(canonicalModel, official, metadata)
    const xaiSupportedTiers = grok.nonReasoning ? []
      : grok.supportedTiers ?? (grok.maxEffort === 'xhigh' ? XAI_XHIGH_CONFIGURABLE_REASONING_TIERS
        : grok.maxEffort === 'high' ? XAI_CONFIGURABLE_REASONING_TIERS : ALL_CONFIGURABLE_REASONING_TIERS)
    return withModelReasoningCapability({
      ...(grok.alwaysOn ? { offMode: 'unsupported', minimumTier: 'low' } : {}),
      requestShape: grok.nonReasoning ? 'none' : 'openai-responses-reasoning',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort: !grok.nonReasoning,
      supportsReasoningLevel: !grok.nonReasoning,
      supportsStreamingThinking: !grok.nonReasoning,
      supportsReasoningSummary: !grok.nonReasoning && grok.streamsSummary,
      supportsStreamingReasoningSummary: !grok.nonReasoning && grok.streamsSummary,
      exposesProviderReasoning: !grok.nonReasoning,
      codexReasoningLevelByTier: { low: 'low', mid: 'medium', high: 'high', xhigh: 'xhigh',
        max: grok.supportedTiers?.includes('max') ? 'max' : 'xhigh' },
    }, xaiSupportedTiers, metadata)
  }

  const { reasoning: officialCompatible, encryptedSummary } = resolveCompatibleModelPolicy(
    { provider, baseUrl: input.endpoint ?? undefined }, model,
  )
  // A hosting provider can expose a different effort ladder for the same underlying model.
  if (provider === 'deepseek' || (!officialCompatible && providerOrModel.includes('deepseek'))) {
    const capability = withModelReasoningCapability({
      requestShape: 'deepseek-reasoning-content',
      promptEnvelopeReasoningMode: 'native-reasoning-field',
      supportsBudgetTokens: false,
      supportsEffort: true,
      supportsReasoningLevel: false,
      supportsStreamingThinking: true,
      supportsReasoningSummary: false,
      supportsStreamingReasoningSummary: false,
      exposesProviderReasoning: true,
    }, THREE_TIERS, input.modelCapability)
    if (provider !== 'deepseek') return capability
    // The catalog lists native levels only. Keep aliases for saved preferences
    // even after refresh, without adding levels to the model's supported tiers.
    return {
      ...capability,
      codexReasoningLevelByTier: { ...DEEPSEEK_REASONING_EFFORTS, ...capability.codexReasoningLevelByTier },
    }
  }

  if (officialCompatible) {
    const summary = encryptedSummary === true
    return withModelReasoningCapability({
      offMode: officialCompatible.offMode,
      requestShape: 'openai-chat-reasoning',
      promptEnvelopeReasoningMode: 'native-reasoning-field',
      supportsBudgetTokens: officialCompatible.supportsBudgetTokens,
      supportsEffort: officialCompatible.supportsEffort,
      supportsReasoningLevel: officialCompatible.supportsEffort,
      supportsStreamingThinking: true,
      supportsReasoningSummary: summary,
      supportsStreamingReasoningSummary: summary,
      exposesProviderReasoning: true,
      ...(officialCompatible.codexReasoningLevelByTier ? { codexReasoningLevelByTier: officialCompatible.codexReasoningLevelByTier } : {}),
    }, officialCompatible.supportedTiers, input.modelCapability)
  }

  if (
    provider === 'openai'
    || providerOrModel.includes('openai')
    || isModernOpenAIGptModel(canonicalModel)
    || supportsNativeApplyPatchModel(canonicalModel)
  ) {
    const policy = provider === 'openai' ? officialOpenAIParameterPolicy(input) : undefined
    const tiers = policy ? ALL_CONFIGURABLE_REASONING_TIERS.filter(tier =>
      policy.efforts.includes(CODEX_REASONING_LEVELS[tier])) : ALL_CONFIGURABLE_REASONING_TIERS
    const supportsEffort = tiers.length > 0
    const alwaysReasons = (apiProvider || provider) === 'openai'
      && resolveOfficialOpenAIReasoningSupport(input) === 'mandatory'
    return withModelReasoningCapability({
      ...((policy && supportsEffort && !policy.efforts.includes('none')) || alwaysReasons
        ? { offMode: 'unsupported', minimumTier: tiers[0] ?? 'low' } : {}),
      requestShape: 'openai-responses-reasoning',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort,
      supportsReasoningLevel: supportsEffort,
      supportsStreamingThinking: supportsEffort,
      supportsReasoningSummary: supportsEffort,
      supportsStreamingReasoningSummary: supportsEffort,
      exposesProviderReasoning: supportsEffort,
    }, tiers, input.modelCapability)
  }

  // A missing model directory is not evidence that a compatible API rejects
  // reasoning_effort. Keep explicit user intent available for the adapter.
  if (provider && (!backendType || backendType === 'native_agent')) {
    const legacyClaude = resolveLegacyClaudeReasoningContract(normalizeClaudeModelId(model))
    if (legacyClaude) {
      const supportsEffort = legacyClaude.supportedTiers.length > 0
      return withModelReasoningCapability({
        requestShape: 'openai-chat-reasoning',
        promptEnvelopeReasoningMode: 'hidden-provider',
        supportsBudgetTokens: legacyClaude.supportsBudgetTokens,
        supportsEffort,
        supportsReasoningLevel: supportsEffort,
        supportsStreamingThinking: supportsEffort,
        supportsReasoningSummary: false,
        supportsStreamingReasoningSummary: false,
        exposesProviderReasoning: supportsEffort,
      }, legacyClaude.supportedTiers, input.modelCapability)
    }
    return withModelReasoningCapability({
      requestShape: 'openai-chat-reasoning',
      promptEnvelopeReasoningMode: 'hidden-provider',
      supportsBudgetTokens: false,
      supportsEffort: true,
      supportsReasoningLevel: true,
      supportsStreamingThinking: true,
      supportsReasoningSummary: false,
      supportsStreamingReasoningSummary: false,
      exposesProviderReasoning: true,
    }, ALL_CONFIGURABLE_REASONING_TIERS, input.modelCapability)
  }

  return withModelReasoningCapability({
    requestShape: 'provider-managed-hidden',
    promptEnvelopeReasoningMode: 'hidden-provider',
    supportsBudgetTokens: false,
    supportsEffort: false,
    supportsReasoningLevel: false,
    supportsStreamingThinking: false,
    supportsReasoningSummary: false,
    supportsStreamingReasoningSummary: false,
    exposesProviderReasoning: false,
  }, [], input.modelCapability)
}

/**
 * Keep stale UI state from requesting a level a selected model does not
 * advertise. Apply explicit model equivalents before falling back to the
 * nearest lower setting. Unsupported providers remain `off`.
 */
export function resolveEffectiveReasoningTier(
  requestedTier: unknown,
  capability: Pick<ReasoningCapability, 'supportedTiers'> & Partial<Pick<ReasoningCapability, 'supportsEffort' | 'minimumTier' | 'codexReasoningLevelByTier'>>,
): ReasoningTier {
  const tier = normalizeReasoningTier(requestedTier)
  const minimumTier = capability.minimumTier === undefined ? 'off' : capability.supportedTiers[0] ?? capability.minimumTier
  if (tier === 'off') return minimumTier
  if (capability.supportedTiers.includes(tier)) return tier
  // Honor a declared equivalent only if this model still offers that tier.
  const mapped = capability.codexReasoningLevelByTier?.[tier]
  const equivalent = capability.supportedTiers.find(candidate => candidate === mapped)
  if (equivalent) return equivalent

  // A model with a single on/off setting has no paid effort ladder to downgrade.
  if (capability.supportsEffort === false && capability.supportedTiers.length === 1) return capability.supportedTiers[0]

  const requestedIndex = ALL_CONFIGURABLE_REASONING_TIERS.indexOf(tier)
  const lowerOrEqual = capability.supportedTiers.filter(
    (candidate) => ALL_CONFIGURABLE_REASONING_TIERS.indexOf(candidate) <= requestedIndex,
  )
  return lowerOrEqual[lowerOrEqual.length - 1] ?? minimumTier
}

export function createReasoningRuntimeConfig(input: {
  backendType?: string | null
  provider?: string | null
  apiProvider?: string | null
  model?: string | null
  endpoint?: string | null
  modelCapability?: ModelReasoningCapability | null
  tier?: unknown
}): ReasoningRuntimeConfigPayload {
  const capability = resolveReasoningCapability(input)
  const tier = resolveEffectiveReasoningTier(input.tier, capability)
  const enabled = tier !== 'off'
  const requestedBudgetTokens = getReasoningBudgetForTier(tier)
  const budgetTokens = typeof requestedBudgetTokens === 'number' && typeof capability.maxBudgetTokens === 'number'
    ? Math.min(requestedBudgetTokens, capability.maxBudgetTokens)
    : requestedBudgetTokens
  const codexReasoningLevel = tier === 'off'
    ? 'none'
    : capability.codexReasoningLevelByTier?.[tier] ?? getCodexReasoningLevelForTier(tier)
  const claudeEffort = getClaudeEffortForTier(tier)
  const deepseekReasoningEffort = capability.requestShape === 'deepseek-reasoning-content'
    ? getDeepSeekReasoningEffortForTier(tier)
    : undefined

  return {
    tier,
    enabled,
    ...(typeof budgetTokens === 'number' ? { budgetTokens } : {}),
    codexReasoningLevel,
    ...(claudeEffort ? { claudeEffort } : {}),
    ...(deepseekReasoningEffort ? { deepseekReasoningEffort } : {}),
    requestShape: enabled ? capability.requestShape : 'none',
    summary: {
      requested: enabled,
      supported: enabled && capability.supportsReasoningSummary,
      streaming: enabled && capability.supportsStreamingReasoningSummary,
    },
    capability,
  }
}

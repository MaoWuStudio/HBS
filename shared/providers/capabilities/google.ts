// SPDX-License-Identifier: MPL-2.0
import type { ProviderHostedToolSupportEvidence } from '../providerHostedTools'
import { normalizeCanonicalModelSlug } from '../modelIdentity'

export function isGeminiHeliumModel(model: string | null | undefined): boolean {
  const id = normalizeCanonicalModelSlug(model)
  return Boolean(id) && /^gemini-helium(?:$|[.-])/u.test(id)
}

export function supportsGeminiWriteControl(model: string): boolean {
  return isGeminiHeliumModel(model)
    || /^gemini-4(?:\.\d+)?-[a-z0-9-]+$/iu.test(model.trim().replace(/^(?:google|models)\//iu, ''))
}

/**
 * Gemini reasoning & sampling policy for HBS.
 *
 * Covers active Gemini 4+, Gemini 3, and Gemini 2.5 chat models as well as
 * specialized thinking-capable modality models (`gemini-3.8-live`,
 * `gemini-nano-banana-2+`, `gemini-robotics-er-2+`, `gemini-3.1-flash(-lite)?-image`,
 * `gemini-3-pro-image`).
 *
 * - Gemini 3+ & Gemini 4+ configure reasoning via `thinkingLevel` and omit
 *   deprecated sampling controls (`temperature`, `top_p`, `top_k`).
 * - Gemini 2.5 configures reasoning via numeric `thinkingBudget` and retains
 *   explicit sampling controls (`temperature`, `top_p`, `top_k`).
 * - Retired Gemini 1.x / 2.0, `gemma-*`, and non-thinking utility models do
 *   not accept thinking configuration.
 */
type GoogleConfigurableReasoningTier = 'low' | 'mid' | 'high' | 'xhigh' | 'max'
type GoogleCodexReasoningLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type GoogleThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface GoogleReasoningCapabilityDescription {
  readonly offMode?: 'disabled' | 'unsupported'
  readonly supportedTiers: readonly GoogleConfigurableReasoningTier[]
  readonly codexReasoningLevelByTier: Partial<Record<GoogleConfigurableReasoningTier, GoogleCodexReasoningLevel>>
}

const GEMINI_ALL_TIERS: readonly GoogleConfigurableReasoningTier[] = ['low', 'mid', 'high', 'xhigh', 'max']
const GEMINI_FOUR_TIERS: readonly GoogleConfigurableReasoningTier[] = ['low', 'mid', 'high', 'xhigh']
const GEMINI_THREE_TIERS: readonly GoogleConfigurableReasoningTier[] = ['low', 'mid', 'high']
const GEMINI_TWO_TIERS: readonly GoogleConfigurableReasoningTier[] = ['low', 'high']

const GEMINI_DEFAULT_LEVEL_BY_TIER = Object.freeze({
  low: 'low',
  mid: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
} as const satisfies Record<GoogleConfigurableReasoningTier, GoogleCodexReasoningLevel>)

const GEMINI_4_XHIGH_LEVEL_BY_TIER = Object.freeze({
  low: 'low',
  mid: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
} as const satisfies Record<GoogleConfigurableReasoningTier, GoogleCodexReasoningLevel>)

function normalizeGoogleModelId(model: string): string {
  return normalizeCanonicalModelSlug(model)
}

function isGoogleNonThinkingUtilityModel(id: string): boolean {
  return /^gemini-(?:live|embedding|decision)(?:$|-)/u.test(id)
    || /-(?:tts|transcribe|live|embedding)(?:$|-)/u.test(id)
}

/**
 * Excludes non-thinking utility models, `gemma-*`, and retired Gemini 1.x / 2.0
 * models that reject thinking configuration.
 */
export function isGoogleNonThinkingLegacyModel(model: string): boolean {
  const id = normalizeGoogleModelId(model)
  return isGoogleNonThinkingUtilityModel(id)
    || /^gemma-/u.test(id)
    || /^gemini-(?:1|2\.0)(?:$|[.-])/u.test(id)
}

/**
 * Catalog thinking capability gate covering Gemini 2.5+, Gemini 3, and Gemini 4+
 * chat models, rolling `-latest` aliases, and specialized thinking-capable
 * modality models (`3.8-live`, `nano-banana-2+`, `robotics-er-2+`,
 * `3.1-flash(-lite)?-image`, `3-pro-image`).
 */
export function supportsGeminiCatalogThinking(model: string): boolean {
  const id = normalizeGoogleModelId(model)
  if (!id) return false
  if (/^gemini-3\.8-live(?:-extended-thinking)?(?:$|-)/u.test(id)) return true
  if (/^gemini-(?:3\.1-flash(?:-lite)?-image|3-pro-image)(?:$|-)/u.test(id)) return true
  if (isGoogleNonThinkingLegacyModel(id)) return false
  if (isGeminiHeliumModel(id)) return true
  if (/^gemini-2\.5-(?:[a-z0-9.-]+-)?image(?:$|-)/u.test(id)) return false
  if (/^gemini-(?:nano-banana|robotics-er)-(?:[2-9]|\d{2,})(?:$|[.-])/u.test(id)) return true
  if (/^gemini-(?:flash|flash-lite|pro)-latest$/u.test(id)) return true
  const generation = /^gemini-(\d+(?:\.\d+)?)/u.exec(id)?.[1]
  return generation !== undefined && Number(generation) >= 2.5
}

/**
 * Gemini 2.5 chat models use numeric `thinkingBudget` on `generateContent`
 * rather than Gemini 3+/4+ `thinkingLevel`.
 */
export function isGoogleThinkingBudgetModel(model: string): boolean {
  const id = normalizeGoogleModelId(model)
  if (!id || isGoogleNonThinkingLegacyModel(id) || /-image(?:$|-)/u.test(id)) return false
  return /^gemini-2\.5(?:$|[.-])/u.test(id)
}

/**
 * Gemini models where thinking is mandatory (turning off thinking is rejected
 * or unsupported). Covers Gemini 3+ / 4+ chat models, `gemini-2.5-pro`,
 * `gemini-2.5-flash` (excluding `gemini-2.5-flash-lite*` which defaults off),
 * and specialized `nano-banana-2+` / `robotics-er-2+` / `3.1-flash(-lite)?-image`
 * / `3-pro-image` models.
 * Sources: ai.google.dev/gemini-api/docs/thinking & /docs/openai#thinking.
 */
export function isGoogleAlwaysOnThinkingModel(model: string): boolean {
  const id = normalizeGoogleModelId(model)
  if (!id || isGoogleNonThinkingLegacyModel(id)) return false
  if (/^gemini-2\.5-flash-lite(?:$|-)/u.test(id)) return false
  if (/^gemini-2\.5-(?:[a-z0-9.-]+-)?image(?:$|-)/u.test(id)) return false
  if (/^gemini-2\.5-(?:pro|flash)(?:$|-)/u.test(id)) return true
  return /^gemini-(?:helium(?:$|[.-])|(?:[3-9]|\d{2,})(?:$|[.-])|(?:robotics-er|nano-banana)-(?:[2-9]|\d{2,})(?:$|[.-])|3\.1-flash(?:-lite)?-image(?:$|-)|3-pro-image(?:$|-))/u.test(id)
}

/**
 * Gemini models that natively accept `thinking_level: "minimal"`:
 * `gemini-helium`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`,
 * `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, plus specialized
 * `nano-banana-2+`, `robotics-er-2+`, and `3.1-flash(-lite)?-image` models.
 * `gemini-4-*`, `gemini-3.8-flash`, `gemini-3.1-pro-preview`, `gemini-3-pro-preview`,
 * and Gemini 2.5 models clamp `minimal` to `low`.
 */
export function supportsGoogleMinimalThinkingLevel(model: string): boolean {
  const id = normalizeGoogleModelId(model)
  if (!id || isGoogleNonThinkingLegacyModel(id)) return false
  return /^gemini-(?:helium(?:$|[.-])|(?:robotics-er|nano-banana)-(?:[2-9]|\d{2,})(?:$|[.-])|3\.1-flash(?:-lite)?-image(?:$|-)|3\.[56]-flash(?:$|-)|3\.1-flash-lite(?:$|-)|3-flash(?:$|-))/u.test(id)
}

export function resolveGoogleThinkingLevel(
  effort: string,
  model: string,
): GoogleThinkingLevel {
  const id = normalizeGoogleModelId(model)
  if (/^gemini-3\.1-flash(?:-lite)?-image(?:$|-)/u.test(id)) {
    return effort === 'minimal' || effort === 'low' ? 'minimal' : 'high'
  }
  if (/^gemini-nano-banana-(?:[2-9]|\d{2,})(?:$|[.-])/u.test(id)) {
    if (effort === 'minimal' || effort === 'low') return 'minimal'
    return effort === 'medium' ? 'medium' : 'high'
  }
  if (/^gemini-3-pro(?!-image)(?:$|-)/u.test(id)) {
    return effort === 'minimal' || effort === 'low' ? 'low' : 'high'
  }
  if (effort === 'minimal') {
    return supportsGoogleMinimalThinkingLevel(id) ? 'minimal' : 'low'
  }
  if (effort === 'low') return 'low'
  if (effort === 'medium') return 'medium'
  if ((effort === 'xhigh' || effort === 'max') && (isGeminiHeliumModel(id) || /^gemini-4(?:\.\d+)?-(?:hydrogen|neon)(?:$|[.-])/u.test(id))) {
    return 'xhigh'
  }
  return 'high'
}

/**
 * Maps an effort setting to a numeric `thinkingBudget` for Gemini 2.5 models
 * (`low: 1024`, `medium: 8192`, `high: 24576`, off: `0` for `2.5-flash-lite*`
 * or `1024` minimum for always-on `2.5-pro` / `2.5-flash`).
 */
export function resolveGoogleThinkingBudget(
  effort: string,
  model: string,
): number {
  if (effort === 'none') {
    return isGoogleAlwaysOnThinkingModel(model) ? 1_024 : 0
  }
  const level = resolveGoogleThinkingLevel(effort, model)
  if (level === 'minimal' || level === 'low') return 1_024
  if (level === 'medium') return 8_192
  return 24_576
}

/**
 * Maps a token-budget hint to the model's nearest supported `thinking_level`
 * for Gemini 3+ / 4+ models.
 */
export function resolveGoogleThinkingLevelFromBudget(
  budgetTokens: number,
  model: string,
): GoogleThinkingLevel {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    return resolveGoogleThinkingLevel('minimal', model)
  }
  if (budgetTokens <= 512 && supportsGoogleMinimalThinkingLevel(model)) {
    return 'minimal'
  }
  if (budgetTokens <= 1_024) {
    return resolveGoogleThinkingLevel('low', model)
  }
  if (budgetTokens <= 8_192) {
    return resolveGoogleThinkingLevel('medium', model)
  }
  if (budgetTokens <= 24_576) {
    return resolveGoogleThinkingLevel('high', model)
  }
  return resolveGoogleThinkingLevel('xhigh', model)
}

/**
 * Gemini 3+ & Gemini 4+ models (and current specialized image/robotics models)
 * deprecate sampling controls (`temperature`, `top_p`, `top_k`).
 * Gemini 2.5 and unlisted/custom IDs keep explicit caller sampling controls.
 */
export function shouldOmitGoogleTemperature(provider: string, model: string): boolean {
  const normalizedProvider = provider.trim().toLowerCase()
  if (normalizedProvider !== 'google' && normalizedProvider !== 'google-vertex') return false
  const id = normalizeGoogleModelId(model)
  if (!id || isGoogleNonThinkingUtilityModel(id)) return false
  if (/^gemini-(?:helium|(?:nano-banana|robotics-er)-(?:[2-9]|\d{2,})|3\.1-flash(?:-lite)?-image|3-pro-image)(?:$|[.-])/u.test(id)) {
    return true
  }
  const generation = /^gemini-(\d+(?:\.\d+)?)/u.exec(id)?.[1]
  return generation !== undefined && Number(generation) >= 3
}

export function describeGoogleReasoningCapability(model: string): GoogleReasoningCapabilityDescription {
  const id = normalizeGoogleModelId(model)
  if (isGoogleNonThinkingLegacyModel(id)) {
    return {
      supportedTiers: [],
      codexReasoningLevelByTier: {},
    }
  }
  if (/^gemini-3\.1-flash(?:-lite)?-image(?:$|-)/u.test(id)) {
    return {
      offMode: 'unsupported',
      supportedTiers: GEMINI_TWO_TIERS,
      codexReasoningLevelByTier: GEMINI_DEFAULT_LEVEL_BY_TIER,
    }
  }
  if (/^gemini-3-pro(?!-image)(?:$|-)/u.test(id)) {
    return {
      offMode: 'unsupported',
      supportedTiers: GEMINI_TWO_TIERS,
      codexReasoningLevelByTier: GEMINI_DEFAULT_LEVEL_BY_TIER,
    }
  }
  if (isGeminiHeliumModel(id) || /^gemini-4(?:\.\d+)?-(?:hydrogen|neon)(?:$|[.-])/u.test(id)) {
    return {
      offMode: 'unsupported',
      supportedTiers: GEMINI_FOUR_TIERS,
      codexReasoningLevelByTier: GEMINI_4_XHIGH_LEVEL_BY_TIER,
    }
  }
  if (/^gemini-2\.5-flash-lite(?:$|-)/u.test(id)) {
    return {
      offMode: 'disabled',
      supportedTiers: GEMINI_THREE_TIERS,
      codexReasoningLevelByTier: GEMINI_DEFAULT_LEVEL_BY_TIER,
    }
  }
  if (isGoogleAlwaysOnThinkingModel(id)) {
    return {
      offMode: 'unsupported',
      supportedTiers: GEMINI_THREE_TIERS,
      codexReasoningLevelByTier: GEMINI_DEFAULT_LEVEL_BY_TIER,
    }
  }
  return {
    supportedTiers: GEMINI_ALL_TIERS,
    codexReasoningLevelByTier: GEMINI_DEFAULT_LEVEL_BY_TIER,
  }
}

export function resolveGoogleHostedSearchModelSupport(model: string | undefined, provider: 'google' | 'google-vertex'): ProviderHostedToolSupportEvidence {
  if (model === undefined) return { support: 'unknown', source: 'model not specified' }
  const bare = model.replace(/^(?:google|models)\//u, '')
  if (/^(?:imagen|veo|gemma|gemini-nano-banana|gemini-decision|gemini-omni)(?:$|-)/u.test(bare)
    || /-(?:tts|transcribe|live|embedding|image)(?:$|-)/u.test(bare)) {
    return {
      support: 'unsupported',
      source: 'Gemini API Grounding with Google Search docs: media-only/utility model does not support search grounding',
    }
  }
  const vertex = provider === 'google-vertex'
  if (/^gemini-helium(?:$|[.-])/u.test(bare)
    || /^gemini-(?:[4-9]|\d{2,})(?:\.\d+)?-[a-z0-9-]+$/u.test(bare)
    || /^gemini-3\.(?:[68]-flash|[15]-flash-lite|1-pro-preview)$/u.test(bare)
    || (vertex ? /^gemini-3\.[57]-flash$/u.test(bare) : bare === 'gemini-3-flash-preview')) {
    return {
      support: 'supported',
      source: vertex ? 'https://docs.cloud.google.com/gemini/platform/models/tools/grounding/grounding-with-google-search'
        : 'https://aistudio.google.com/docs/google-search',
    }
  }
  return {
    support: 'unknown',
    source: 'No recorded Google Search grounding evidence for this Gemini model',
  }
}

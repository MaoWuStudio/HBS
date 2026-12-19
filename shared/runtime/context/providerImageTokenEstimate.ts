// SPDX-License-Identifier: MPL-2.0
import { DEEPSEEK_FLASH_MODEL_IDS } from '../../providers/capabilities/deepseek'
import {
  RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
  type RuntimePromptImageDetail,
} from './runtimePromptImage'

export type ProviderImageTokenEstimateSource =
  | 'provider_documented_rule'
  | 'provider_client_estimate'
  | 'generic_fallback'

export type ProviderImageTokenEstimateConfidence =
  | 'upper_bound'
  | 'approximate'
  | 'heuristic'

export interface ProviderImageTokenEstimate {
  readonly tokens: number
  readonly source: ProviderImageTokenEstimateSource
  readonly confidence: ProviderImageTokenEstimateConfidence
}

export type ProviderImageMediaResolution =
  | 'low'
  | 'medium'
  | 'high'
  | 'ultra_high'

export interface ProviderImageTokenEstimateImage {
  readonly detail?: RuntimePromptImageDetail
  readonly width?: number
  readonly height?: number
}

export interface ProviderImageTokenModel {
  readonly provider?: string | null
  readonly model?: string | null
  /** Provider request option; distinct from the OpenAI-compatible image detail. */
  readonly mediaResolution?: ProviderImageMediaResolution | null
}

export interface ProviderImageTokenEstimateInput extends ProviderImageTokenModel {
  readonly image: Readonly<ProviderImageTokenEstimateImage>
}

const DEEPSEEK_IMAGE_TOKEN_UPPER_BOUND = 1024

const GEMINI_MEDIA_RESOLUTION_IMAGE_TOKENS: Readonly<Record<ProviderImageMediaResolution, number>> =
  Object.freeze({
    low: 280,
    medium: 560,
    high: 1_120,
    ultra_high: 2_240,
  })

const GPT_6_PATCH_SIZE = 32
const GPT_6_TOKEN_MULTIPLIER = 1.2
const GPT_6_PATCH_CAPS = Object.freeze({
  low: 256,
  high: 2_500,
  original: 30_000,
  auto: 30_000,
} as const)

const ANTHROPIC_MAX_LONG_EDGE = 1_568
const ANTHROPIC_PIXEL_DIVISOR = 750
const ANTHROPIC_FALLBACK_IMAGE_TOKENS = 1_600

const ZHIPU_PATCH_SIZE = 28
const ZHIPU_PATCH_CAPS = Object.freeze({
  low: 256,
  high: 2_304,
  original: 2_304,
  auto: 2_304,
} as const)

const XAI_PROVIDER_CLIENT_IMAGE_ESTIMATE = 765
const MOONSHOT_PROVIDER_CLIENT_IMAGE_ESTIMATE = 2_000

type ProviderImageModelSelector =
  | Readonly<{ kind: 'exact', value: string }>
  | Readonly<{ kind: 'family', value: string }>
  | Readonly<{ kind: 'any' }>

type ProviderImageTokenPolicy =
  | Readonly<{ kind: 'fixed', tokens: number }>
  | Readonly<{ kind: 'openai_tiles'; base: number; tile: number }>
  | Readonly<{
      kind: 'resolution_tier'
      tokens: Readonly<Record<ProviderImageMediaResolution, number>>
      defaultResolution: ProviderImageMediaResolution
    }>
  | Readonly<{
      kind: 'patch_grid'
      patchSize: number
      estimateMissingDimensions?: boolean
      multiplier: number
      patchCaps: Readonly<Record<RuntimePromptImageDetail, number>>
    }>
  | Readonly<{
      kind: 'pixel_divisor'
      maxLongEdge: number
      divisor: number
      fallbackTokens: number
    }>

interface ProviderImageTokenRule {
  readonly providers: readonly string[]
  readonly models: ProviderImageModelSelector
  readonly policy: ProviderImageTokenPolicy
  readonly source: ProviderImageTokenEstimateSource
  readonly confidence: ProviderImageTokenEstimateConfidence
}

const openAIProviders = ['openai', 'openai-codex'] as const
function familyRule(providers: readonly string[], family: string, policy: ProviderImageTokenPolicy): ProviderImageTokenRule {
  return { providers, models: { kind: 'family', value: family }, policy, source: 'provider_documented_rule', confidence: 'approximate' }
}
function patches(patchSize: number, multiplier: number, caps: number | Readonly<Record<RuntimePromptImageDetail, number>>): ProviderImageTokenPolicy {
  return { kind: 'patch_grid', patchSize, multiplier, estimateMissingDimensions: true,
    patchCaps: typeof caps === 'number' ? { low: caps, high: caps, original: caps, auto: caps } : caps }
}

/**
 * Image planning policies. Known OpenAI patch grids also size browsing copies.
 * Capability discovery and image admission are independent of these estimates.
 */
const PROVIDER_IMAGE_TOKEN_RULES: readonly ProviderImageTokenRule[] = Object.freeze([
  familyRule(openAIProviders, 'gpt-5.6', patches(32, 1.2, GPT_6_PATCH_CAPS)),
  familyRule(openAIProviders, 'gpt-5.5', patches(32, 1.2, { low: 256, high: 2500, original: 10000, auto: 10000 })),
  familyRule(openAIProviders, 'gpt-5.4', patches(32, 1.2, { low: 6144, high: 2500, original: 10000, auto: 2500 })),
  familyRule(openAIProviders, 'gpt-5.2', patches(32, 1.2, 6144)),
  familyRule(openAIProviders, 'gpt-5-mini', patches(32, 1.2, 1536)),
  familyRule(openAIProviders, 'gpt-5-nano', patches(32, 1.5, 1536)),
  familyRule(openAIProviders, 'gpt-4.1-mini', patches(32, 1.62, 6144)),
  familyRule(openAIProviders, 'gpt-4.1-nano', patches(32, 2.46, 1536)),
  familyRule(openAIProviders, 'gpt-4o-mini', { kind: 'openai_tiles', base: 2833, tile: 5667 }),
  familyRule(openAIProviders, 'gpt-4o', { kind: 'openai_tiles', base: 85, tile: 170 }),
  familyRule(openAIProviders, 'gpt-4.1', { kind: 'openai_tiles', base: 85, tile: 170 }),
  familyRule(openAIProviders, 'gpt-5', { kind: 'openai_tiles', base: 70, tile: 140 }),
  familyRule(['qwen'], 'qwen2.5-vl', patches(28, 1, 16384)),
  ...['qwen3-vl', 'qwen3.5', 'qwen3.6', 'qwen3.7', 'qwen3.8', 'qwen-vl-max', 'qwen-vl-plus'].map(
    family => familyRule(['qwen'], family, patches(32, 1, 16384)),
  ),
  ...DEEPSEEK_FLASH_MODEL_IDS.map(value => Object.freeze({
    providers: Object.freeze(['deepseek']),
    models: Object.freeze({ kind: 'exact', value }),
    policy: Object.freeze({ kind: 'fixed', tokens: DEEPSEEK_IMAGE_TOKEN_UPPER_BOUND }),
    source: 'provider_documented_rule',
    confidence: 'upper_bound',
  } as const)),
  Object.freeze({
    providers: Object.freeze(['google', 'google-vertex']),
    models: Object.freeze({ kind: 'family', value: 'gemini-4' }),
    policy: Object.freeze({
      kind: 'resolution_tier',
      tokens: GEMINI_MEDIA_RESOLUTION_IMAGE_TOKENS,
      defaultResolution: 'high',
    }),
    source: 'provider_documented_rule',
    confidence: 'approximate',
  }),
  Object.freeze({
    providers: Object.freeze(['google', 'google-vertex']),
    models: Object.freeze({ kind: 'family', value: 'gemini-helium' }),
    policy: Object.freeze({
      kind: 'resolution_tier',
      tokens: GEMINI_MEDIA_RESOLUTION_IMAGE_TOKENS,
      defaultResolution: 'high',
    }),
    source: 'provider_documented_rule',
    confidence: 'approximate',
  }),
  Object.freeze({
    providers: Object.freeze(['openai', 'openai-codex']),
    models: Object.freeze({ kind: 'family', value: 'gpt-6' }),
    policy: Object.freeze({
      kind: 'patch_grid',
      patchSize: GPT_6_PATCH_SIZE,
      estimateMissingDimensions: true,
      multiplier: GPT_6_TOKEN_MULTIPLIER,
      patchCaps: GPT_6_PATCH_CAPS,
    }),
    source: 'provider_documented_rule',
    confidence: 'upper_bound',
  }),
  Object.freeze({
    providers: Object.freeze(['anthropic', 'google-vertex']),
    models: Object.freeze({ kind: 'family', value: 'claude' }),
    policy: Object.freeze({
      kind: 'pixel_divisor',
      maxLongEdge: ANTHROPIC_MAX_LONG_EDGE,
      divisor: ANTHROPIC_PIXEL_DIVISOR,
      fallbackTokens: ANTHROPIC_FALLBACK_IMAGE_TOKENS,
    }),
    source: 'provider_documented_rule',
    confidence: 'approximate',
  }),
  Object.freeze({
    providers: Object.freeze(['zhipuai']),
    models: Object.freeze({ kind: 'family', value: 'glm-4.6v' }),
    policy: Object.freeze({
      kind: 'patch_grid',
      patchSize: ZHIPU_PATCH_SIZE,
      multiplier: 1,
      patchCaps: ZHIPU_PATCH_CAPS,
    }),
    source: 'provider_documented_rule',
    confidence: 'upper_bound',
  }),
  Object.freeze({
    providers: Object.freeze(['zhipuai']),
    models: Object.freeze({ kind: 'family', value: 'glm-5' }),
    policy: Object.freeze({
      kind: 'patch_grid',
      patchSize: ZHIPU_PATCH_SIZE,
      multiplier: 1,
      patchCaps: ZHIPU_PATCH_CAPS,
    }),
    source: 'provider_documented_rule',
    confidence: 'upper_bound',
  }),
  Object.freeze({
    providers: Object.freeze(['zhipuai']),
    models: Object.freeze({ kind: 'family', value: 'glm-5v' }),
    policy: Object.freeze({
      kind: 'patch_grid',
      patchSize: ZHIPU_PATCH_SIZE,
      multiplier: 1,
      patchCaps: ZHIPU_PATCH_CAPS,
    }),
    source: 'provider_documented_rule',
    confidence: 'upper_bound',
  }),
  Object.freeze({
    providers: Object.freeze(['xai']),
    models: Object.freeze({ kind: 'any' }),
    policy: Object.freeze({ kind: 'fixed', tokens: XAI_PROVIDER_CLIENT_IMAGE_ESTIMATE }),
    source: 'provider_client_estimate',
    confidence: 'heuristic',
  }),
  Object.freeze({
    providers: Object.freeze(['moonshotai']),
    models: Object.freeze({ kind: 'any' }),
    policy: Object.freeze({ kind: 'fixed', tokens: MOONSHOT_PROVIDER_CLIENT_IMAGE_ESTIMATE }),
    source: 'provider_client_estimate',
    confidence: 'heuristic',
  }),
])

/** A regular send copy targets the model's high-detail grid, even with automatic detail. */
export function openAIHighDetailPatchBudget(providerId: string, modelId?: string): number | undefined {
  const provider = normalizeIdentifier(providerId)
  if (provider !== 'openai' && provider !== 'openai-codex') return undefined
  const model = normalizeIdentifier(modelId)
  const policy = PROVIDER_IMAGE_TOKEN_RULES.find(rule =>
    rule.providers.includes(provider) && matchesModelSelector(model, rule.models))?.policy
  return policy?.kind === 'patch_grid' && policy.patchSize === 32 ? policy.patchCaps.high : undefined
}

/**
 * Estimates one image for context planning only. It deliberately does not
 * answer whether a model may receive images and must never be used as an
 * image-admission decision.
 */
export function estimateProviderImageTokens(
  input: ProviderImageTokenEstimateInput,
): ProviderImageTokenEstimate {
  const provider = normalizeIdentifier(input.provider)
  const rawModel = normalizeIdentifier(input.model)
  const model = provider === 'google' && rawModel.startsWith('models/')
    ? rawModel.slice('models/'.length)
    : provider === 'google-vertex' && rawModel.startsWith('google/')
      ? rawModel.slice('google/'.length)
      : provider === 'google-vertex' && rawModel.startsWith('anthropic/') ? rawModel.slice('anthropic/'.length) : rawModel

  if (!provider || !model) return genericFallback()
  const rule = PROVIDER_IMAGE_TOKEN_RULES.find((candidate) => (
    candidate.providers.includes(provider)
    && matchesModelSelector(model, candidate.models)
  ))
  return rule ? applyProviderImageTokenRule(rule, input) : genericFallback()
}

function applyProviderImageTokenRule(
  rule: ProviderImageTokenRule,
  input: ProviderImageTokenEstimateInput,
): ProviderImageTokenEstimate {
  let tokens: number
  const dimensionsKnown = isPositiveSafeInteger(input.image.width) && isPositiveSafeInteger(input.image.height)
  // Wire data URLs can omit dimensions. Use a representative 1024px square for planning.
  const width = dimensionsKnown ? input.image.width! : 1024
  const height = dimensionsKnown ? input.image.height! : 1024
  let confidence = rule.confidence
  if (rule.policy.kind === 'fixed') {
    tokens = rule.policy.tokens
  } else if (rule.policy.kind === 'openai_tiles') {
    const scale = 768 / Math.min(width, height)
    const tiles = Math.ceil(width * scale / 512) * Math.ceil(height * scale / 512)
    tokens = rule.policy.base + (input.image.detail === 'low' ? 0 : tiles * rule.policy.tile)
    if (!dimensionsKnown && input.image.detail !== 'low') confidence = 'heuristic'
  } else if (rule.policy.kind === 'resolution_tier') {
    const detailResolution: ProviderImageMediaResolution | undefined = input.image.detail === 'low'
      ? 'low'
      : input.image.detail === 'original'
        ? 'ultra_high'
        : input.image.detail === 'high'
          ? 'high'
          : undefined
    const resolution = normalizeMediaResolution(input.mediaResolution)
      ?? detailResolution
      ?? rule.policy.defaultResolution
    tokens = rule.policy.tokens[resolution]
  } else if (rule.policy.kind === 'pixel_divisor') {
    const width = input.image.width
    const height = input.image.height
    if (!isPositiveSafeInteger(width) || !isPositiveSafeInteger(height)) {
      tokens = rule.policy.fallbackTokens
    } else {
      const longEdge = Math.max(width, height)
      const scale = longEdge > rule.policy.maxLongEdge ? rule.policy.maxLongEdge / longEdge : 1
      const scaledWidth = Math.max(1, Math.floor(width * scale))
      const scaledHeight = Math.max(1, Math.floor(height * scale))
      tokens = Math.max(1, Math.ceil((scaledWidth * scaledHeight) / rule.policy.divisor))
    }
  } else {
    const detail = input.image.detail ?? 'auto'
    const patchCap = rule.policy.patchCaps[detail]
    const patchCount = resolveBoundedPatchCount(
      rule.policy.estimateMissingDimensions ? width : input.image.width,
      rule.policy.estimateMissingDimensions ? height : input.image.height,
      patchCap,
      rule.policy.patchSize,
    )
    if (!dimensionsKnown && rule.policy.estimateMissingDimensions && patchCount < patchCap) confidence = 'heuristic'
    tokens = Math.ceil(patchCount * rule.policy.multiplier)
  }
  return {
    tokens,
    source: rule.source,
    confidence,
  }
}

function resolveBoundedPatchCount(
  width: number | undefined,
  height: number | undefined,
  patchCap: number,
  patchSize: number,
): number {
  if (!isPositiveSafeInteger(width) || !isPositiveSafeInteger(height)) return patchCap
  const patchesWide = Math.ceil(width / patchSize)
  const patchesHigh = Math.ceil(height / patchSize)
  if (patchesWide >= patchCap || patchesHigh >= patchCap) return patchCap
  return Math.min(patchCap, patchesWide * patchesHigh)
}

function isPositiveSafeInteger(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0
}

function belongsToVersionedModelFamily(model: string, family: string): boolean {
  if (model === family) return true
  const nextCharacter = model.at(family.length)
  return model.startsWith(family) && (nextCharacter === '-' || nextCharacter === '.')
}

function matchesModelSelector(model: string, selector: ProviderImageModelSelector): boolean {
  if (selector.kind === 'any') return true
  return selector.kind === 'exact'
    ? model === selector.value
    : belongsToVersionedModelFamily(model, selector.value)
}

function normalizeMediaResolution(
  value: ProviderImageMediaResolution | null | undefined,
): ProviderImageMediaResolution | undefined {
  return value === 'low'
    || value === 'medium'
    || value === 'high'
    || value === 'ultra_high'
    ? value
    : undefined
}

function normalizeIdentifier(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function genericFallback(): ProviderImageTokenEstimate {
  return {
    tokens: RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
    source: 'generic_fallback',
    confidence: 'heuristic',
  }
}

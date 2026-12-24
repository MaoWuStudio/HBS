// SPDX-License-Identifier: MPL-2.0
import {
  claudeLimits, geminiImageResolution, OPENAI_ORIGINAL_IMAGE_BUDGET, resolveProviderImagePolicy, usesUnifiedOpenAIImageBudget,
  type ProviderImageMediaResolution, type ProviderImageTokenEstimateConfidence,
  type ProviderImageTokenEstimateSource, type ProviderImageTokenModel, type ProviderImageTokenRule,
} from './providerImagePolicy'
import { claudeImageTokens, deepSeekImageTokens, openAIImagePatches, qwenImageTokens } from './providerImageGeometry'
import { inlineImageDimensions } from './inlineImageDimensions'
import {
  RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
  type RuntimePromptImageDetail,
} from './runtimePromptImage'

export type {
  ProviderImageMediaResolution, ProviderImageTokenEstimateConfidence, ProviderImageTokenEstimateSource, ProviderImageTokenModel,
} from './providerImagePolicy'

export interface ProviderImageTokenEstimate {
  readonly tokens: number
  readonly source: ProviderImageTokenEstimateSource
  readonly confidence: ProviderImageTokenEstimateConfidence
}

export interface ProviderImageTokenEstimateImage {
  readonly detail?: RuntimePromptImageDetail
  readonly width?: number
  readonly height?: number
  /** Legacy prompt images can have inline bytes without prepared dimensions. */
  readonly data?: string
  readonly source?: Readonly<{ type: string; data?: string }>
}

export interface ProviderImageTokenEstimateInput extends ProviderImageTokenModel {
  readonly image: Readonly<ProviderImageTokenEstimateImage>
  /** Only called when the selected rule needs dimensions but cannot obtain them. */
  readonly onMissingDimensions?: () => void
}

const DEEPSEEK_IMAGE_TOKEN_UPPER_BOUND = 1024

/**
 * Estimates one image for context planning only. It deliberately does not
 * answer whether a model may receive images and must never be used as an
 * image-admission decision.
 */
export function estimateProviderImageTokens(
  input: ProviderImageTokenEstimateInput,
): ProviderImageTokenEstimate {
  const { model, rule } = resolveProviderImagePolicy(input)
  return rule ? applyProviderImageTokenRule(rule, model, input) : genericFallback()
}

function inlineData(image: ProviderImageTokenEstimateImage): unknown {
  // Do not invoke lazy media accessors or fetch URLs just to price a message.
  const source: ProviderImageTokenEstimateImage['source'] = Object.getOwnPropertyDescriptor(image, 'source')?.value
  return Object.getOwnPropertyDescriptor(source?.type === 'base64' ? source : image, 'data')?.value
}

function planningDimensions({ image, onMissingDimensions }: ProviderImageTokenEstimateInput) {
  if (isPositiveSafeInteger(image.width) && isPositiveSafeInteger(image.height)) {
    return { width: image.width, height: image.height }
  }
  const data = inlineData(image)
  const size = typeof data === 'string' ? inlineImageDimensions(data) : undefined
  if (!size) onMissingDimensions?.()
  return size
}

function applyProviderImageTokenRule(
  rule: ProviderImageTokenRule,
  model: string,
  input: ProviderImageTokenEstimateInput,
): ProviderImageTokenEstimate {
  let tokens: number
  let confidence = rule.confidence
  if (rule.policy.kind === 'fixed') {
    tokens = rule.policy.tokens
  } else if (rule.policy.kind === 'openai_tiles') {
    const dimensions = input.image.detail === 'low' ? undefined : planningDimensions(input)
    const { width, height } = dimensions ?? { width: 1024, height: 1024 }
    // Non-patch OpenAI models never enlarge a small image.
    const scale = Math.min(1, 2048 / Math.max(width, height), 768 / Math.min(width, height))
    const tilesOn = (edge: number) => Math.max(1, Math.ceil(Math.floor(edge * scale) / 512))
    const tiles = tilesOn(width) * tilesOn(height)
    tokens = rule.policy.base + (input.image.detail === 'low' ? 0 : tiles * rule.policy.tile)
    if (!dimensions && input.image.detail !== 'low') confidence = 'heuristic'
  } else if (rule.policy.kind === 'gemini_tiles') {
    const size = planningDimensions(input)
    if (!size) return genericFallback()
    const crop = Math.max(1, Math.floor(Math.min(size.width, size.height) / 1.5))
    tokens = Math.max(size.width, size.height) <= 384
      ? 258 : 258 * Math.ceil(size.width / crop) * Math.ceil(size.height / crop)
  } else if (rule.policy.kind === 'resolution_tier') {
    const resolution = normalizeMediaResolution(input.mediaResolution)
      ?? geminiImageResolution(input.image.detail)
      ?? rule.policy.defaultResolution
    tokens = rule.policy.tokens[resolution]
  } else if (rule.policy.kind === 'deepseek') {
    const dimensions = input.image.detail === 'low' ? { width: 512, height: 512 } : planningDimensions(input)
    tokens = dimensions ? deepSeekImageTokens(dimensions) : DEEPSEEK_IMAGE_TOKEN_UPPER_BOUND
    if (!dimensions) confidence = 'upper_bound'
  } else if (rule.policy.kind === 'claude') {
    const dimensions = planningDimensions(input)
    const { maxEdge, maxTokens } = claudeLimits(model)
    tokens = dimensions ? claudeImageTokens(dimensions, maxEdge, maxTokens) : maxTokens
    if (!dimensions) confidence = 'upper_bound'
  } else if (rule.policy.kind === 'qwen') {
    const dimensions = planningDimensions(input)
    // HBS omits automatic detail on Chat. Qwen4 defaults to high when omitted.
    const { grid, min, max } = rule.policy
    const cap = input.image.detail === 'low' ? rule.policy.low ?? max : max
    tokens = dimensions ? qwenImageTokens(dimensions, grid, min, cap) : cap + 2
    if (!dimensions) confidence = 'upper_bound'
  } else if (rule.policy.kind === 'seed') {
    const dimensions = input.image.detail === 'low' ? planningDimensions(input) : undefined
    const grid = rule.policy.grid
    tokens = dimensions
      ? Math.min(1280, Math.max(grid === 64 ? 4 : 1, Math.ceil(dimensions.width * dimensions.height / (grid * grid))))
      : 1280
    if (!dimensions && input.image.detail === 'low') confidence = 'upper_bound'
  } else if (rule.policy.kind === 'hy_vision') {
    // https://cloud.tencent.com/document/product/1823/136956
    // Tencent publishes two examples, not a general grid or resizing algorithm.
    const size = planningDimensions(input)
    if (!size || size.width !== size.height || (size.width !== 768 && size.width !== 1024)) return genericFallback()
    tokens = size.width === 768 ? 602 : 1058
  } else {
    const detail = input.image.detail ?? 'auto'
    const dimensions = planningDimensions(input)
    // Plan for the inline send copy. Remote URLs and wire observations have no
    // local resize stage, so they retain the provider's published detail limits.
    const clientBudget = dimensions && detail !== 'low' && typeof inlineData(input.image) === 'string'
      && usesUnifiedOpenAIImageBudget(input.provider?.trim().toLowerCase(), model)
      ? OPENAI_ORIGINAL_IMAGE_BUDGET : undefined
    const patchCap = clientBudget?.maxPatches ?? rule.policy.patchCaps[detail]
    const edge = clientBudget?.maxEdge ?? rule.policy.edgeCaps?.[detail]
    if (!dimensions && rule.source === 'provider_documented_rule') confidence = 'upper_bound'
    const patchCount = dimensions && edge
      ? openAIImagePatches(dimensions, edge, patchCap)
      : resolveBoundedPatchCount(dimensions?.width, dimensions?.height, patchCap, rule.policy.patchSize)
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

function genericFallback(): ProviderImageTokenEstimate {
  return {
    tokens: RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
    source: 'generic_fallback',
    confidence: 'heuristic',
  }
}

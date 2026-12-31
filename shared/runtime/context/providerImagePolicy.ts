// SPDX-License-Identifier: MPL-2.0
import { DEEPSEEK_FLASH_MODEL_IDS } from '../../providers/capabilities/deepseek'
import { stripGoogleVertexAnthropicModelPrefix } from '../../providers/capabilities/google-vertex'
import { isHunyuanChatModel, isOfficialHunyuanEndpoint } from '../../providers/capabilities/hunyuan'
import { isOfficialArkEndpoint } from '../../providers/capabilities/volcengine'
import { isOfficialDeepSeekOpenAIEndpoint, resolveOfficialQwenHostname } from '../../providers/openaiProtocol'
import { isModernOpenAIGptModel, normalizeCanonicalModelSlug } from '../../providers/modelIdentity'
import type { RuntimePromptImageDetail } from './runtimePromptImage'

export type ProviderImageTokenEstimateSource =
  | 'provider_documented_rule'
  | 'provider_client_estimate'
  | 'generic_fallback'

export type ProviderImageTokenEstimateConfidence =
  | 'upper_bound'
  | 'approximate'
  | 'heuristic'

export type ProviderImageMediaResolution =
  | 'low'
  | 'medium'
  | 'high'
  | 'ultra_high'

export interface ProviderImageTokenModel {
  readonly provider?: string | null
  readonly model?: string | null
  /** Provider request option; distinct from the OpenAI-compatible image detail. */
  readonly mediaResolution?: ProviderImageMediaResolution | null
}

const GEMINI_MEDIA_RESOLUTION_IMAGE_TOKENS: Readonly<Record<ProviderImageMediaResolution, number>> =
  Object.freeze({
    low: 280,
    medium: 560,
    high: 1_120,
    ultra_high: 2_240,
  })

type DetailLimits = Readonly<Record<RuntimePromptImageDetail, number>>
const GPT_6_PATCH_CAPS = Object.freeze({
  low: 256,
  high: 2_500,
  original: 30_000,
  auto: 30_000,
} as const)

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
      multiplier: number
      patchCaps: DetailLimits
      edgeCaps?: DetailLimits
    }>
  | Readonly<{ kind: 'claude' }>
  | Readonly<{ kind: 'gemini_tiles' }>
  | Readonly<{ kind: 'deepseek' }>
  | Readonly<{ kind: 'hy_vision' }>
  | Readonly<{ kind: 'qwen'; grid: number; min: number; max: number; low?: number }>
  | Readonly<{ kind: 'seed'; grid: number }>

export interface ProviderImageTokenRule {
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
function patches(patchSize: number, multiplier: number, caps: number | DetailLimits, edgeCaps?: DetailLimits): ProviderImageTokenPolicy {
  return { kind: 'patch_grid', patchSize, multiplier, edgeCaps,
    patchCaps: typeof caps === 'number' ? { low: caps, high: caps, original: caps, auto: caps } : caps }
}

const standardEdges = { low: 2048, high: 2048, original: 2048, auto: 2048 }
const largeEdges = { low: 512, high: 2048, original: 65_535, auto: 65_535 }

/**
 * Image planning policies. Known OpenAI patch grids also size browsing copies.
 * Capability discovery and image admission are independent of these estimates.
 */
const PROVIDER_IMAGE_TOKEN_RULES: readonly ProviderImageTokenRule[] = Object.freeze([
  { ...familyRule(openAIProviders, 'gpt-6', patches(32, 1.2, GPT_6_PATCH_CAPS, { ...largeEdges, high: 65_535 })), confidence: 'upper_bound' },
  familyRule(openAIProviders, 'gpt-5.6', patches(32, 1.2, GPT_6_PATCH_CAPS, largeEdges)),
  familyRule(openAIProviders, 'gpt-5.5', patches(32, 1.2, { low: 256, high: 2500, original: 10000, auto: 10000 },
    { ...standardEdges, low: 512, original: 6000, auto: 6000 })),
  familyRule(openAIProviders, 'gpt-5.4', patches(32, 1.2, { low: 6144, high: 2500, original: 10000, auto: 2500 },
    { ...standardEdges, original: 6000 })),
  familyRule(openAIProviders, 'gpt-5.2', patches(32, 1.2, 6144, standardEdges)),
  familyRule(openAIProviders, 'gpt-5-mini', patches(32, 1.2, 1536)),
  familyRule(openAIProviders, 'gpt-5-nano', patches(32, 1.5, 1536)),
  familyRule(openAIProviders, 'gpt-4.1-mini', patches(32, 1.62, 6144, standardEdges)),
  familyRule(openAIProviders, 'gpt-4.1-nano', patches(32, 2.46, 1536)),
  familyRule(openAIProviders, 'gpt-4o-mini', { kind: 'openai_tiles', base: 2833, tile: 5667 }),
  familyRule(openAIProviders, 'gpt-4o', { kind: 'openai_tiles', base: 85, tile: 170 }),
  familyRule(openAIProviders, 'gpt-4.1', { kind: 'openai_tiles', base: 85, tile: 170 }),
  familyRule(openAIProviders, 'gpt-5', { kind: 'openai_tiles', base: 70, tile: 140 }),
  // https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions
  familyRule(['qwen'], 'qwen2.5-vl', { kind: 'qwen', grid: 28, min: 4, max: 1_280 }),
  ...['qwen3.8-omni-flash', 'qwen3.5-omni'].map(
    family => familyRule(['qwen'], family, { kind: 'qwen', grid: 32, min: 24, max: 1_280 }),
  ),
  ...['qwen3-vl', 'qwen3.5', 'qwen3.6', 'qwen3.7', 'qwen3.8', 'qwen-vl-max', 'qwen-vl-plus'].map(
    family => familyRule(['qwen'], family, { kind: 'qwen', grid: 32, min: 64, max: 2_560 }),
  ),
  ...['qwen4-max', 'qwen4-plus', 'qwen4-flash'].map(
    family => familyRule(['qwen'], family, { kind: 'qwen', grid: 32, min: 64, max: 16_384, low: 2_560 }),
  ),
  // Model names used for estimates never enable a route or grant vision support.
  ...[...DEEPSEEK_FLASH_MODEL_IDS, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214'].map(value => ({
    providers: ['deepseek'], models: { kind: 'exact', value },
    policy: { kind: 'deepseek' }, source: 'provider_documented_rule', confidence: 'approximate',
  } as const)),
  // https://aistudio.google.com/docs/image-understanding#token-calculation
  ...['gemini-2.0', 'gemini-2.5'].map(family => familyRule(['google', 'google-vertex'], family, { kind: 'gemini_tiles' })),
  // https://aistudio.google.com/docs/media-resolution
  ...['gemini-3', 'gemini-4', 'gemini-helium'].map(family => familyRule(['google', 'google-vertex'], family, {
    kind: 'resolution_tier', tokens: GEMINI_MEDIA_RESOLUTION_IMAGE_TOKENS, defaultResolution: 'high',
  })),
  // https://docs.volcengine.com/docs/ark/image-understanding?lang=zh
  // Seed 2.x defaults to high (fixed 1280). Only low is area-based here.
  ...['2-0', '2.0', '2-1', '2.1'].map(version =>
    familyRule(['volcengine'], 'doubao-seed-' + version, { kind: 'seed', grid: 42 })),
  ...['2-2', '2.2'].map(version =>
    familyRule(['volcengine'], 'doubao-seed-' + version, { kind: 'seed', grid: 64 })),
  ...['hy-vision', 'hunyuan-vision'].map(family => familyRule(['tencent_hunyuan'], family, { kind: 'hy_vision' })),
  familyRule(['anthropic', 'google-vertex'], 'claude', { kind: 'claude' }),
  // Keep the existing local GLM grid, without asserting an official token cap.
  ...['glm-4.6v', 'glm-5', 'glm-5v'].map(family => ({
    ...familyRule(['zhipuai'], family, patches(ZHIPU_PATCH_SIZE, 1, ZHIPU_PATCH_CAPS)),
    source: 'provider_client_estimate' as const,
    confidence: 'heuristic' as const,
  })),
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

function normalizeIdentifier(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

// https://platform.claude.com/docs/en/build-with-claude/vision
export function claudeLimits(model: string) {
  const version = /^claude-(?:(?:sonnet|opus|haiku|mythos|fable)-)?(\d+)(?:[.-](\d{1,2}))?(?:$|-)/u.exec(model)
  const high = version && (Number(version[1]) >= 5 || (version[1] === '4' && Number(version[2]) >= 7))
  return high ? { maxEdge: 2576, maxTokens: 4784 } : { maxEdge: 1568, maxTokens: 1568 }
}

/** One identity for desktop capture, upload copies and context planning. A
 * family name on a custom gateway can guide capture but cannot establish pricing. */
export function resolveProviderImagePolicy(input: ProviderImageTokenModel) {
  const provider = normalizeIdentifier(input.provider)
  let model = normalizeIdentifier(input.model)
  if (provider === 'google') model = model.replace(/^models\//u, '')
  if (provider === 'google-vertex') {
    model = stripGoogleVertexAnthropicModelPrefix(model)
      .replace(/^(?:publishers\/google\/models\/|google\/)/u, '').replace(/@(?:default|\d{8})$/u, '')
  }
  if (provider === 'openai-codex') model = model.replace(/^openai-codex\//u, '')
  const rule = provider && model ? PROVIDER_IMAGE_TOKEN_RULES.find(candidate =>
    candidate.providers.includes(provider) && matchesModelSelector(model, candidate.models)) : undefined
  return { provider, model, rule }
}

/**
 * 仅用于普通图片的发送副本，长边和 32×32 图块数同时生效。它们不代表模型的计费上限。
 * 地爬的桌面截图由 desktopImagePolicy 定尺寸，实时共享在视频发送端独立限帧。
 */
export const OPENAI_ORIGINAL_IMAGE_BUDGET = Object.freeze({
  maxEdge: 6_000, grid: 32, maxPatches: 10_000,
})
export const CODEX_HIGH_IMAGE_BUDGET = Object.freeze({
  maxEdge: 2_048, grid: 32, maxPatches: 2_500,
})

export function usesUnifiedOpenAIImageBudget(provider: string | undefined, model?: string): boolean {
  if (provider !== 'openai' && provider !== 'openai-codex') return false
  const id = normalizeCanonicalModelSlug(model)
  return isModernOpenAIGptModel(id) || /^gpt-(?:5\.[456]|daybreak)(?:-|$)/u.test(id) || id === 'codex-auto-review'
}

/** High-detail budget for routes without original-detail support. */
export function openAIHighDetailPatchBudget(provider: string, model?: string): number | undefined {
  const policy = resolveProviderImagePolicy({ provider, model }).rule?.policy
  return policy?.kind === 'patch_grid' && policy.patchSize === 32 ? policy.patchCaps.high : undefined
}

const geminiLevels = {
  low: 'MEDIA_RESOLUTION_LOW',
  high: 'MEDIA_RESOLUTION_HIGH',
  original: 'MEDIA_RESOLUTION_ULTRA_HIGH',
} as const

export function geminiImageLevel(detail?: RuntimePromptImageDetail) {
  const resolution = geminiImageResolution(detail)
  return resolution === 'ultra_high' ? geminiLevels.original
    : resolution === 'low' || resolution === 'high' ? geminiLevels[resolution] : undefined
}

export function geminiImageDetail(level: unknown): RuntimePromptImageDetail | undefined {
  if (level === geminiLevels.original || level === 'ultra_high') return 'original'
  if (level === geminiLevels.high || level === 'high') return 'high'
  if (level === geminiLevels.low || level === 'low') return 'low'
  return undefined
}

export function geminiImageResolution(detail?: RuntimePromptImageDetail) {
  return detail === 'auto' ? undefined : detail === 'original' ? 'ultra_high' : detail
}

/** TokenHub Chat accepts original. Other publishers and custom endpoints
 * keep their own compatibility behavior. */
export function supportsHunyuanImageDetails(
  route: Readonly<{ provider: string; baseUrl?: string; protocolAdapterId?: string | null }>,
  model: string,
) {
  return !route.protocolAdapterId && route.provider === 'tencent_hunyuan'
    && isOfficialHunyuanEndpoint(route.baseUrl) && isHunyuanChatModel(model)
}

/** Preserve low on tool images when dropping it would change the provider's
 * processing. Default/high tool images keep their existing wire representation. */
export function supportsLowToolImageDetail(provider: string, model: string, baseUrl?: string): boolean {
  const policy = resolveProviderImagePolicy({ provider, model }).rule?.policy
  if (policy?.kind === 'deepseek') return isOfficialDeepSeekOpenAIEndpoint(baseUrl)
  if (policy?.kind === 'seed') return isOfficialArkEndpoint(baseUrl)
  return policy?.kind === 'qwen' && policy.low !== undefined && Boolean(resolveOfficialQwenHostname(baseUrl))
}

/** Chat-compatible endpoints generally accept high but not original. */
export function compatibleImageDetail(detail: RuntimePromptImageDetail, allowOriginal: boolean) {
  return detail === 'original' && !allowOriginal ? 'high' : detail
}

interface DesktopImagePolicy {
  readonly maxEdge: number
  readonly grid?: number
  readonly maxPatches?: number
  readonly detail: RuntimePromptImageDetail
  readonly pixelCoordinates?: boolean
}

/** Only new screenshots use these targets. Never rescale a historical tool result here. */
export function desktopImagePolicy(input: ProviderImageTokenModel): DesktopImagePolicy {
  const { provider, model, rule } = resolveProviderImagePolicy(input)
  const family = (name: string) => belongsToVersionedModelFamily(model, name)
  if (provider === 'anthropic' || family('claude')) {
    const limits = claudeLimits(model)
    const maxEdge = Math.min(1568, limits.maxEdge)
    return {
      maxEdge, grid: 28, detail: 'auto', pixelCoordinates: true,
      ...(rule?.policy.kind === 'claude' && limits.maxTokens < (maxEdge / 28) ** 2 ? { maxPatches: limits.maxTokens } : {}),
    }
  }
  if (provider === 'google' || provider === 'google-vertex' || family('gemini')) {
    return { maxEdge: 1920, detail: 'original' }
  }
  // 地爬会反复观察桌面。OpenAI 现代视觉模型日常截图按 1056 长边和 32 像素网格发送，
  // 16:9 得到 1056×594（33×19 = 627 patches），对齐高帧率桌面交互预算；
  // 需要读小字时由 observe(inspect: true) 单次提升至 1920×1080，inspect_visual 保持高精局部裁图。
  // 保持截图尺寸与坐标锚点一致，不能在普通附件处理阶段再按另一套预算缩放。
  // https://developers.openai.com/api/docs/guides/tools-computer-use-integration
  if (provider === 'openai' || provider === 'openai-codex' || family('gpt')) {
    if (isModernOpenAIGptModel(model)) {
      return { maxEdge: openAIProviders.some(id => id === provider) ? 1056 : 2048, grid: 32, detail: 'original' }
    }
    return { maxEdge: 1600, grid: 32, detail: provider === 'openai-codex' ? 'auto' : 'high' }
  }
  if (provider === 'zhipuai' || family('glm')) return { maxEdge: 1344, grid: ZHIPU_PATCH_SIZE, detail: 'high' }
  return { maxEdge: 1280, detail: 'high' }
}

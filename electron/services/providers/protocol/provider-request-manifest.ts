// SPDX-License-Identifier: MPL-2.0
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { geminiImageDetail } from '@shared/runtime/context/providerImagePolicy'
import type { ProviderToolDeclarationSnapshot } from '@shared/runtime/runtimeContextLedgerContract'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { cacheDiagnosticWireOptionName } from '@shared/providers/messageMetadata'
import { inlineImageDimensions } from '@shared/runtime/context/inlineImageDimensions'
import { estimateModelJsonSize, estimateModelPdfTokens, estimateModelTextTokens, resolveTextTokenFamily, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { providerWireJsonSize, providerWireJsonChunks, estimateProviderToolDefinitionTokens } from './provider-wire-json'
import {
  RUNTIME_PROMPT_IMAGE_MEDIA_TYPES,
  RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
  type RuntimePromptImageDetail,
} from '@shared/runtime/context/runtimePromptImage'
import type { ProviderInputTokenCountSource } from '@shared/providers/providerTokenCountSource'
import type {
  ProviderImageTokenEstimateConfidence,
  ProviderImageTokenEstimateSource,
} from '@shared/runtime/context/providerImageTokenEstimate'

export type ProviderRequestProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'openai-codex-responses'
  | 'anthropic-messages'
  | 'google-generate-content'
  | 'google-interactions'

export interface ProviderRequestManifest {
  protocol: ProviderRequestProtocol
  operation: string
  messageCount: number
  serializedMessageChars: number
  toolCallCount: number
  /** Explicit, unambiguous limit in the serialized request. Never inferred from the reserve. */
  maxTokensSent?: number
  /** Native hosted operations in request history, separate from function calls. */
  hostedItemCount?: number
  /** Hosted definitions on the final wire, not an execution or billing count. */
  declaredHostedToolCount?: number
  messagesHash: string
  /** Hash of the exact top-level wire system/instructions component, if any. */
  systemHash: string
  /** Hash of the exact top-level wire tool definitions component, if any. */
  toolsHash: string
  /** Hash of the final wire prompt_cache_key; an absent key hashes undefined. */
  promptCacheKeyHash?: string
  /** Final wire options excluding message/system content, tools, and prompt_cache_key. */
  wireOptionsHash?: string
  wireOptionHashes?: Readonly<Record<string, string>>
  /** Per-message hashes of the final wire message array; no prompt text is retained. */
  messageSignatures: ProviderRequestMessageSignature[]
  /** Complete logical input when a server cursor carries history omitted from the wire. */
  continuationHistory?: { messagesHash: string; messageSignatures: ProviderRequestMessageSignature[] }
  promptTokenEstimate: ProviderRequestPromptTokenEstimate
}

export interface ProviderRequestPromptTokenCount {
  readonly source: Exclude<ProviderInputTokenCountSource, 'provider_usage'>
  readonly promptTokens: number
  readonly provenance: ProviderRequestPromptTokenProvenance
}

export type ProviderRequestPromptTokenProvenance =
  | 'utf8_bytes_per_token_v1_images'
  | 'utf8_bytes_per_token_v1_provider_image_policy'
  | 'utf8_bytes_per_token_v1_provider_documented_image_rule'
  | 'utf8_bytes_per_token_v1_provider_client_image_estimate'
  | 'utf8_bytes_per_token_v1_generic_image_fallback'
  | 'gemini_cli_estimate_v1'
  | 'claude_code_estimate_v1'
  | 'gemini_count_tokens_v1'
  | 'vertex_count_tokens_v1'
  | 'moonshot_tokenizer_estimate_v1'
  | 'zhipu_tokenizer_v1'

export interface ProviderRequestImageTokenEstimateInput {
  readonly detail: RuntimePromptImageDetail
  readonly width?: number
  readonly height?: number
}

export interface ProviderRequestImageTokenEstimate {
  readonly tokens: number
  readonly source: ProviderImageTokenEstimateSource
  readonly confidence: ProviderImageTokenEstimateConfidence
}

export interface ProviderRequestImageTokenEvidence {
  readonly source: ProviderImageTokenEstimateSource
  readonly confidence: ProviderImageTokenEstimateConfidence
}

export type ProviderRequestImageTokenEstimator = (
  image: Readonly<ProviderRequestImageTokenEstimateInput>,
) => Readonly<ProviderRequestImageTokenEstimate>

export interface ProviderRequestMessageSignature {
  index: number
  role: string
  hash: string
}

export interface ProviderRequestPromptTokenEstimate {
  /** Request-time estimate/preflight only; completed Provider usage remains authoritative. */
  kind: 'estimate'
  source: Exclude<ProviderInputTokenCountSource, 'provider_usage'>
  provenance: ProviderRequestPromptTokenProvenance
  /** Whether the total covers selected prompt components or the complete wire request. */
  coverage: 'provider_visible_components_only' | 'full_provider_visible_request'
  /** Provider-side serialization, hidden instructions, and transport framing are not observable. */
  providerManagedOverheadTokens: {
    kind: 'unavailable'
    reason: 'provider_internal_serialization_and_wrapping_not_observable'
  }
  /** Full-request estimate when supplied; otherwise the diagnostic component sum. */
  promptTokens: number
  /** Distinct local image-accounting evidence used by the component estimates. */
  imageTokenEvidence: ProviderRequestImageTokenEvidence[]
  /** Local non-overlapping estimates retained for request-shape diagnostics. */
  systemTokens: number
  messageTokens: number
  toolsTokens: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function countProviderToolCalls(
  protocol: ProviderRequestProtocol,
  messages: readonly unknown[],
) {
  if (protocol === 'openai-compatible') {
    return messages.reduce<number>((count, message) => (
      count + (isRecord(message) && Array.isArray(message.tool_calls)
        ? message.tool_calls.length
        : 0)
    ), 0)
  }
  if (protocol === 'openai-responses' || protocol === 'openai-codex-responses' || protocol === 'google-interactions') {
    return messages.reduce<number>((count, message) => (
      count + (isRecord(message) && (message.type === 'function_call' || message.type === 'custom_tool_call') ? 1 : 0)
    ), 0)
  }
  if (protocol === 'google-generate-content') {
    return messages.reduce<number>((count, message) => {
      if (!isRecord(message) || !Array.isArray(message.parts)) return count
      return count + message.parts.filter(
        (part) => isRecord(part) && isRecord(part.functionCall),
      ).length
    }, 0)
  }
  return messages.reduce<number>((count, message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return count
    return count + message.content.filter(
      (block) => isRecord(block) && block.type === 'tool_use',
    ).length
  }, 0)
}

function countHostedRequestItems(protocol: ProviderRequestProtocol, messages: readonly unknown[]): number {
  if (protocol === 'google-interactions') return messages.filter(s => isRecord(s) && s.type === 'google_search_call').length
  if (protocol === 'openai-responses' || protocol === 'openai-codex-responses') {
    return messages.filter((message) => isRecord(message) && message.type === 'web_search_call').length
  }
  if (protocol === 'anthropic-messages') {
    return messages.reduce<number>((count, message) => count + (isRecord(message) && Array.isArray(message.content)
      ? message.content.filter((block) => isRecord(block) && block.type === 'server_tool_use').length : 0), 0)
  }
  if (protocol === 'openai-compatible') {
    return messages.reduce<number>((count, message) => count + (isRecord(message) && Array.isArray(message.server_tool_calls)
      ? message.server_tool_calls.reduce<number>((stepCount, step) => stepCount + (isRecord(step) && Array.isArray(step.calls) ? step.calls.length : 0), 0)
      : 0), 0)
  }
  return 0
}

function countDeclaredHostedTools(protocol: ProviderRequestProtocol, tools: unknown): number {
  if (!Array.isArray(tools)) return 0
  return tools.filter((tool) => isRecord(tool) && (
    (typeof tool.type === 'string' && (
      (protocol === 'anthropic-messages' && tool.type.startsWith('web_search_'))
      || ((protocol === 'openai-responses' || protocol === 'openai-codex-responses') && tool.type === 'web_search')
      || ((protocol === 'openai-compatible' || protocol === 'openai-responses') && tool.type === 'deepseek_web_search')
      || (protocol === 'google-interactions' && tool.type === 'google_search')
    ))
    || (protocol === 'google-generate-content' && (isRecord(tool.googleSearch) || isRecord(tool.google_search)))
  )).length
}

function hasValues(value: unknown): boolean {
  return value !== undefined
    && value !== null
    && (!Array.isArray(value) || value.length > 0)
}

const deeplyFrozenWireObjects = new WeakSet<object>()
const frozenWireValueHashes = new WeakMap<object, string>()

function isDeeplyFrozenWireValue(value: unknown, visiting = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') return true
  if (deeplyFrozenWireObjects.has(value)) return true
  if (!Object.isFrozen(value) || visiting.has(value)) return false
  visiting.add(value)
  const childrenFrozen = Array.isArray(value)
    ? value.every((entry) => isDeeplyFrozenWireValue(entry, visiting))
    : Object.values(value).every((entry) => isDeeplyFrozenWireValue(entry, visiting))
  visiting.delete(value)
  if (childrenFrozen) deeplyFrozenWireObjects.add(value)
  return childrenFrozen
}

function hashProviderWireValue(value: unknown): string {
  const object = value !== null && typeof value === 'object' ? value : undefined
  const cached = object && frozenWireValueHashes.get(object)
  if (cached) return cached
  const hash = createHash('sha256')
  for (const chunk of providerWireJsonChunks(value)) hash.update(chunk)
  const result = `sha256:${hash.digest('hex')}`
  if (object && isDeeplyFrozenWireValue(object)) frozenWireValueHashes.set(object, result)
  return result
}

function summarizeWireMessages(messages: readonly unknown[]) {
  const hash = createHash('sha256').update('[')
  let chars = 2
  const signatures = messages.map((message, index) => {
    if (index) { hash.update(','); chars++ }
    const itemHash = createHash('sha256')
    for (const chunk of providerWireJsonChunks(message ?? null)) {
      hash.update(chunk)
      itemHash.update(chunk)
      chars += chunk.length
    }
    return { index, role: readProviderWireMessageRole(message), hash: `sha256:${itemHash.digest('hex')}` }
  })
  return { serializedMessageChars: chars, messagesHash: `sha256:${hash.update(']').digest('hex')}`, messageSignatures: signatures }
}

function readProviderWireMessageRole(message: unknown): string {
  if (!isRecord(message)) return 'unknown'
  for (const key of ['role', 'type']) {
    const value = message[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return 'unknown'
}

interface ProviderWireTokenProjection {
  readonly value: unknown
  readonly imageTokens: number
  readonly imageTokenEvidence: ProviderRequestImageTokenEvidence[]
}

const IMAGE_DATA_URL_PATTERN = new RegExp(
  `^data:(?:${RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.join('|')});base64,`,
  'iu',
)

function normalizeImageDetail(value: unknown): RuntimePromptImageDetail {
  return value === 'low' || value === 'high' || value === 'original'
    ? value
    : 'auto'
}

function normalizeGeminiMediaResolutionDetail(value: unknown): RuntimePromptImageDetail | undefined {
  if (!isRecord(value) || typeof value.level !== 'string') return undefined
  return geminiImageDetail(value.level)
}

function estimateProjectedImageTokens(
  estimator: ProviderRequestImageTokenEstimator | undefined,
  image: Readonly<ProviderRequestImageTokenEstimateInput>,
): ProviderRequestImageTokenEstimate {
  let estimate: Readonly<ProviderRequestImageTokenEstimate> | undefined
  try {
    estimate = estimator?.(image)
  } catch {
    estimate = undefined
  }
  return estimate
    && Number.isSafeInteger(estimate.tokens)
    && estimate.tokens >= 0
    && isProviderImageTokenEstimateSource(estimate.source)
    && isProviderImageTokenEstimateConfidence(estimate.confidence)
    ? {
        tokens: estimate.tokens,
        source: estimate.source,
        confidence: estimate.confidence,
      }
    : {
        tokens: RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
        source: 'generic_fallback',
        confidence: 'heuristic',
      }
}

function isProviderImageTokenEstimateSource(
  value: unknown,
): value is ProviderImageTokenEstimateSource {
  return value === 'provider_documented_rule'
    || value === 'provider_client_estimate'
    || value === 'generic_fallback'
}

function isProviderImageTokenEstimateConfidence(
  value: unknown,
): value is ProviderImageTokenEstimateConfidence {
  return value === 'upper_bound' || value === 'approximate' || value === 'heuristic'
}

function projectImageTokenEstimate(
  estimator: ProviderRequestImageTokenEstimator | undefined,
  image: Readonly<ProviderRequestImageTokenEstimateInput>,
  inlineData?: string,
): Pick<ProviderWireTokenProjection, 'imageTokens' | 'imageTokenEvidence'> {
  // Serialized or cloned blocks no longer carry the WeakMap entry. Recover
  // only the shape, keeping bytes out of the estimator and the manifest.
  const size = estimator && inlineData && !(image.width && image.height)
    ? inlineImageDimensions(inlineData)
    : undefined
  const estimate = estimateProjectedImageTokens(estimator, size ? { ...image, ...size } : image)
  return {
    imageTokens: estimate.tokens,
    imageTokenEvidence: [{
      source: estimate.source,
      confidence: estimate.confidence,
    }],
  }
}

// Keep the dimensions of the selected (possibly resized) candidate off the
// serialized request. Keys are wire occurrences, never retained image bytes.
const dimensions = new WeakMap<object, { width: number; height: number }>()
export function withWireImageDimensions<T extends object>(block: T, image: { width?: number; height?: number }): T {
  if (image.width && image.height) dimensions.set(block, { width: image.width, height: image.height })
  return block
}

function projectWireImage(
  value: unknown,
  imageTokenEstimator?: ProviderRequestImageTokenEstimator,
): ProviderWireTokenProjection | undefined {
  if (typeof value === 'string') {
    if (!IMAGE_DATA_URL_PATTERN.test(value)) {
      return undefined
    }
    const separator = value.indexOf(',')
    return {
      value: `${value.slice(0, separator + 1)}[image-bytes]`,
      ...projectImageTokenEstimate(imageTokenEstimator, { detail: 'auto' }, value.slice(separator + 1)),
    }
  }
  if (!isRecord(value)) return

  if (value.type === 'input_image' && typeof value.image_url === 'string') {
    const url = value.image_url
    const start = IMAGE_DATA_URL_PATTERN.exec(url)?.[0].length
    const projectedUrl = start ? `${url.slice(0, start)}[image-bytes]` : url
    return {
      value: { ...value, image_url: projectedUrl },
      ...projectImageTokenEstimate(imageTokenEstimator, {
        ...dimensions.get(value),
        detail: normalizeImageDetail(value.detail),
      }, start ? url.slice(start) : undefined),
    }
  }

  if (
    value.type === 'image_url'
    && isRecord(value.image_url)
    && typeof value.image_url.url === 'string'
  ) {
    const url = value.image_url.url
    const start = IMAGE_DATA_URL_PATTERN.exec(url)?.[0].length
    const projectedUrl = start ? `${url.slice(0, start)}[image-bytes]` : url
    return {
      value: {
        ...value,
        image_url: {
          ...value.image_url,
          url: projectedUrl,
        },
      },
      ...projectImageTokenEstimate(imageTokenEstimator, {
        ...dimensions.get(value),
        detail: normalizeImageDetail(value.image_url.detail),
      }, start ? url.slice(start) : undefined),
    }
  }

  if (
    value.type === 'image'
    && isRecord(value.source)
    && value.source.type === 'base64'
    && typeof value.source.data === 'string'
  ) {
    return {
      value: {
        ...value,
        source: { ...value.source, data: '[image-bytes]' },
      },
      ...projectImageTokenEstimate(imageTokenEstimator, {
        ...dimensions.get(value),
        detail: normalizeImageDetail(value.detail),
      }, value.source.data),
    }
  }
  if (value.type === 'image' && typeof value.mime_type === 'string' && (typeof value.uri === 'string' || typeof value.data === 'string')) {
    return { value: typeof value.data === 'string' ? { ...value, data: '[image-bytes]' } : value,
      ...projectImageTokenEstimate(imageTokenEstimator, { ...dimensions.get(value),
        detail: geminiImageDetail(value.resolution) ?? 'auto' },
      typeof value.data === 'string' ? value.data : undefined) }
  }
  if (
    value.type === 'image'
    && typeof value.data === 'string'
    && typeof value.mimeType === 'string'
  ) {
    return {
      value: { ...value, data: '[image-bytes]' },
      ...projectImageTokenEstimate(imageTokenEstimator, {
        ...dimensions.get(value),
        detail: normalizeImageDetail(value.detail),
      }, value.data),
    }
  }
  if (
    isRecord(value.fileData) && typeof value.fileData.fileUri === 'string'
    && typeof value.fileData.mimeType === 'string' && value.fileData.mimeType.startsWith('image/')
  ) {
    return { value, ...projectImageTokenEstimate(imageTokenEstimator, {
      detail: normalizeGeminiMediaResolutionDetail(value.mediaResolution) ?? normalizeImageDetail(value.detail),
    }) }
  }
  if (
    isRecord(value.inlineData)
    && typeof value.inlineData.data === 'string'
    && typeof value.inlineData.mimeType === 'string'
  ) {
    const isImage = value.inlineData.mimeType.startsWith('image/')
    return {
      value: {
        ...value,
        inlineData: { ...value.inlineData, data: isImage ? '[image-bytes]' : '[binary-bytes]' },
      },
      ...(isImage
        ? projectImageTokenEstimate(imageTokenEstimator, {
            ...dimensions.get(value),
            detail: normalizeGeminiMediaResolutionDetail(value.mediaResolution) ?? normalizeImageDetail(value.detail),
          }, value.inlineData.data)
        : { imageTokens: 0, imageTokenEvidence: [] }),
    }
  }

}

// Account for delimiters and escaped keys in place. Only an individual media
// block gets a replacement value, so estimating does not clone the request tree.
function estimatePromptComponents(input: Pick<ManifestInput, 'messages' | 'system' | 'tools' | 'imageTokenEstimator' | 'audioSeconds'>,
  family: TextTokenFamily, outputSchema?: unknown) {
  const imageTokenEvidence: ProviderRequestImageTokenEvidence[] = []
  const unit = family === 'codex' ? 'utf8' : 'utf16'
  let unpricedMedia = false
  const structured = (value: unknown) => {
    let media = 0
    const size = providerWireJsonSize(value, unit, entry => {
      const image = projectWireImage(entry, input.imageTokenEstimator)
      if (!image) return undefined
      media += image.imageTokens
      imageTokenEvidence.push(...image.imageTokenEvidence)
      return providerWireJsonSize(image.value, unit)
    })
    return estimateModelJsonSize(size, family) + media
  }
  const text = (value: string) => estimateModelTextTokens(value, family)
  const content = (value: unknown): number => {
    if (typeof value === 'string') return IMAGE_DATA_URL_PATTERN.test(value) ? structured(value) : text(value)
    if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + content(item), 0)
    if (!isRecord(value)) return value == null ? 0 : structured(value)
    if (typeof value.text === 'string') return text(value.text)
    if (family === 'codex' && input.audioSeconds !== undefined) {
      if (value.type === 'input_audio') return 0
      if (value.type === 'video_read_call_output' && isRecord(value.output)) {
        const { audio: _audio, ...frames } = value.output
        return structured({ ...value, output: frames })
      }
    }
    if (family === 'gemini' && isRecord(value.functionResponse)) {
      const response = value.functionResponse
      const payload = response.response
      const nameLength = typeof response.name === 'string' ? response.name.length : 0
      const payloadLength = typeof payload === 'string' ? payload.length : payload == null ? 0 : providerWireJsonSize(payload, 'utf16')
      return Math.floor((nameLength + payloadLength) / 4) + content(response.parts)
    }
    if (value.type === 'tool_result') return content(value.content)
    if (value.type === 'tool_use') return text(String(value.name ?? '')) + structured(value.input ?? {})
    if (value.type === 'thinking' && typeof value.thinking === 'string') return text(value.thinking)
    if (value.type === 'redacted_thinking' && typeof value.data === 'string') return text(value.data)
    if (family === 'codex' && value.type === 'reasoning') {
      const length = typeof value.encrypted_content === 'string' ? value.encrypted_content.length : 0
      return Math.ceil(Math.max(0, Math.floor(length * 3 / 4) - 650) / 4)
    }
    const media = value.inlineData ?? value.fileData ?? (value.type === 'document' ? value.source : undefined)
    const mime = isRecord(media) ? media.mimeType ?? media.media_type : value.mime_type
    const pdf = estimateModelPdfTokens(mime, family)
    if (pdf !== undefined) return pdf
    if (family === 'gemini' && typeof mime === 'string' && !mime.startsWith('image/')) {
      // File bytes, upload handles and URL lengths do not reveal the model's media token count.
      unpricedMedia = true
      return 0
    }
    if (family === 'gemini' && value.type === 'function_result') {
      const result = value.result
      const name = typeof value.name === 'string' ? value.name : ''
      return Array.isArray(result) ? text(name) + content(result)
        : Math.floor((name.length + (result === undefined ? 0 : providerWireJsonSize(result, 'utf16'))) / 4)
    }
    if (value.type === 'function_call' && typeof value.arguments === 'string') {
      return text(String(value.name ?? '') + String(value.namespace ?? 'functions') + value.arguments)
    }
    if (value.type === 'function_call_output') return text(String(value.call_id ?? '')) + content(value.output)
    if (value.role === 'tool') return text(String(value.tool_call_id ?? '')) + content(value.content)
    if (Array.isArray(value.parts) || ((typeof value.role === 'string'
      || value.type === 'user_input' || value.type === 'model_output') && 'content' in value)) {
      return content(value.parts ?? value.content)
        + (value.tool_calls ? structured(value.tool_calls) : 0)
        + (value.server_tool_calls ? structured(value.server_tool_calls) : 0)
        + (typeof value.reasoning_content === 'string' ? text(value.reasoning_content) : 0)
    }
    return structured(value)
  }
  const split = splitEmbeddedSystemMessages(input.messages)
  const systemConfig = family === 'gemini' && hasValues(input.system) ? structured(input.system) : content(input.system)
  const systemTokens = systemConfig + content(split.system) + (outputSchema ? structured(outputSchema) : 0)
  // Context capacity uses ~10 tokens/s, distinct from the audio billing multiplier.
  const messageTokens = content(split.conversation) + Math.ceil((input.audioSeconds ?? 0) * 10)
  const toolsTokens = estimateProviderToolDefinitionTokens(input.tools, family)
  return { systemTokens, messageTokens, toolsTokens, unpricedMedia, imageTokenEvidence: distinctImageTokenEvidence(imageTokenEvidence) }
}

function requestOutputSchema(request: Readonly<Record<string, unknown>> | undefined, family: TextTokenFamily) {
  if (!request || family === 'gemini') return undefined
  const format = request.response_format ?? (isRecord(request.text) ? request.text.format : undefined)
    ?? (isRecord(request.output_config) ? request.output_config.format : undefined)
  return isRecord(format) ? format.schema ?? format.json_schema : undefined
}

export function approximateFullProviderRequestTokens(
  request: Readonly<Record<string, unknown>>,
  imageTokenEstimator?: ProviderRequestImageTokenEstimator,
  selectedModel?: string,
): ProviderRequestPromptTokenCount {
  const family = resolveTextTokenFamily(typeof request.model === 'string' ? request.model : selectedModel)
  const messages = request.messages ?? request.input ?? request.contents
  const projected = estimatePromptComponents({
    messages: Array.isArray(messages) ? messages : messages === undefined ? [] : [messages],
    system: request.system ?? request.instructions ?? request.systemInstruction ?? request.system_instruction,
    tools: request.tools, imageTokenEstimator,
  }, family, requestOutputSchema(request, family))
  return Object.freeze({
    source: localCountSource(family),
    promptTokens: projected.systemTokens + projected.messageTokens + projected.toolsTokens,
    provenance: resolveLocalPromptTokenProvenance(projected.imageTokenEvidence, family),
  })
}

function localCountSource(family: TextTokenFamily) {
  if (family === 'gemini') return 'gemini_local_estimate'
  return family === 'claude' ? 'claude_local_estimate' : 'utf8_approximation'
}

function distinctImageTokenEvidence(
  evidence: readonly ProviderRequestImageTokenEvidence[],
): ProviderRequestImageTokenEvidence[] {
  const seen = new Set<string>()
  return evidence.flatMap((entry) => {
    const identity = `${entry.source}:${entry.confidence}`
    if (seen.has(identity)) return []
    seen.add(identity)
    return [{ source: entry.source, confidence: entry.confidence }]
  })
}

function resolveLocalPromptTokenProvenance(
  evidence: readonly ProviderRequestImageTokenEvidence[],
  family: TextTokenFamily,
): ProviderRequestPromptTokenProvenance {
  if (family === 'gemini') return 'gemini_cli_estimate_v1'
  if (family === 'claude') return 'claude_code_estimate_v1'
  const sources = new Set(evidence.map((entry) => entry.source))
  if (sources.size !== 1) {
    return evidence.length > 0
      ? 'utf8_bytes_per_token_v1_provider_image_policy'
      : 'utf8_bytes_per_token_v1_images'
  }
  const source = evidence[0]!.source
  return source === 'provider_documented_rule'
    ? 'utf8_bytes_per_token_v1_provider_documented_image_rule'
    : source === 'provider_client_estimate'
      ? 'utf8_bytes_per_token_v1_provider_client_image_estimate'
      : 'utf8_bytes_per_token_v1_generic_image_fallback'
}

function splitEmbeddedSystemMessages(messages: readonly unknown[]) {
  const system: unknown[] = []
  const conversation: unknown[] = []
  for (const message of messages) {
    if (
      isRecord(message)
      && (message.role === 'system' || message.role === 'developer')
    ) {
      system.push(message)
    } else {
      conversation.push(message)
    }
  }
  return { system, conversation }
}

interface ManifestInput {
  protocol: ProviderRequestProtocol
  model?: string
  operation: string
  messages: readonly unknown[]
  /** Only for a verified delta: the complete protocol projection, including the retained prefix. */
  continuationHistory?: readonly unknown[]
  /** Provider wire system/instructions that are not already embedded in messages. */
  system?: unknown
  /** Exact Provider wire tool definitions. */
  tools?: unknown
  /** Final request body, observed only to retain cache-routing/options hashes. */
  wireRequest?: unknown
  /** Optional estimate over the exact final wire request. Component estimates remain local. */
  promptTokenCount?: Readonly<ProviderRequestPromptTokenCount>
  /** Actual decoded duration for native Responses audio, including video replay. */
  audioSeconds?: number
  /** Optional Provider/model-aware per-image planning policy. */
  imageTokenEstimator?: ProviderRequestImageTokenEstimator
}

export function buildProviderRequestManifest(input: ManifestInput): ProviderRequestManifest {
  return buildManifest(input, summarizeWireMessages(input.messages))
}

const cachedToolTokenEstimates = new BoundedLruMap<string, number>(128)
const cachedSystemTokenEstimates = new BoundedLruMap<string, number>(128)

function estimateSingleMessageComponent(
  message: unknown,
  input: Pick<ManifestInput, 'imageTokenEstimator' | 'audioSeconds'>,
  family: TextTokenFamily,
): { isSystem: boolean; tokens: number; unpricedMedia: boolean; evidence: ProviderRequestImageTokenEvidence[] } {
  const split = splitEmbeddedSystemMessages([message])
  const result = estimatePromptComponents({
    messages: [message],
    imageTokenEstimator: input.imageTokenEstimator,
    audioSeconds: input.audioSeconds,
  }, family)
  const isSystem = split.system.length > 0
  return {
    isSystem,
    tokens: isSystem ? result.systemTokens : result.messageTokens - Math.ceil((input.audioSeconds ?? 0) * 10),
    unpricedMedia: result.unpricedMedia,
    evidence: result.imageTokenEvidence,
  }
}

type MessageSummary = ReturnType<typeof summarizeWireMessages>
type PrefixTokenCache = {
  readonly scopeKey: string
  readonly isSystem: boolean
  readonly tokens: number
  readonly unpricedMedia: boolean
  readonly evidence: readonly ProviderRequestImageTokenEvidence[]
}
type PrefixState = {
  key: string
  hash: ReturnType<typeof createHash>
  chars: number
  signature: MessageSummary['messageSignatures'][number]
  tokenCache?: PrefixTokenCache
}

/** An exact SHA-256 state can be resumed at a matching wire prefix. Lengths and
 * ordered leaf positions bind each verified inline image to its serialized slot. */
export function createIncrementalProviderManifest(readImageKey: (node: object) => string | undefined) {
  let previous: PrefixState[] = []
  return async (input: ManifestInput, signal: AbortSignal): Promise<ProviderRequestManifest> => {
    const prior = previous
    const next: PrefixState[] = []
    const signatures: MessageSummary['messageSignatures'] = []
    let hash = createHash('sha256').update('[')
    let chars = 2
    let matching = true
    let sinceYield = 0
    const wireRequest = isRecord(input.wireRequest) ? input.wireRequest : undefined
    const modelName = input.model ?? (typeof wireRequest?.model === 'string' ? wireRequest.model : undefined)
    const family = resolveTextTokenFamily(modelName)
    const canReuseMessageTokens = !input.continuationHistory && !input.audioSeconds
    const scopeKey = canReuseMessageTokens ? `${family}\0${modelName ?? ''}\0${input.imageTokenEstimator ? '1' : '0'}` : ''
    let embeddedSystemTokens = 0
    let conversationTokens = 0
    let anyUnpricedMedia = false
    const allEvidence: ProviderRequestImageTokenEvidence[] = []
    let tokensValid = canReuseMessageTokens
    for (const [index, message] of input.messages.entries()) {
      const leaves: [number, string][] = []
      let skeletonUnits = 0
      let position = 0
      // Large unverified fields take the exact chunked path without retaining or joining them.
      const unavailable = Symbol()
      let key: string | undefined
      try {
        const skeleton = JSON.stringify(message ?? null, (_field, value: unknown) => {
          position++
          skeletonUnits += typeof value === 'string' ? value.length : 1
          if (skeletonUnits > 256 * 1024) throw unavailable
          const image = value !== null && typeof value === 'object' ? readImageKey(value) : undefined
          if (image) { leaves.push([position, image]); return null }
          return value
        })
        key = createHash('sha256').update(skeleton).update('\0').update(JSON.stringify(leaves)).digest('hex')
      } catch (error) { if (error !== unavailable) throw error }
      const cached = prior[index]
      if (matching && cached && key === cached.key) {
        next.push(cached)
        signatures.push(cached.signature)
        chars = cached.chars
        hash = cached.hash.copy()
        if (tokensValid) {
          let tc = cached.tokenCache
          if (!tc || tc.scopeKey !== scopeKey) {
            const est = estimateSingleMessageComponent(message, input, family)
            tc = { scopeKey, ...est }
            cached.tokenCache = tc
          }
          if (tc.isSystem) embeddedSystemTokens += tc.tokens
          else conversationTokens += tc.tokens
          anyUnpricedMedia ||= tc.unpricedMedia
          allEvidence.push(...tc.evidence)
        }
        continue
      }
      matching = false
      if (index) { hash.update(','); chars++ }
      const item = createHash('sha256')
      for (const chunk of providerWireJsonChunks(message ?? null)) {
        hash.update(chunk)
        item.update(chunk)
        chars += chunk.length
        sinceYield += chunk.length
        if (sinceYield >= 256 * 1024) {
          sinceYield = 0
          await yieldToMain()
          signal.throwIfAborted()
        }
      }
      const signature = { index, role: readProviderWireMessageRole(message), hash: `sha256:${item.digest('hex')}` }
      signatures.push(signature)
      let tokenCache: PrefixTokenCache | undefined
      if (tokensValid) {
        const est = estimateSingleMessageComponent(message, input, family)
        tokenCache = { scopeKey, ...est }
        if (est.isSystem) embeddedSystemTokens += est.tokens
        else conversationTokens += est.tokens
        anyUnpricedMedia ||= est.unpricedMedia
        allEvidence.push(...est.evidence)
      }
      if (key && next.length === index) next.push({ key, signature, chars, hash: hash.copy(), tokenCache })
    }
    previous = next
    return buildManifest(
      input,
      { messageSignatures: signatures, serializedMessageChars: chars, messagesHash: `sha256:${hash.update(']').digest('hex')}` },
      tokensValid ? { embeddedSystemTokens, conversationTokens, unpricedMedia: anyUnpricedMedia, imageTokenEvidence: distinctImageTokenEvidence(allEvidence) } : undefined,
    )
  }
}

const contentAndCacheKeyFields = new Set([
  'input', 'messages', 'contents', 'instructions', 'system', 'systemInstruction', 'system_instruction', 'tools', 'prompt_cache_key',
])

function wireOutputLimit(request: Record<string, unknown>) {
  const candidates = [
    request.max_tokens, request.max_completion_tokens, request.max_output_tokens,
    isRecord(request.generationConfig) ? request.generationConfig.maxOutputTokens : undefined,
    isRecord(request.generation_config) ? request.generation_config.max_output_tokens : undefined,
  ].filter(value => value !== undefined)
  const [value] = candidates
  return candidates.length === 1 && typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? { maxTokensSent: value } : {}
}

function wireCacheHashes(request: Record<string, unknown>, protocol: ProviderRequestProtocol) {
  const options: [string, unknown][] = []
  for (const [key, value] of Object.entries(request)) {
    if (value === undefined || contentAndCacheKeyFields.has(key)) continue
    // The changing comparison ID is observational. Keep mode, TTL and any other wire changes visible.
    if (protocol === 'openai-responses' && key === 'prompt_cache_options' && isRecord(value) && 'comparison_response_id' in value) {
      const { comparison_response_id: _comparison, ...cache } = value
      if (Object.keys(cache).length) options.push([key, cache])
    } else options.push([key, value])
  }
  const hashes: Record<string, string> = {}
  const other: Array<[string, unknown]> = []
  for (const [key, value] of options) {
    const name = cacheDiagnosticWireOptionName(key)
    if (name === 'other') other.push([key, value])
    else hashes[name] = hashProviderWireValue(value)
  }
  if (other.length) hashes.other = hashProviderWireValue(Object.fromEntries(other))
  return {
    promptCacheKeyHash: hashProviderWireValue(request.prompt_cache_key),
    wireOptionsHash: hashProviderWireValue(Object.fromEntries(options)),
    wireOptionHashes: hashes,
  }
}

// Keep this projection in memory only. The stored accounting manifest remains hash-only.
const declarations = new WeakMap<ProviderRequestManifest, ProviderToolDeclarationSnapshot>()

export function readProviderToolDeclaration(manifest: ProviderRequestManifest) {
  return declarations.get(manifest)
}

function projectToolDeclaration(protocol: ProviderRequestProtocol, wireTools: unknown): ProviderToolDeclarationSnapshot {
  const tools: ProviderToolDeclarationSnapshot['tools'] = []
  const add = (name: unknown, type?: unknown) => {
    if (typeof name !== 'string' || !name.trim()) return
    const logicalName = type === 'video_read' ? 'media_read'
      : name === 'google_search' || name === 'deepseek_web_search' ? 'web_search' : resolveBuiltinToolLogicalName(name)
    tools.push({ name, ...(typeof type === 'string' && type ? { type } : {}), ...(logicalName !== name ? { logicalName } : {}) })
  }
  for (const tool of Array.isArray(wireTools) ? wireTools : []) {
    if (!isRecord(tool)) continue
    const functions = tool.functionDeclarations ?? tool.function_declarations
    if (Array.isArray(functions)) {
      for (const entry of functions) if (isRecord(entry)) add(entry.name, 'function')
    } else if (isRecord(tool.function)) add(tool.function.name, tool.type)
    else if (isRecord(tool.googleSearch) || isRecord(tool.google_search)) add('google_search', 'google_search')
    else add(tool.name ?? tool.type, tool.type)
  }
  return { protocol, tools }
}

function buildManifest(
  input: ManifestInput,
  messages: MessageSummary,
  incrementalTokens?: { embeddedSystemTokens: number; conversationTokens: number; unpricedMedia: boolean; imageTokenEvidence: ProviderRequestImageTokenEvidence[] },
): ProviderRequestManifest {
  const splitMessages = splitEmbeddedSystemMessages(input.messages)
  const systemComponents = hasValues(input.system)
    ? [...splitMessages.system, input.system]
    : splitMessages.system
  const systemHash = hashProviderWireValue(systemComponents)
  const toolsHash = hashProviderWireValue(input.tools)
  const wireRequest = isRecord(input.wireRequest) ? input.wireRequest : undefined
  const family = resolveTextTokenFamily(input.model ?? (typeof wireRequest?.model === 'string' ? wireRequest.model : undefined))
  const outputSchema = requestOutputSchema(wireRequest, family)
  const toolCacheKey = `${toolsHash}\0${family}`
  let cachedToolsTokens = cachedToolTokenEstimates.get(toolCacheKey)
  if (cachedToolsTokens === undefined) {
    cachedToolsTokens = estimateProviderToolDefinitionTokens(input.tools, family)
    cachedToolTokenEstimates.set(toolCacheKey, cachedToolsTokens)
  }
  let systemTokens: number
  let messageTokens: number
  let unpricedMedia: boolean
  let imageTokenEvidence: ProviderRequestImageTokenEvidence[]
  if (incrementalTokens) {
    const sysCacheKey = !splitMessages.system.length && !outputSchema && typeof input.system === 'string'
      ? `${systemHash}\0${family}` : undefined
    let baseSystemTokens = sysCacheKey ? cachedSystemTokenEstimates.get(sysCacheKey) : undefined
    if (baseSystemTokens === undefined) {
      const sysOnly = estimatePromptComponents({
        messages: [],
        system: input.system,
        imageTokenEstimator: input.imageTokenEstimator,
      }, family, outputSchema)
      baseSystemTokens = sysOnly.systemTokens
      if (sysCacheKey && !sysOnly.imageTokenEvidence.length) cachedSystemTokenEstimates.set(sysCacheKey, baseSystemTokens)
    }
    systemTokens = baseSystemTokens + incrementalTokens.embeddedSystemTokens
    messageTokens = incrementalTokens.conversationTokens + Math.ceil((input.audioSeconds ?? 0) * 10)
    unpricedMedia = incrementalTokens.unpricedMedia
    imageTokenEvidence = incrementalTokens.imageTokenEvidence
  } else {
    const est = estimatePromptComponents(
      { ...input, messages: input.continuationHistory ?? input.messages, tools: undefined }, family, outputSchema)
    systemTokens = est.systemTokens
    messageTokens = est.messageTokens
    unpricedMedia = est.unpricedMedia
    imageTokenEvidence = est.imageTokenEvidence
  }
  const toolsTokens = cachedToolsTokens
  const localPromptTokens = systemTokens + messageTokens + toolsTokens
  const suppliedPromptTokens = input.promptTokenCount?.promptTokens
  const hasValidSuppliedCount = Number.isSafeInteger(suppliedPromptTokens)
    && suppliedPromptTokens! >= 0
  const promptTokens = hasValidSuppliedCount ? suppliedPromptTokens! : localPromptTokens
  const countSource = hasValidSuppliedCount
    ? input.promptTokenCount!.source
    : localCountSource(family)
  const provenance = hasValidSuppliedCount
    ? input.promptTokenCount!.provenance
    : resolveLocalPromptTokenProvenance(imageTokenEvidence, family)
  const history = input.continuationHistory && summarizeWireMessages(input.continuationHistory)
  const manifest: ProviderRequestManifest = {
    protocol: input.protocol,
    operation: input.operation,
    messageCount: input.messages.length,
    ...messages,
    ...(history ? { continuationHistory: { messagesHash: history.messagesHash, messageSignatures: history.messageSignatures } } : {}),
    toolCallCount: countProviderToolCalls(input.protocol, input.messages),
    hostedItemCount: countHostedRequestItems(input.protocol, input.messages),
    declaredHostedToolCount: countDeclaredHostedTools(input.protocol, input.tools),
    systemHash,
    toolsHash,
    ...(wireRequest ? wireCacheHashes(wireRequest, input.protocol) : {}),
    ...(wireRequest ? wireOutputLimit(wireRequest) : {}),
    promptTokenEstimate: {
      kind: 'estimate',
      source: countSource,
      provenance,
      coverage: hasValidSuppliedCount || (wireRequest && !unpricedMedia)
        ? 'full_provider_visible_request'
        : 'provider_visible_components_only',
      providerManagedOverheadTokens: {
        kind: 'unavailable',
        reason: 'provider_internal_serialization_and_wrapping_not_observable',
      },
      promptTokens,
      imageTokenEvidence,
      systemTokens,
      messageTokens,
      toolsTokens,
    },
  }
  declarations.set(manifest, projectToolDeclaration(input.protocol, input.tools))
  return manifest
}

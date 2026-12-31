// SPDX-License-Identifier: MPL-2.0
import { isOfficialMimoRoute } from '@shared/providers/capabilities/xiaomi'
import { isOfficialMetaEndpoint, META_MEDIA } from '@shared/providers/capabilities/meta'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import { resolveBailianPromptCacheTtl } from '@shared/providers/capabilities/qwen'
import { createHash } from 'node:crypto'
import { supportsExplicitOpenAIPrefixCachingModel } from '@shared/providers/modelIdentity'
import { effectiveOpenAIChatCacheTtl, isLongOpenAIPromptCacheTtl, supportsOpenAICacheRetentionChoice } from '@shared/providers/openaiPromptCacheTtl'
import { isKimiPromptCacheTtl } from '@shared/providers/kimiPromptCacheTtl'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import type { ProviderConfig } from '../../ai/types'
import type { ResponsesPromptCacheBreakpoint } from './input-history'
import type { OpenAIResponsesInputItem, OpenAIResponsesRequestBody } from './types'
import { isOfficialOpenAIAPIRoute } from './model-policy'

const OPENAI_CODEX_PROMPT_CACHE_KEY_MAX_LENGTH = 64

// Ark affinity is shared across Chat and Responses, but parallel forks can share a
// Harness prefix. Use the actual session and wire model on the single direct endpoint.
// https://ark.volcengine.com/region:cn-beijing/docs/context-cache
export function arkPromptCacheKey(config: Readonly<ProviderConfig>, model: string, sessionId: string) {
  if (config.provider !== 'volcengine' || config.protocolAdapterId || config.oauthCredentials
    || !isOfficialArkEndpoint(config.baseUrl) || !sessionId.trim()) return undefined
  return createHash('sha256').update(JSON.stringify(['hbs:ark-affinity:v1', model, sessionId])).digest('hex')
}

// On Bailian, even mode "implicit" enables paid automatic writes. Only request
// the explicit breakpoints the user chose, and never infer a TTL on their behalf.
// https://help.aliyun.com/zh/model-studio/explicit-cache-qwen4
export function resolveQwenPromptCacheOptions(config: Readonly<ProviderConfig>, model: string) {
  const ttl = resolveBailianPromptCacheTtl(config, model)
  return ttl ? { mode: 'explicit', ttl } as const : undefined
}

function hasInputBreakpoint(input: OpenAIResponsesRequestBody['input']): boolean {
  return Array.isArray(input) && input.some(item =>
    'content' in item && Array.isArray(item.content)
      && item.content.some(part => 'prompt_cache_breakpoint' in part && part.prompt_cache_breakpoint?.mode === 'explicit'))
}

function isOpenAICodexSubscriptionRoute(config: Readonly<Pick<ProviderConfig, 'provider'>>): boolean {
  return config.provider.trim().toLowerCase() === 'openai-codex'
}

function usesAPIKey(config: Readonly<ProviderConfig>): boolean {
  return !config.oauthCredentials && !config.authToken && !config.keyless && !config.protocolAdapterId
}

export function resolveOpenAIChatCacheTtl(config: Readonly<ProviderConfig>, model: string) {
  if (config.protocolAdapterId || !isOfficialOpenAIAPIRoute(config) || !supportsExplicitOpenAIPrefixCachingModel(model)) return
  if (usesAPIKey(config)) return effectiveOpenAIChatCacheTtl(config)
  // Other credential types keep the original Chat projection.
  return !config.oauthCredentials && isLongOpenAIPromptCacheTtl(config.openaiPromptCacheTtl) ? '12h_prefix' : '30m'
}

/** Omission preserves the organization's retention policy on earlier models. */
export function openAICacheRetentionParameters(config: Readonly<ProviderConfig>, model: string) {
  if (config.provider === 'meta_muse' && usesAPIKey(config) && isOfficialMetaEndpoint(config.baseUrl)
    && !META_MEDIA.some(item => item.id === model)) {
    const retention = config.metaPromptCacheRetention
    return retention === 'in_memory' || retention === '24h' ? { prompt_cache_retention: retention } : undefined
  }
  const retention = config.openaiPromptCacheRetention
  if ((retention === 'in_memory' || retention === '24h') && usesAPIKey(config)
    && isOfficialOpenAIAPIRoute(config) && supportsOpenAICacheRetentionChoice(model)) {
    return { prompt_cache_retention: retention }
  }
}

export function resolveOpenAIResponsesExplicitBreakpoint(
  config: Readonly<ProviderConfig>,
  model: string,
): ResponsesPromptCacheBreakpoint | undefined {
  if (!isOfficialOpenAIAPIRoute(config) || !supportsExplicitOpenAIPrefixCachingModel(model)) {
    return undefined
  }
  if (config.openaiPromptCacheTtl === 'off' && usesAPIKey(config)) return undefined
  return config.openaiPromptCacheTtl === '12h_prefix' && !config.oauthCredentials
    ? Object.freeze({ mode: 'explicit' as const, ttl: '12h' as const })
    : Object.freeze({ mode: 'explicit' as const })
}

export function resolveOpenAISystemCacheBoundary(
  rawSystemPrompt: string | undefined,
  systemPromptCachePrefixLength: number | undefined,
  projectedSystemText: string | undefined,
): Readonly<{
  prefixLength: number | undefined
  hasDynamicSystemSuffix: boolean
}> {
  const systemPrompt = rawSystemPrompt ?? ''
  const prefixLength = systemPromptCachePrefixLength === undefined
    ? undefined
    : Math.max(0, Math.min(systemPrompt.trim().length,
      systemPromptCachePrefixLength - (systemPrompt.length - systemPrompt.trimStart().length)))
  const hasDynamicSystemSuffix = Boolean(projectedSystemText)
    && prefixLength !== undefined
    && prefixLength < projectedSystemText!.length
  return Object.freeze({ prefixLength, hasDynamicSystemSuffix })
}

export function resolveOpenAISharedPrefixCacheBreakpoint(
  breakpoint: ResponsesPromptCacheBreakpoint | undefined,
  hasDynamicSystemSuffix: boolean,
): ResponsesPromptCacheBreakpoint | undefined {
  if (!breakpoint) return undefined
  // An OpenAI prompt_cache_breakpoint covers the entire prefix from index 0 up
  // to that block. When a dynamic system suffix sits between the stable system
  // instructions and sharedSessionPrefix, placing a 12h breakpoint after that
  // suffix would bill the mutable suffix at the 12h write rate whenever it
  // changes. Keep the first 12h breakpoint on the stable prefix and skip the
  // trailing 12h breakpoint across both Responses and Chat Completions.
  if (breakpoint.ttl === '12h' && hasDynamicSystemSuffix) {
    return undefined
  }
  return breakpoint
}

function clampCodexPromptCacheKey(key: string | null | undefined): string | undefined {
  if (typeof key !== 'string') return undefined
  const chars = Array.from(key)
  return chars.length <= OPENAI_CODEX_PROMPT_CACHE_KEY_MAX_LENGTH
    ? key
    : chars.slice(0, OPENAI_CODEX_PROMPT_CACHE_KEY_MAX_LENGTH).join('')
}

function hasExplicitBreakpoint(part: unknown): part is { prompt_cache_breakpoint: unknown } {
  return part !== null && typeof part === 'object' && 'prompt_cache_breakpoint' in part
}

/** Return a replacement only for marked content blocks. Keep unmodified history
 * by identity and never walk user-supplied text, tool arguments or schemas. */
export function unmarkedOpenAIContent(parts: unknown): unknown[] | undefined {
  if (!Array.isArray(parts) || !parts.some(hasExplicitBreakpoint)) return
  return parts.map((part: unknown) => {
    if (!hasExplicitBreakpoint(part)) return part
    const { prompt_cache_breakpoint: _marker, ...content } = part
    return content
  })
}

function withoutExplicitBreakpoints(item: OpenAIResponsesInputItem): OpenAIResponsesInputItem {
  const parts = 'role' in item && 'content' in item ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined
  const unmarked = unmarkedOpenAIContent(parts)
  return unmarked ? { ...item, ['role' in item ? 'content' : 'output']: unmarked } : item
}

/**
 * Applies OpenAI Responses prompt-caching placement contracts:
 * - Official OpenAI API: explicit prefix breakpoints on GPT-5.6+ developer
 *   instructions and public-prefix cache keys on earlier models. Supports both
 *   full-request `12h` (`prompt_cache_options.ttl: '12h'`) and prefix-only
 *   `12h_prefix` (explicit prefix breakpoints `ttl: '12h'`, implicit tail `30m`).
 * - ChatGPT Codex subscription: GPT-5.6+ models never cache top-level
 *   `instructions`, so instructions lead `input` as a plain `developer` item
 *   while retaining the session-scoped `prompt_cache_key`.
 */
export function applyOpenAIResponsesPromptCachePolicy(
  config: Readonly<ProviderConfig>,
  request: OpenAIResponsesRequestBody,
  instructionsCachePrefixLength?: number,
  separateSystemPromptCacheBlocks = false,
): OpenAIResponsesRequestBody {
  const instructions = request.instructions ?? ''
  if (isOpenAICodexSubscriptionRoute(config)) {
    const { instructions: _instructions, prompt_cache_key: rawCacheKey, ...parameters } = request
    const promptCacheKey = clampCodexPromptCacheKey(rawCacheKey)
    const base = {
      ...parameters,
      ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }),
    }
    if (!supportsExplicitOpenAIPrefixCachingModel(request.model ?? '')) {
      return { ...base, ...(request.instructions !== undefined ? { instructions: request.instructions } : {}) }
    }
    if (!instructions || !Array.isArray(parameters.input)) {
      return { ...base, ...(instructions ? { instructions } : {}) }
    }
    // A stage's permissions may change while its policy/persona stays identical. Preserve both
    // developer roles and all text, and give the unchanged prefix its own cacheable input item.
    const boundary = instructionsCachePrefixLength ?? instructions.length
    const blocks = separateSystemPromptCacheBlocks && boundary > 0 && boundary < instructions.length
      ? [instructions.slice(0, boundary), instructions.slice(boundary)]
      : [instructions]
    return {
      ...base,
      input: [...blocks.map(text => ({
        role: 'developer' as const, content: [{ type: 'input_text' as const, text }],
      })), ...parameters.input],
    }
  }
  if (!config.protocolAdapterId && !config.oauthCredentials) {
    if (isOfficialMimoRoute(config)) {
      // MiMo accepts stateless history only and rejects undocumented Responses fields.
      const { prompt_cache_key: _key, store: _store, ...parameters } = request
      return parameters
    }
    if (config.provider === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(config.baseUrl)) {
      const { prompt_cache_key: _key, ...parameters } = request
      return parameters
    }
  }
  if (config.provider === 'meta_muse') {
    const retention = openAICacheRetentionParameters(config, request.model ?? '')
    return retention ? { ...request, ...retention } : request
  }
  if ((config.provider === 'moonshotai' || config.provider === 'volcengine') && !config.oauthCredentials
    && resolveCompatibleModelPolicy(config, request.model ?? '').kimiImplicitCache) {
    if ('prompt_cache_options' in request) return request
    // Kimi uses implicit prefix matching with a stable session key. Its two
    // write lifetimes are independent of OpenAI's explicit breakpoints.
    const extensions: Record<string, unknown> = isKimiPromptCacheTtl(config.kimiPromptCacheTtl)
      ? { prompt_cache_options: { mode: 'implicit', ttl: config.kimiPromptCacheTtl } } : {}
    return { ...request, ...extensions }
  }
  const qwenCache = resolveQwenPromptCacheOptions(config, request.model ?? '')
  if (qwenCache && 'prompt_cache_options' in request) return request
  if (!qwenCache && !isOfficialOpenAIAPIRoute(config)) return request
  const prefixLength = instructionsCachePrefixLength ?? instructions.length
  const publicInstructions = instructions.slice(0, prefixLength)
  if (qwenCache && (!Array.isArray(request.input) || (!publicInstructions && !hasInputBreakpoint(request.input)))) return request

  // Earlier/unknown models keep their existing implicit-caching protocol, but
  // related independent sessions share a routing key derived only from the
  // reusable public prefix. Authentication still determines Provider isolation.
  if (!qwenCache && !supportsExplicitOpenAIPrefixCachingModel(request.model ?? '')) {
    return {
      ...request,
      ...openAICacheRetentionParameters(config, request.model ?? ''),
      prompt_cache_key: createHash('sha256').update(JSON.stringify({
        schema: 'hbs-public-prefix-v2',
        model: request.model,
        instructions: publicInstructions,
        tools: request.tools ?? [],
        parallelToolCalls: request.parallel_tool_calls,
        reasoningEffort: request.reasoning?.effort,
        format: request.text?.format,
        verbosity: request.text?.verbosity,
      })).digest('hex'),
    }
  }

  // The optional session key partitions accounting alongside developer breakpoints.
  const { instructions: _instructions, ...parameters } = request
  const prefixBreakpoint = resolveOpenAIResponsesExplicitBreakpoint(config, request.model ?? '')
    ?? (qwenCache ? Object.freeze({ mode: 'explicit' as const }) : undefined)
  // On supported models, explicit mode without any selected breakpoints
  // disables caching. Omitting the options would restore implicit writes.
  if (!prefixBreakpoint) {
    parameters.prompt_cache_options = { mode: 'explicit' }
    if (Array.isArray(parameters.input)) parameters.input = parameters.input.map(withoutExplicitBreakpoints)
  } else if (qwenCache) {
    // The OpenAI SDK types only describe OpenAI's own TTLs.
    Object.assign(parameters, { prompt_cache_options: qwenCache })
  } else if (config.openaiPromptCacheTtl === '12h' && !config.oauthCredentials) {
    parameters.prompt_cache_options = { ttl: '12h' }
  }
  if (!instructions || !Array.isArray(parameters.input)) return { ...parameters, ...(instructions ? { instructions } : {}) }
  const content = publicInstructions && prefixBreakpoint
    ? [{ type: 'input_text' as const, text: publicInstructions, prompt_cache_breakpoint: prefixBreakpoint },
      ...(prefixLength < instructions.length ? [{ type: 'input_text' as const, text: instructions.slice(prefixLength) }] : [])]
    : [{ type: 'input_text' as const, text: instructions }]
  return {
    ...parameters,
    input: [{
      role: qwenCache ? 'system' : 'developer',
      content,
    }, ...parameters.input],
  }
}

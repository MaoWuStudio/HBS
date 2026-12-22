// SPDX-License-Identifier: MPL-2.0
import { projectResponsesFunctionTool } from '@hongbaoshu/ai'
import type {
  CustomTool,
  FunctionTool,
  ResponseInputItem,
} from 'openai/resources/responses/responses'
import {
  defineProviderTool,
  validateProviderToolWireName,
  type ProviderToolDefinition,
  type ProviderToolTranscriptEntry,
} from '@shared/providers/providerToolProtocol'
import type {
  BuildOpenAIResponsesRequestOptions,
  OpenAIResponsesHistoryEntry,
  OpenAIResponsesRequestBody,
} from './types'
import { runtimePromptImageDataUrl } from '@shared/runtime/context/runtimePromptImage'
import { compatibleImageDetail } from '@shared/runtime/context/providerImagePolicy'
import { withWireImageDimensions } from '../protocol/provider-request-manifest'

export const OPENAI_RESPONSES_PATH = '/responses' as const

function requiredText(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`${label} must be a non-empty string.`)
  return normalized
}

function finiteNumber(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite.`)
  return value
}

function positiveInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`)
  }
  return value
}

function lowerProviderTranscriptEntry(
  entry: Readonly<ProviderToolTranscriptEntry>,
): ResponseInputItem[] {
  if (entry.kind === 'tool_result') {
    return [{
      type: 'function_call_output',
      call_id: requiredText(entry.callId, 'Provider tool result callId'),
      output: entry.images?.length
        ? [{
            type: 'input_text',
            text: entry.content,
          }, ...entry.images.map((image) => withWireImageDimensions({
            type: 'input_image' as const,
            image_url: runtimePromptImageDataUrl(image),
            detail: compatibleImageDetail(image.detail, false),
          }, image))]
        : entry.content,
    }]
  }

  const input: ResponseInputItem[] = []
  if (entry.content) {
    input.push({
      role: 'assistant',
      content: entry.content,
    })
  }
  for (const call of entry.toolCalls ?? []) {
    const nameIssue = validateProviderToolWireName(call.name)
    if (nameIssue) throw new Error(nameIssue.detail)
    input.push({
      type: 'function_call',
        ...(call.async === undefined ? {} : { async: call.async }),
      call_id: requiredText(call.id, 'Provider tool call id'),
      name: call.name,
      arguments: call.argumentsJson,
    })
  }
  return input
}

function lowerHistoryEntry(entry: Readonly<OpenAIResponsesHistoryEntry>): ResponseInputItem[] {
  if (entry.kind === 'responses_input') {
    if ('type' in entry.item && entry.item.type === 'compaction') {
      throw new Error(
        'Responses compaction items require a dedicated native compaction adapter.',
      )
    }
    return [entry.item]
  }
  if (entry.kind === 'provider_transcript') {
    return lowerProviderTranscriptEntry(entry.entry)
  }
  if (entry.role === 'assistant') {
    return entry.content
      ? [{ role: 'assistant', content: entry.content }]
      : []
  }
  const content = [
    ...(entry.content ? [{ type: 'input_text' as const, text: entry.content }] : []),
    ...(entry.images ?? []).map((image) => withWireImageDimensions({
      type: 'input_image' as const,
      image_url: runtimePromptImageDataUrl(image),
      detail: compatibleImageDetail(image.detail, false),
    }, image)),
  ]
  return [{
    role: entry.role,
    content,
  } as ResponseInputItem]
}

function lowerToolDefinition(
  definition: Readonly<ProviderToolDefinition>,
  customTools?: Readonly<Record<string, Readonly<CustomTool>>>,
): FunctionTool | CustomTool {
  const tool = defineProviderTool(definition)
  const custom = customTools && Object.hasOwn(customTools, tool.name) ? customTools[tool.name] : undefined
  if (custom) {
    if (custom.type !== 'custom' || custom.name !== tool.name) {
      throw new Error(`Custom tool override for "${tool.name}" must declare type "custom" and matching name.`)
    }
    return {
      ...custom,
      ...(custom.async === undefined && tool.async !== undefined ? { async: tool.async } : {}),
    }
  }
  return projectResponsesFunctionTool(tool)
}

export function buildOpenAIResponsesRequest(
  options: Readonly<BuildOpenAIResponsesRequestOptions>,
): OpenAIResponsesRequestBody {
  const model = requiredText(options.model, 'Responses model')
  const promptCacheKey = requiredText(options.promptCacheKey, 'Responses prompt cache key')
  const maxOutputTokens = positiveInteger(options.maxOutputTokens, 'maxOutputTokens')
  const temperature = finiteNumber(options.temperature, 'temperature')
  const topP = finiteNumber(options.topP, 'topP')
  const input = options.history.flatMap(lowerHistoryEntry)
  const declaredTools = (options.tools ?? []).map((definition) => lowerToolDefinition(definition, options.customTools))
  // A forced local function cannot select hosted search. DeepSeek rejects
  // that combination with HTTP 400. Leave automatic discovery unchanged.
  const hostedTools = typeof options.toolChoice === 'object' && options.toolChoice.type === 'function'
    ? (options.hostedTools ?? []).filter(tool => tool.type !== 'deepseek_web_search')
    : options.hostedTools ?? []
  // The wire namespace is shared: the tool plan must have already excluded the
  // function/custom tool a hosted tool replaces. Failing here keeps that mistake loud
  // instead of letting the Provider reject the request as a duplicate.
  for (const [index, hosted] of hostedTools.entries()) {
    if (hostedTools.findIndex((candidate) => candidate.type === hosted.type) !== index) {
      throw new Error(`Hosted tool "${hosted.type}" is declared more than once.`)
    }
    if (declaredTools.some((tool) => tool.name === hosted.type)) {
      throw new Error(`Function tool "${hosted.type}" collides with the hosted tool of the same wire name.`)
    }
  }
  if (typeof options.toolChoice === 'object') {
    if (options.toolChoice.type === 'function') {
      const name = options.toolChoice.name
      if (!declaredTools.some((tool) => tool.type === 'function' && tool.name === name)) {
        throw new Error(`Forced function tool "${name}" is not declared in the final request.`)
      }
    } else if (options.toolChoice.type === 'custom') {
      const name = options.toolChoice.name
      if (!declaredTools.some((tool) => tool.type === 'custom' && tool.name === name)) {
        throw new Error(`Forced custom tool "${name}" is not declared in the final request.`)
      }
    }
  }
  const tools = declaredTools.length > 0 || hostedTools.length > 0
    ? [...declaredTools, ...hostedTools]
    : undefined
  const include = [
    ...(options.includeEncryptedReasoning ? ['reasoning.encrypted_content' as const] : []),
    ...(options.includeHostedToolSources ? ['web_search_call.action.sources' as const] : []),
  ]

  return {
    model,
    input,
    stream: true,
    store: false,
    ...(include.length > 0 ? { include } : {}),
    prompt_cache_key: promptCacheKey,
    ...(options.instructions?.trim() ? { instructions: options.instructions.trim() } : {}),
    ...(options.finalOutputJsonSchema
      ? {
          text: {
            format: {
              type: 'json_schema' as const,
              name: options.finalOutputJsonSchema.name,
              strict: options.finalOutputJsonSchema.strict,
              schema: options.finalOutputJsonSchema.schema,
            },
          },
        }
      : {}),
    // The OpenAI SDK serializes additional tool types, but its declarations
    // only list OpenAI's own discriminants. Keep the extension local to this boundary.
    ...(tools ? { tools: tools as OpenAIResponsesRequestBody['tools'] } : {}),
    ...(options.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {}),
    ...(options.parallelToolCalls !== undefined
      ? { parallel_tool_calls: options.parallelToolCalls }
      : {}),
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(options.reasoning?.effort || options.reasoning?.summary
      ? { reasoning: { ...options.reasoning } }
      : {}),
  }
}

export function appendOpenAIResponsesTranscript(
  history: readonly Readonly<OpenAIResponsesHistoryEntry>[],
  entries: readonly Readonly<ProviderToolTranscriptEntry>[],
): OpenAIResponsesHistoryEntry[] {
  return [
    ...history,
    ...entries.map((entry): OpenAIResponsesHistoryEntry => ({
      kind: 'provider_transcript',
      entry,
    })),
  ]
}

export function resolveOpenAIResponsesEndpoint(baseUrl: string): string {
  const normalized = requiredText(baseUrl, 'Responses base URL')
  const withTrailingSlash = normalized.endsWith('/') ? normalized : `${normalized}/`
  return new URL(OPENAI_RESPONSES_PATH.slice(1), withTrailingSlash).toString()
}

// SPDX-License-Identifier: MPL-2.0
import { toResponseInputItem } from 'openai/lib/responses/ResponseInputItems'
import type { ResponseInputItem } from 'openai/resources/responses/responses'
import { isJsonObject, serializeCanonicalJson, type HarnessModelMessage, type HarnessProviderContinuation, type HarnessToolCall, type JsonObject } from '@hongbaoshu/harness-core'
import { fingerprintProviderContinuationEndpoint, type ProviderContinuationScope } from '../protocol/provider-continuation'
import { resolveOpenAICodexResponsesBaseUrl } from '../openai-codex/openai-codex-model-runtime'
import { isModernOpenAIGptModel } from './model-policy'
import { APPLY_PATCH_TOOL_NAME, extractFreeformApplyPatchInput } from './apply-patch-tool'

export type ResponsesPromptCacheBreakpoint = Readonly<{
  readonly mode: 'explicit'
  readonly ttl?: '30m' | '12h'
}>

export type ResponsesUserInputPart =
  | Readonly<{ type: 'input_file'; filename: string; file_data: string }>
  | Readonly<{ type: 'input_text'; text: string; prompt_cache_breakpoint?: ResponsesPromptCacheBreakpoint }>
  | Readonly<{ type: 'input_image'; image_url: string; detail: 'auto' | 'low' | 'high' | 'original' }>

export function appendResponsesInputText(parts: ResponsesUserInputPart[], text: string): void {
  if (!text) return
  const last = parts.at(-1)
  if (last?.type === 'input_text') {
    parts[parts.length - 1] = Object.freeze({ type: 'input_text', text: last.text + text })
  } else {
    parts.push(Object.freeze({ type: 'input_text', text }))
  }
}

export function isOpenAIResponsesChannel(provider: string | undefined): boolean {
  return provider === 'openai' || provider === 'openai-codex'
}

/** Convert native output to the input dialect without changing the durable source item. */
export function responsesOutputAsInput(item: ResponseInputItem): ResponseInputItem | null {
  if (item.type === 'reasoning' && item.status && item.status !== 'completed') return null
  switch (item.type) {
    case 'message':
    case 'function_call':
    case 'additional_tools':
    case 'shell_call_output':
    case 'computer_call_output':
    case 'custom_tool_call_output':
      return toResponseInputItem(item)
    case 'custom_tool_call': {
      if ('status' in item && item.status && item.status !== 'completed') return null
      const { created_by: _createdBy, status: _status, ...input } = item as ResponseInputItem & {
        created_by?: unknown
        status?: unknown
      }
      return input as ResponseInputItem
    }
    default:
      // Preserve new provider item types while removing the output-only provenance field.
      if (!('created_by' in item)) return item
      const { created_by: _createdBy, ...input } = item
      return input as ResponseInputItem
  }
}

/** Only portable message text/phases and canonical calls may cross a Responses route boundary. */
function visibleOutput(continuation: HarnessProviderContinuation, sameLegacyRoute: boolean) {
  if (continuation.protocol === 'openai-responses') return continuation.data.outputItems
  if (continuation.provider !== 'openai-codex' || continuation.protocol !== 'openai-codex-responses'
    || !Array.isArray(continuation.data.content)) return undefined
  const output: JsonObject[] = []
  for (const block of continuation.data.content) {
    if (!isJsonObject(block)) return undefined
    if (block.type === 'thinking') {
      if (sameLegacyRoute && typeof block.thinkingSignature === 'string') {
        try {
          const item: unknown = JSON.parse(block.thinkingSignature)
          if (isJsonObject(item) && item.type === 'reasoning' && typeof item.id === 'string'
            && (!item.status || item.status === 'completed') && (item.summary === undefined || Array.isArray(item.summary))) {
            output.push({ ...item, summary: item.summary ?? [] })
          }
        } catch { /* Unsigned or unrecognized reasoning has no native replay item. */ }
      }
    } else if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
      const itemId = sameLegacyRoute ? block.id.split('|')[1] : undefined
      output.push({ type: 'function_call', call_id: block.id, name: block.name,
        ...(itemId ? { id: itemId } : {}), ...(sameLegacyRoute && isJsonObject(block.arguments) ? { arguments: serializeCanonicalJson(block.arguments) } : {}) })
    } else if (block.type === 'text' && typeof block.text === 'string') {
      let phase: string | undefined
      let id: string | undefined
      if (typeof block.textSignature === 'string') {
        if (!block.textSignature.startsWith('{')) id = block.textSignature
        else try {
          const signature: unknown = JSON.parse(block.textSignature)
          if (isJsonObject(signature) && (signature.v === undefined || signature.v === 1) && typeof signature.id === 'string') {
            id = signature.id
            if (signature.phase === 'commentary' || signature.phase === 'final_answer') phase = signature.phase
          }
        } catch { /* Older unstructured text signatures carry no phase. */ }
      }
      output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text }], ...(phase && { phase }), ...(sameLegacyRoute && id ? { id } : {}) })
    }
  }
  return output
}

export function portableResponsesHistory(
  message: Readonly<HarnessModelMessage>,
  visibleText: string,
  scope: Readonly<ProviderContinuationScope> | undefined,
  sourceCalls: ReadonlyMap<string, HarnessToolCall> | undefined,
  freeformApplyPatch = false,
): ResponseInputItem[] | undefined {
  const continuation = message.providerContinuation
  if (!scope || !isOpenAIResponsesChannel(scope.provider)
    || (!isModernOpenAIGptModel(scope.modelId) && scope.provider !== 'openai-codex')
    || !continuation || continuation.schemaVersion !== 1
    || !isOpenAIResponsesChannel(continuation.provider)) return undefined
  // Earlier versions fingerprinted the configured base, before appending /codex/responses.
  const base = resolveOpenAICodexResponsesBaseUrl(scope.endpoint)
  const sameLegacyRoute = scope.provider === 'openai-codex' && continuation.provider === scope.provider
    && continuation.protocol === 'openai-codex-responses' && continuation.modelId === scope.modelId
    && [base, base.replace(/\/codex$/u, ''), `${base}/responses`].some(endpoint =>
      fingerprintProviderContinuationEndpoint(endpoint) === continuation.data.endpointScope)
  const output = visibleOutput(continuation, sameLegacyRoute)
  if (!Array.isArray(output) || (!output.length && continuation.protocol !== 'openai-codex-responses')) return undefined
  const items: ResponseInputItem[] = []
  const text: string[] = []
  const seenCalls = new Set<string>()
  for (const item of output) {
    if (!isJsonObject(item) || typeof item.type !== 'string') return undefined
    if (sameLegacyRoute && item.type === 'reasoning') {
      items.push(item as unknown as ResponseInputItem)
    } else if (item.type === 'message') {
      if (item.role !== 'assistant' || !Array.isArray(item.content)) return undefined
      const chunks: string[] = []
      for (const part of item.content) {
        if (!isJsonObject(part)) return undefined
        if (part.type === 'output_text' && typeof part.text === 'string') chunks.push(part.text)
        else if (part.type === 'refusal' && typeof part.refusal === 'string') chunks.push(part.refusal)
        else return undefined
      }
      const content = chunks.join('')
      text.push(content)
      if (content && sameLegacyRoute && typeof item.id === 'string') {
        items.push({ type: 'message', id: item.id, role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: content, annotations: [] }],
          ...(item.phase === 'commentary' || item.phase === 'final_answer' ? { phase: item.phase } : {}) })
      } else if (content) items.push({ type: 'message', role: 'assistant', content,
        ...(item.phase === 'commentary' || item.phase === 'final_answer' ? { phase: item.phase } : {}) })
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const call = typeof item.call_id === 'string' ? sourceCalls?.get(item.call_id) : undefined
      if (!call || call.name !== item.name || seenCalls.has(call.id)) return undefined
      if (sameLegacyRoute && item.type === 'function_call' && item.arguments !== undefined && serializeCanonicalJson(call.arguments) !== item.arguments) return undefined
      const patchInput = call.name === APPLY_PATCH_TOOL_NAME
        ? extractFreeformApplyPatchInput(call.argumentsJson, call.arguments)
        : undefined
      if (item.type === 'custom_tool_call' && typeof item.input === 'string' && patchInput !== undefined && item.input !== patchInput) return undefined
      seenCalls.add(call.id)
      const useCustom = freeformApplyPatch && call.name === APPLY_PATCH_TOOL_NAME && patchInput !== undefined
        && (item.type === 'custom_tool_call' || !sameLegacyRoute)
      if (useCustom) {
        items.push({ type: 'custom_tool_call', call_id: call.id, name: call.name, input: patchInput,
          ...(sameLegacyRoute && typeof item.id === 'string' ? { id: item.id } : {}),
          ...(call.async === undefined ? {} : { async: call.async }) })
      } else {
        items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.argumentsJson,
          ...(sameLegacyRoute && typeof item.id === 'string' ? { id: item.id } : {}),
          ...(call.async === undefined ? {} : { async: call.async }) })
      }
    }
  }
  // Host edits take precedence. Provider-only history has no portable input items.
  return text.join('') === visibleText ? items : undefined
}

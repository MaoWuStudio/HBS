// SPDX-License-Identifier: MPL-2.0
import { createExternalContextCursor, partitionHarnessExternalContext } from '../protocol/external-context-placement'
import { projectAnthropicCitableWebResult } from './anthropic-citable-web-results'
import type Anthropic from '@anthropic-ai/sdk'
import {
  isJsonObject,
  type HarnessContentPart,
  type HarnessExternalContext,
  type HarnessModelMessage,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { runtimePromptImageBase64ByteLength } from '@shared/runtime/context/runtimePromptImage'
import { prepareAnthropicMessagesRequestHistory } from './anthropic-messages-request-history'
import { readProviderContinuation, type ProviderContinuationScope } from '../protocol/provider-continuation'
import { type ProviderReasoningReplay } from '../protocol/provider-reasoning-replay'
import {
  requiredIdentifier,
  integrationError,
  type AnthropicPortableContentBlockParam,
  type AnthropicContentBlockParam,
  type AnthropicMessageParam,
  projectHistoricalToolCall,
} from './harness-contract'

function reasoningUpdate(effort: string) {
  return { role: 'system' as const, content: [], output_config: { effort } }
}

const ANTHROPIC_BASE64_IMAGE_MEDIA_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

function projectImagePart(
  part: Extract<HarnessContentPart, { type: 'image' }>,
  path: string,
): Anthropic.Messages.ImageBlockParam {
  if (part.source.type === 'url') {
    const url = requiredIdentifier(part.source.url, `${path}.source.url`)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(url)
    } catch {
      integrationError(`${path}.source.url`, 'image URL is invalid.')
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
      integrationError(`${path}.source.url`, 'image URL must be credential-free HTTPS.')
    }
    return Object.freeze({
      type: 'image' as const,
      source: Object.freeze({ type: 'url' as const, url }),
    })
  }
  const mediaType = part.source.mediaType
  if (!ANTHROPIC_BASE64_IMAGE_MEDIA_TYPES.has(mediaType)) {
    integrationError(
      `${path}.source.mediaType`,
      'Anthropic accepts base64 JPEG, PNG, GIF, or WebP images only.',
    )
  }
  if (typeof part.source.data !== 'string' || !part.source.data) {
    integrationError(`${path}.source.data`, 'expected non-empty base64 image data.')
  }
  const data = part.source.data
  const imageBytes = runtimePromptImageBase64ByteLength(data)
  if (imageBytes === null) {
    integrationError(`${path}.source.data`, 'expected canonical padded base64 image data.')
  }
  // Per-image limits differ between the direct API and partner endpoints.
  // Let the selected endpoint enforce its current protocol, not a universal 5 MiB cap.
  return Object.freeze({
    type: 'image' as const,
    source: Object.freeze({
      type: 'base64' as const,
      media_type: mediaType as Anthropic.Messages.Base64ImageSource['media_type'],
      data,
    }),
  })
}

function projectPdfFilePart(
  part: Extract<HarnessContentPart, { type: 'file' }>,
): Anthropic.Messages.DocumentBlockParam | undefined {
  if (part.source.mediaType.trim().toLowerCase() !== 'application/pdf') return undefined
  const title = typeof part.name === 'string' && part.name.trim() ? part.name.trim() : undefined
  if (part.source.type === 'base64') {
    const data = part.source.data.trim()
    if (!data || runtimePromptImageBase64ByteLength(data) === null) return undefined
    return Object.freeze({
      type: 'document' as const,
      source: Object.freeze({
        type: 'base64' as const,
        media_type: 'application/pdf' as const,
        data,
      }),
      ...(title ? { title } : {}),
    })
  }
  if (part.source.type === 'url') {
    const url = part.source.url.trim()
    let parsedUrl: URL
    try { parsedUrl = new URL(url) } catch { return undefined }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) return undefined
    return Object.freeze({
      type: 'document' as const,
      source: Object.freeze({ type: 'url' as const, url }),
      ...(title ? { title } : {}),
    })
  }
  return undefined
}

function projectPortableContent(
  content: readonly HarnessContentPart[],
  path: string,
  allowPdfDocuments = true,
): AnthropicPortableContentBlockParam[] {
  if (!Array.isArray(content)) integrationError(path, 'expected an array of content parts.')
  return content.flatMap<AnthropicPortableContentBlockParam>((part, index) => {
    if (part.type === 'text') {
      if (typeof part.text !== 'string') {
        integrationError(`${path}[${index}].text`, 'expected a string.')
      }
      return part.text.trim().length > 0 ? [Object.freeze({ type: 'text' as const, text: part.text })] : []
    }
    if (part.type === 'image') return [projectImagePart(part, `${path}[${index}]`)]
    if (part.type === 'file') {
      const pdfDocument = allowPdfDocuments ? projectPdfFilePart(part) : undefined
      if (pdfDocument) return [pdfDocument]
      const label = part.name ? `${part.name} (${part.source.mediaType})` : part.source.mediaType
      return [Object.freeze({
        type: 'text' as const,
        text: `[HBS multimodal file (${label}) was inspected via native file slicing on another model route; use read with text/pdf_text/zip formats if needed on this route.]`,
      })]
    }
    return integrationError(`${path}[${index}].type`, 'unsupported content part.')
  })
}

function projectAssistantText(
  message: Readonly<HarnessModelMessage>,
  path: string,
): AnthropicContentBlockParam[] {
  return message.content.flatMap((part, index) => {
    if (part.type !== 'text') {
      integrationError(`${path}.content[${index}]`, 'assistant images are not replayable.')
    }
    if (typeof part.text !== 'string') {
      integrationError(`${path}.content[${index}].text`, 'expected a string.')
    }
    return part.text.trim().length > 0 ? [Object.freeze({ type: 'text' as const, text: part.text })] : []
  })
}

function projectToolResultContent(
  message: Readonly<HarnessModelMessage>,
  path: string,
  citeWebResults: boolean,
  allowPdfDocuments = true,
): NonNullable<Anthropic.Messages.ToolResultBlockParam['content']> {
  const citable = citeWebResults ? projectAnthropicCitableWebResult(message) : undefined
  if (citable) return citable
  const blocks = projectPortableContent(message.content, `${path}.content`, allowPdfDocuments)
  return blocks.length > 0 ? blocks : ''
}

function externalContextContent(
  contexts: readonly HarnessExternalContext[],
  allowPdfDocuments = true,
): AnthropicPortableContentBlockParam[] {
  const projected: AnthropicPortableContentBlockParam[] = []
  for (const [index, context] of contexts.entries()) {
    const identity = context.label ?? context.id ?? `context-${index + 1}`
    projected.push(Object.freeze({
      type: 'text' as const,
      text: `[Harness external context ${JSON.stringify(identity)}]\n`,
    }))
    projected.push(...projectPortableContent(
      context.content,
      `context[${index}].content`,
      allowPdfDocuments,
    ))
    projected.push(Object.freeze({
      type: 'text' as const,
      text: '\n[End Harness external context]\n',
    }))
  }
  return projected
}

export function projectSystemPrompt(
  request: Readonly<HarnessModelRequest>,
  maxExplicitCacheBlocks = 2,
  cacheControl: Anthropic.Messages.CacheControlEphemeral | null = { type: 'ephemeral' },
  preferStablePrefixSplit = false,
): Anthropic.Messages.TextBlockParam[] | undefined {
  const parts: string[] = []
  const initialSystem = request.systemPrompt?.trim()
  if (initialSystem) parts.push(initialSystem)
  let observedConversationMessage = false
  for (const [messageIndex, message] of request.messages.entries()) {
    if (message.role !== 'system') {
      observedConversationMessage = true
      continue
    }
    if (observedConversationMessage) {
      integrationError(
        `messages[${messageIndex}].role`,
        'system messages must precede the conversation transcript.',
      )
    }
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type !== 'text') {
        integrationError(
          `messages[${messageIndex}].content[${partIndex}]`,
          'system images are not supported by Anthropic Messages.',
        )
      }
      if (part.text.trim()) parts.push(part.text.trim())
    }
    if (message.toolCalls?.length || message.toolResult) {
      integrationError(`messages[${messageIndex}]`, 'system messages cannot carry tool protocol data.')
    }
  }
  if (parts.length === 0) return undefined
  const system = parts.join('\n\n')
  if (!cacheControl || maxExplicitCacheBlocks <= 0) return [{ type: 'text', text: system }]
  const removedStartLength = (request.systemPrompt?.length ?? 0)
    - (request.systemPrompt?.trimStart().length ?? 0)
  const prefixLength = request.systemPromptCachePrefixLength === undefined
    ? 0
    : Math.min(initialSystem?.length ?? 0, Math.max(0, request.systemPromptCachePrefixLength - removedStartLength))
  const canSplit = prefixLength > 0 && prefixLength < system.length
  if (maxExplicitCacheBlocks === 1 && preferStablePrefixSplit && canSplit) {
    // When sharedSessionPrefix already caches the full system + workspace prefix,
    // use the single system breakpoint on the stable prefix so dynamic suffix
    // changes (permissions, skills, isolated worktree root) still reuse it.
    return [
      { type: 'text', text: system.slice(0, prefixLength), cache_control: cacheControl },
      { type: 'text', text: system.slice(prefixLength) },
    ]
  }
  const contents = maxExplicitCacheBlocks >= 2 && canSplit
    ? [system.slice(0, prefixLength), system.slice(prefixLength)]
    : [system]
  // Keep the exact existing system text; only cache boundaries split the blocks.
  return contents.map(text => ({ type: 'text', text, cache_control: cacheControl }))
}

/** Async result placement and wire projection must agree on which assistant turns survive. */
function replayableNativeContent(content: unknown, path: string, omitCacheMarkers = false): AnthropicContentBlockParam[] | undefined {
  if (!Array.isArray(content) || content.some(part => !isJsonObject(part))) {
    integrationError(`${path}.providerContinuation`, 'expected native Anthropic content blocks.')
  }
  const filtered = (content as AnthropicContentBlockParam[]).filter(block =>
    (block.type !== 'thinking' || (typeof block.signature === 'string' && block.signature.length > 0))
    && (block.type !== 'text' || block.text.trim().length > 0))
  if (content.length && !filtered.length) return
  if (!omitCacheMarkers) return filtered
  return filtered.map(block => {
    if (!('cache_control' in block)) return block
    const { cache_control: _marker, ...content } = block
    return content
  })
}

/** Map final results back to their call and the first user block that can deliver them.
 * Core persists completions immediately, including while Claude is still sampling.
 * A response which saw a running call must precede that call's late result. */
function asyncResults(request: Readonly<HarnessModelRequest>, scope: ProviderContinuationScope | undefined, enabled: boolean) {
  const calls = new Map<string, { index: number; name: string; native: boolean; after: number; result?: HarnessModelMessage }>()
  const skip = new Set<number>()
  if (!request.messages.some(message => message.toolCalls?.some(call => call.async))) return { calls, skip }
  let assistant = -1
  for (const [index, message] of request.messages.entries()) {
    if (message.role === 'assistant') {
      // An empty end_turn is omitted from Messages. It cannot separate two results
      // for the same ID, so replace the running result in the preceding user block.
      const native = enabled && scope && calls.size ? readProviderContinuation(message, scope) : undefined
      if (!message.toolCalls?.length) {
        const content = native && replayableNativeContent(native.content, `messages[${index}]`)
        if (!(content?.length ?? message.content.some(part => part.type === 'text' && part.text.trim()))) continue
      }
      assistant = index
      const pending = native?.pendingAsyncIds
      if (Array.isArray(pending)) for (const id of pending) {
        const call = typeof id === 'string' && calls.get(id)
        if (call && call.native) call.after = index
      }
      for (const call of message.toolCalls ?? []) {
        if (!call.async || call.arguments === null) continue
        if (calls.has(call.id)) integrationError('messages', 'duplicate async tool call id.')
        const native = enabled && call.name !== 'wait_for_tools'
          && request.tools.some(tool => tool.name === call.name && tool.async === true)
        calls.set(call.id, { index, name: call.name, after: index, native })
      }
    } else if (message.role === 'tool' && message.toolResult) {
      const reference = message.toolResult
      const call = calls.get(reference.callId)
      if (!call) continue
      if (call.result || message.toolCalls?.length || reference.toolName !== call.name
        || reference.isError !== (reference.status !== 'completed')) integrationError('messages', 'invalid or duplicate async tool result.')
      call.result = message
      if (call.native) call.after = Math.max(call.after, assistant)
      skip.add(index)
    }
  }
  return { calls, skip }
}

export function projectHarnessModelRequestToAnthropicMessages(
  request: Readonly<HarnessModelRequest>,
  options?: {
    asyncTools?: boolean
    citeWebResults?: boolean
    allowPdfDocuments?: boolean
    continuationScope?: Readonly<ProviderContinuationScope>
    reasoningReplay?: ProviderReasoningReplay
    /** Null also removes previously supplied markers from native replay blocks. */
    cacheControl?: Anthropic.Messages.CacheControlEphemeral | null
  },
): AnthropicMessageParam[] {
  const allowPdfDocuments = options?.allowPdfDocuments !== false
  const partitionedContext = partitionHarnessExternalContext(request.context, request.messageTimeline, request)
  const rawSharedPrefixContext = externalContextContent(partitionedContext.sharedSessionPrefix, allowPdfDocuments)
  const sharedPrefixCacheControl = options?.cacheControl
  const sharedPrefixContext = sharedPrefixCacheControl && rawSharedPrefixContext.length > 0
    ? rawSharedPrefixContext.map((block, index) => (
        index === rawSharedPrefixContext.length - 1
          ? Object.freeze({ ...block, cache_control: sharedPrefixCacheControl })
          : block
      ))
    : rawSharedPrefixContext
  const instancePrefixContext = externalContextContent(partitionedContext.instanceSessionPrefix, allowPdfDocuments)
  const sessionPrefixContext = [...sharedPrefixContext, ...instancePrefixContext]
  const context = externalContextContent(partitionedContext.turnScoped, allowPdfDocuments)
  const projected: AnthropicMessageParam[] = sessionPrefixContext.length > 0
    ? [{ role: 'user', content: sessionPrefixContext }]
    : []
  const turnStartTargetIndex = request.turnStartMessageIndex
  let externalContextInsertionIndex: number | undefined
  let openServerTurnIndex: number | undefined
  let openServerToolContract: unknown
  const appendForkContext = createExternalContextCursor(partitionedContext.forkPrefix, entries => {
    const index = openServerTurnIndex ?? projected.length
    projected.splice(index, 0, { role: 'user', content: externalContextContent(entries, allowPdfDocuments) })
    if (externalContextInsertionIndex !== undefined && index <= externalContextInsertionIndex) externalContextInsertionIndex++
    if (openServerTurnIndex !== undefined) openServerTurnIndex++
  })

  const appendStepContext = createExternalContextCursor(partitionedContext.stepContext, entries => {
    projected.push({ role: 'user', content: externalContextContent(entries, allowPdfDocuments) })
  })
  const asyncHistory = asyncResults(request, options?.continuationScope, options?.asyncTools === true)
  const late = new Map<number, AnthropicContentBlockParam[]>()
  const resultBlock = (id: string, message: HarnessModelMessage, path: string): AnthropicContentBlockParam => {
    const content = projectToolResultContent(message, path, options?.citeWebResults === true, allowPdfDocuments)
    return {
      type: 'tool_result', tool_use_id: id,
      content: message.toolResult?.isError && content === '' ? 'Tool execution failed.' : content,
      ...(message.toolResult?.isError ? { is_error: true } : {}),
    }
  }
  let toolTransaction = 0
  for (let index = 0; index < request.messages.length; index += 1) {
    if (asyncHistory.skip.has(index)) continue
    appendForkContext(index)
    if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined && index >= turnStartTargetIndex) {
      externalContextInsertionIndex = projected.length
    }
    // A native pause must be resumed with its trailing server transaction intact.
    if (openServerTurnIndex === undefined) appendStepContext(index)
    const message = request.messages[index]!
    const path = `messages[${index}]`
    if (message.role === 'system') continue
    if (message.role === 'tool' || message.toolResult) {
      integrationError(path, 'tool result does not immediately follow its assistant transaction.')
    }
    if (message.role === 'user') {
      const effort = options?.reasoningReplay?.beforeMessages.get(index)
      if (effort) projected.push(reasoningUpdate(effort))
      openServerTurnIndex = undefined
      openServerToolContract = undefined
      if (message.toolCalls?.length) integrationError(path, 'user messages cannot carry tool calls.')
      const content = projectPortableContent(message.content, `${path}.content`, allowPdfDocuments)
      if (content.length === 0) integrationError(`${path}.content`, 'user message is empty.')
      projected.push({ role: 'user' as const, content })
      if (turnStartTargetIndex === undefined) {
        externalContextInsertionIndex = projected.length
      }
      continue
    }
    if (message.role !== 'assistant') integrationError(`${path}.role`, 'unsupported role.')

    const native = options?.continuationScope
      ? readProviderContinuation(message, options.continuationScope)
      : undefined
    const nativeContent = native && replayableNativeContent(native.content, path, options?.cacheControl === null)
    const calls = message.toolCalls ?? []
    const nativeResults = new Set(nativeContent?.flatMap((block) => block.type === 'web_search_tool_result' ? [block.tool_use_id] : []) ?? [])
    const continuesServerTurn = native?.stopReason === 'pause_turn'
      || (calls.length > 0 && nativeContent?.some((block) => block.type === 'server_tool_use' && !nativeResults.has(block.id)))
    if (continuesServerTurn) {
      openServerTurnIndex ??= projected.length
      openServerToolContract ??= native?.requestToolContract
    } else {
      openServerTurnIndex = undefined
      openServerToolContract = undefined
    }
    if (nativeContent) {
      const nativeCalls = nativeContent.filter((block) => block.type === 'tool_use')
      const validCalls = calls.filter((call) => call.arguments !== null)
      if (nativeCalls.length !== validCalls.length || nativeCalls.some((block, callIndex) => (
        block.id !== validCalls[callIndex]?.id || (block.name !== validCalls[callIndex]?.name
          && !(block.name === 'wait' && validCalls[callIndex]?.name === 'wait_for_tools'))
        || JSON.stringify(block.input) !== JSON.stringify(validCalls[callIndex]?.arguments)
      ))) integrationError(`${path}.providerContinuation`, 'native tool calls do not match canonical history.')
      for (const [callIndex, call] of calls.entries()) {
        if (call.arguments !== null) continue
        const evidence = projectHistoricalToolCall(call, toolTransaction, callIndex, path, true).block
        if (evidence.type !== 'text' || !nativeContent.some((block) => block.type === 'text' && block.text === evidence.text)) {
          integrationError(`${path}.providerContinuation`, 'invalid-argument evidence does not match canonical history.')
        }
      }
    }
    if (calls.length === 0) {
      const content = nativeContent ?? projectAssistantText(message, path)
      if (content.length === 0) {
        if (message.providerContinuation) continue
        integrationError(`${path}.content`, 'assistant message is empty.')
      }
      projected.push({ role: 'assistant' as const, content })
      const ready = late.get(index)
      if (ready) projected.push({ role: 'user', content: ready })
      continue
    }
    toolTransaction += 1
    const rawIds = new Set<string>()
    const projectedCalls = calls.map((call, callIndex) => {
      const result = projectHistoricalToolCall(
        call,
        toolTransaction,
        callIndex,
        `${path}.toolCalls[${callIndex}]`,
        nativeContent !== undefined,
      )
      if (rawIds.has(result.rawId)) {
        integrationError(`${path}.toolCalls[${callIndex}].id`, 'duplicate tool call id.')
      }
      rawIds.add(result.rawId)
      return result
    })
    const assistantContent = nativeContent?.map((block) => {
      const call = block.type === 'tool_use' ? projectedCalls.find((candidate) => candidate.rawId === block.id) : undefined
      return call?.block.type === 'text' ? call.block : block
    }) ?? [
      ...projectAssistantText(message, path),
      ...projectedCalls.map((call) => call.block),
    ]
    projected.push({
      role: 'assistant' as const,
      content: assistantContent,
    })

    const assistantIndex = index
    const pending = new Map(projectedCalls.map((call) => [call.rawId, call] as const))
    const resultByCallId = new Map<string, AnthropicContentBlockParam[]>()
    while (index + 1 < request.messages.length) {
      if (asyncHistory.skip.has(index + 1)) { index += 1; continue }
      const candidate = request.messages[index + 1]!
      if (candidate.role !== 'tool' || !candidate.toolResult) break
      index += 1
      const resultPath = `messages[${index}]`
      if (candidate.toolCalls?.length) {
        integrationError(resultPath, 'tool result messages cannot carry tool calls.')
      }
      const reference = candidate.toolResult
      const call = pending.get(reference.callId)
      if (!call) {
        integrationError(`${resultPath}.toolResult.callId`, 'orphan or duplicate tool result.')
      }
      if (reference.toolName !== call.name) {
        integrationError(`${resultPath}.toolResult.toolName`, 'tool result name does not match its call.')
      }
      if (reference.isError !== (reference.status !== 'completed')) {
        integrationError(`${resultPath}.toolResult.isError`, 'tool result error state is inconsistent.')
      }
      pending.delete(reference.callId)
      if (call.block.type === 'text') {
        if (reference.status !== 'failed' && reference.status !== 'cancelled' && reference.status !== 'indeterminate') {
          integrationError(resultPath, 'invalid arguments cannot have a successful result.')
        }
        resultByCallId.set(reference.callId, [
          { type: 'text', text: `[Recorded tool result: ${JSON.stringify({ callId: reference.callId, status: reference.status })}]` },
          ...projectPortableContent(candidate.content, `${resultPath}.content`, allowPdfDocuments),
        ])
        continue
      }
      resultByCallId.set(reference.callId, [resultBlock(call.wireId, candidate, resultPath)])
    }
    for (const [id, call] of pending) {
      const asyncCall = asyncHistory.calls.get(id)
      if (!asyncCall || asyncCall.index !== assistantIndex) continue
      if (asyncCall.result && asyncCall.after === assistantIndex) {
        resultByCallId.set(id, [resultBlock(call.wireId, asyncCall.result, path)])
      } else {
        if (!asyncCall.native) integrationError(path, 'a running tool requires its original declaration and wait support.')
        const running = { type: 'tool_result' as const, tool_use_id: call.wireId, status: 'running' as const, content: 'Tool is still running.' }
        resultByCallId.set(id, [running])
        if (asyncCall.result) {
          const ready = late.get(asyncCall.after) ?? []
          ready.push(resultBlock(call.wireId, asyncCall.result, path))
          late.set(asyncCall.after, ready)
        }
      }
      pending.delete(id)
    }
    if (pending.size > 0) {
      integrationError(path, 'assistant tool transaction is missing one or more results.')
    }
    const results = [
      ...projectedCalls.filter((call) => call.block.type === 'tool_use'),
      ...projectedCalls.filter((call) => call.block.type === 'text'),
    ].flatMap((call) => resultByCallId.get(call.rawId)!)
    const ready = late.get(assistantIndex)
    if (ready) {
      const firstText = results.findIndex(block => block.type !== 'tool_result')
      results.splice(firstText < 0 ? results.length : firstText, 0, ...ready)
    }
    projected.push({ role: 'user' as const, content: results })
  }
  if (openServerTurnIndex !== undefined) {
    if (!request.hostedTools?.some((tool) => tool.capability === 'web.search')) {
      integrationError('hostedTools', 'pending server search cannot continue after its declaration is removed.')
    }
    if (openServerToolContract !== undefined && JSON.stringify(openServerToolContract) !== JSON.stringify({
      hostedTools: request.hostedTools ?? [], hostTools: request.tools,
    })) {
      integrationError('hostedTools', 'pending server search requires the same authorized tool contract; start a new user turn after changing tools.')
    }
  }
  appendForkContext(Infinity)
  if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined) {
    externalContextInsertionIndex = projected.length
  }
  externalContextInsertionIndex ??= projected.length
  if (openServerTurnIndex === undefined) appendStepContext(request.messages.length)
  // Keep context before generated history, including a pending server-tool tail.
  if (context.length > 0) {
    const baseIndex = externalContextInsertionIndex ?? projected.length
    const index = openServerTurnIndex !== undefined
      ? Math.min(baseIndex, openServerTurnIndex)
      : baseIndex
    projected.splice(index, 0, { role: 'user', content: context })
    if (openServerTurnIndex !== undefined && index <= openServerTurnIndex) openServerTurnIndex += 1
  }
  const auxiliary: AnthropicPortableContentBlockParam[] = []
  if (request.trailingUserInstruction !== undefined) {
    if (
      typeof request.trailingUserInstruction !== 'string'
      || !request.trailingUserInstruction.trim()
    ) {
      integrationError('trailingUserInstruction', 'expected a non-empty string.')
    }
    auxiliary.push({ type: 'text', text: request.trailingUserInstruction })
  }
  if (openServerTurnIndex !== undefined && auxiliary.length > 0) {
    // Server continuation requires an unchanged assistant tail (pause_turn), or
    // a user tail containing only client tool_results (mixed calls). Keep fresh
    // context at user authority, including images, before that open transaction
    // without rewriting earlier user messages across historical assistant turns.
    const adjacentIndex = openServerTurnIndex - 1
    const adjacent = adjacentIndex >= 0 ? projected[adjacentIndex] : undefined
    if (
      adjacent?.role === 'user'
      && !(Array.isArray(adjacent.content)
        && (adjacent.content as AnthropicContentBlockParam[]).some((block) => block.type === 'tool_result'))
    ) {
      projected[adjacentIndex] = {
        role: 'user',
        content: [...(typeof adjacent.content === 'string' ? [{ type: 'text' as const, text: adjacent.content }] : adjacent.content), ...auxiliary],
      }
    } else projected.splice(openServerTurnIndex, 0, { role: 'user', content: auxiliary })
  } else {
    if (request.trailingUserInstruction !== undefined) {
      if (options?.reasoningReplay?.beforeSuffix) projected.push(reasoningUpdate(options.reasoningReplay.beforeSuffix))
      projected.push({ role: 'user', content: request.trailingUserInstruction })
    }
  }
  if (projected.length === 0) integrationError('messages', 'Anthropic request history is empty.')
  return prepareAnthropicMessagesRequestHistory(projected, options?.asyncTools)
}

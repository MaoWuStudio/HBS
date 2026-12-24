// SPDX-License-Identifier: MPL-2.0
import {
  assertHarnessRequestEnvelope,
  isDesktopObservationImage,
  projectHarnessSystemInstructionText,
  matchHarnessToolResult,
  projectHarnessToolCalls,
} from '../protocol/harness-model-primitives'
import { Buffer } from 'node:buffer'
import { createExternalContextCursor, partitionHarnessExternalContext } from '../protocol/external-context-placement'
import {
  type HarnessContentPart,
  type HarnessExternalContext,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import type { ProviderToolDefinition } from '@shared/providers/providerToolProtocol'
import { compatibleImageDetail, supportsHunyuanImageDetails, supportsLowToolImageDetail, usesUnifiedOpenAIImageBudget } from '@shared/runtime/context/providerImagePolicy'
import { isOfficialOpenAIAPIRoute } from '../openai-responses/model-policy'
import { parseRuntimePromptImage, runtimePromptImageDataUrl } from '@shared/runtime/context/runtimePromptImage'
import type { ProviderConfig } from '../../ai/types'
import {
  resolveOpenAIChatCacheTtl,
  resolveOpenAISharedPrefixCacheBreakpoint,
  resolveOpenAISystemCacheBoundary,
  resolveQwenPromptCacheOptions,
} from '../openai-responses/prompt-cache-policy'
import { createProviderImageSidecar, readInspectedImage, type ProviderImageSidecar } from '../assets/provider-image-sidecar'
import { projectOpenAICompatibleTools } from '@hongbaoshu/ai'
import { projectOpenAICompatibleContinuation, resolveOpenAICompatibleContinuationScope } from '../../../../shared/providers/openai-compatible/openai-compatible-continuation'
import { fingerprintProviderContinuationEndpoint } from '../protocol/provider-continuation'
import {
  projectOpenAICompatibleToolResultImageContent,
  type OpenAICompatibleFunctionTool,
  type OpenAICompatibleImageUrl,
  type OpenAICompatibleToolImageTranscriptMessage,
} from '../../../../shared/providers/openai-compatible/openai-compatible-tool-protocol'
import { projectDeepSeekHostedSearch, type DeepSeekHostedSearchToolWire } from './deepseek-hosted-search'
import {
  integrationError,
  requiredIdentifier,
  resolveOpenAICompatibleModel,
  usesNativeGPT6Chat,
  projectHistoricalToolCall,
} from './harness-contract'

export interface OpenAICompatibleHarnessModelProjection {
  readonly messages: readonly Readonly<Record<string, unknown>>[]
  readonly promptCacheOptions?: Readonly<{ mode: 'explicit'; ttl?: '5m' | '1h' }>
  readonly tools: readonly Readonly<OpenAICompatibleFunctionTool>[]
  readonly hostedTools: readonly Readonly<DeepSeekHostedSearchToolWire>[]
}

function textContent(
  content: readonly HarnessContentPart[],
  path: string,
): string {
  if (!Array.isArray(content)) integrationError(path, 'expected an array of content parts.')
  return content.map((part, index) => {
    if (part.type !== 'text') {
      integrationError(
        `${path}[${index}]`,
        'OpenAI-compatible raw HarnessModel image projection is not admitted yet.',
      )
    }
    if (typeof part.text !== 'string') {
      integrationError(`${path}[${index}].text`, 'expected a string.')
    }
    return part.text
  }).join('')
}

type OpenAICompatibleHarnessUserContentPart =
  OpenAICompatibleToolImageTranscriptMessage['content'][number]

interface OpenAICompatibleHarnessContentProjection {
  readonly text: string
  readonly imageUrls: readonly OpenAICompatibleImageUrl[]
  readonly wireContent: readonly OpenAICompatibleHarnessUserContentPart[]
}

function validateHarnessImageMetadata(
  part: Extract<HarnessContentPart, { type: 'image' }>,
  path: string,
): void {
  if (
    part.detail !== undefined
    && part.detail !== 'auto'
    && part.detail !== 'low'
    && part.detail !== 'high'
    && part.detail !== 'original'
  ) {
    integrationError(`${path}.detail`, 'image detail is invalid.')
  }
  if (part.name !== undefined && typeof part.name !== 'string') {
    integrationError(`${path}.name`, 'image name is invalid.')
  }
  if (
    part.width !== undefined
    && (!Number.isSafeInteger(part.width) || Number(part.width) <= 0)
  ) {
    integrationError(`${path}.width`, 'image width must be a positive safe integer.')
  }
  if (
    part.height !== undefined
    && (!Number.isSafeInteger(part.height) || Number(part.height) <= 0)
  ) {
    integrationError(`${path}.height`, 'image height must be a positive safe integer.')
  }
}

function admitHarnessImage(
  part: Extract<HarnessContentPart, { type: 'image' }>,
  path: string,
): string {
  if (!part.source || typeof part.source !== 'object' || Array.isArray(part.source)) {
    integrationError(`${path}.source`, 'expected an image source object.')
  }
  validateHarnessImageMetadata(part, path)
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
    if (
      part.source.mediaType !== undefined
      && (
        typeof part.source.mediaType !== 'string'
        || !part.source.mediaType
        || part.source.mediaType !== part.source.mediaType.trim()
      )
    ) {
      integrationError(`${path}.source.mediaType`, 'image media type is invalid.')
    }
    return url
  }
  if (part.source.type !== 'base64') {
    integrationError(`${path}.source.type`, 'unsupported image source type.')
  }
  const inspected = readInspectedImage(part)
  if (inspected) return runtimePromptImageDataUrl(inspected)
  const image = parseRuntimePromptImage({
    type: 'image',
    mediaType: part.source.mediaType,
    data: part.source.data,
    detail: part.detail ?? 'auto',
    ...(part.name === undefined ? {} : { name: part.name }),
    ...(part.width === undefined ? {} : { width: part.width }),
    ...(part.height === undefined ? {} : { height: part.height }),
  })
  if (!image) {
    integrationError(path, 'base64 image is not a valid bounded runtime image.')
  }
  const bytes = Buffer.from(image.data, 'base64')
  let sidecar: ProviderImageSidecar | undefined
  try {
    if (bytes.toString('base64') !== image.data) {
      integrationError(`${path}.source.data`, 'base64 image data is not canonical.')
    }
    sidecar = createProviderImageSidecar(bytes)
    if (
      sidecar.mediaType !== image.mediaType
      || (image.width !== undefined && image.width !== sidecar.width)
      || (image.height !== undefined && image.height !== sidecar.height)
    ) {
      integrationError(path, 'image identity does not match its bytes.')
    }
  } catch {
    if (!sidecar) bytes.fill(0)
    integrationError(path, 'base64 image bytes could not be validated safely.')
  } finally {
    sidecar?.dispose()
  }
  return runtimePromptImageDataUrl(image)
}

function appendWireText(
  wireContent: OpenAICompatibleHarnessUserContentPart[],
  text: string,
): void {
  if (!text) return
  const previous = wireContent.at(-1)
  if (previous?.type === 'text') {
    wireContent[wireContent.length - 1] = Object.freeze({
      type: 'text' as const,
      text: previous.text + text,
    })
    return
  }
  wireContent.push(Object.freeze({ type: 'text' as const, text }))
}

type ChatImageDetails = 'unified' | 'native' | 'compatible'

function projectProviderSafeContent(
  content: readonly HarnessContentPart[],
  path: string,
  imageDetails: ChatImageDetails,
  toolName?: string,
): Readonly<OpenAICompatibleHarnessContentProjection> {
  if (!Array.isArray(content)) integrationError(path, 'expected an array of content parts.')
  const textParts: string[] = []
  const imageUrls: OpenAICompatibleImageUrl[] = []
  const wireContent: OpenAICompatibleHarnessUserContentPart[] = []
  for (const [index, part] of content.entries()) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      integrationError(`${path}[${index}]`, 'expected a content part object.')
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string') {
        integrationError(`${path}[${index}].text`, 'expected a string.')
      }
      textParts.push(part.text)
      appendWireText(wireContent, part.text)
      continue
    }
    if (part.type === 'image') {
      const imageUrl = admitHarnessImage(part, `${path}[${index}]`)
      const original = imageDetails === 'unified' && part.detail !== 'low' && !isDesktopObservationImage(part, toolName)
      const wireDetail = original ? 'original'
        : !part.detail || part.detail === 'auto' ? undefined : compatibleImageDetail(part.detail, imageDetails !== 'compatible')
      const image = Object.freeze({ url: imageUrl, ...(wireDetail ? { detail: wireDetail } : {}) })
      imageUrls.push(image)
      wireContent.push(Object.freeze({ type: 'image_url' as const, image_url: image }))
      continue
    }
    if (part.type === 'file') {
      const label = part.name ? `${part.name} (${part.source.mediaType})` : part.source.mediaType
      const fallback = `[HBS multimodal file (${label}) was inspected via native file slicing on another model route; use read with text/pdf_text/zip formats if needed on this route.]`
      textParts.push(fallback)
      appendWireText(wireContent, fallback)
      continue
    }
    integrationError(`${path}[${index}].type`, 'unsupported content part.')
  }
  return Object.freeze({
    text: textParts.join(''),
    imageUrls: Object.freeze(imageUrls),
    wireContent: Object.freeze(wireContent),
  })
}

function projectUserMessageContent(
  content: readonly HarnessContentPart[],
  path: string,
  imageDetails: ChatImageDetails,
): string | readonly OpenAICompatibleHarnessUserContentPart[] {
  const projected = projectProviderSafeContent(content, path, imageDetails)
  if (!projected.text && projected.imageUrls.length === 0) {
    integrationError(path, 'user message is empty.')
  }
  return projected.imageUrls.length === 0 ? projected.text : projected.wireContent
}

function projectSystemPrompt(request: Readonly<HarnessModelRequest>): string | undefined {
  return projectHarnessSystemInstructionText(request, textContent, integrationError)
}

function projectToolResult(
  message: Readonly<HarnessModelMessage>,
  path: string,
  call: Readonly<{ id: string; name: string }>,
  imageDetails: ChatImageDetails,
  preserveLow: boolean,
): Readonly<{
  toolMessage: Readonly<Record<string, unknown>>
  imageContent: OpenAICompatibleToolImageTranscriptMessage['content']
}> {
  matchHarnessToolResult(message, path, () => call, integrationError)
  const content = projectProviderSafeContent(message.content, `${path}.content`, imageDetails, call.name)
  return Object.freeze({
    toolMessage: Object.freeze({
      role: 'tool' as const,
      tool_call_id: call.id,
      content: content.text,
    }),
    imageContent: projectOpenAICompatibleToolResultImageContent(
      call.id,
      imageDetails !== 'compatible' ? content.imageUrls : content.imageUrls.map(image =>
        preserveLow && image.detail === 'low' ? image : image.url),
    ),
  })
}

function externalContextContent(
  contexts: readonly HarnessExternalContext[],
  imageDetails: ChatImageDetails,
): string | readonly OpenAICompatibleHarnessUserContentPart[] | undefined {
  if (!Array.isArray(contexts)) integrationError('context', 'expected an array.')
  if (contexts.length === 0) return undefined
  const textParts: string[] = []
  const wireContent: OpenAICompatibleHarnessUserContentPart[] = []
  let observedImage = false
  for (const [index, context] of contexts.entries()) {
    if (!context || typeof context !== 'object') {
      integrationError(`context[${index}]`, 'expected an object.')
    }
    if (context.id !== undefined && typeof context.id !== 'string') {
      integrationError(`context[${index}].id`, 'expected a string.')
    }
    if (context.label !== undefined && typeof context.label !== 'string') {
      integrationError(`context[${index}].label`, 'expected a string.')
    }
    const identity = context.label ?? context.id ?? `context-${index + 1}`
    const prefix = `[Harness external context ${JSON.stringify(identity)}]\n`
    const suffix = '\n[End Harness external context]\n'
    const projected = projectProviderSafeContent(
      context.content,
      `context[${index}].content`,
      imageDetails,
    )
    textParts.push(prefix, projected.text, suffix)
    appendWireText(wireContent, prefix)
    for (const part of projected.wireContent) {
      if (part.type === 'text') appendWireText(wireContent, part.text)
      else wireContent.push(part)
    }
    appendWireText(wireContent, suffix)
    observedImage ||= projected.imageUrls.length > 0
  }
  return observedImage ? Object.freeze(wireContent) : textParts.join('')
}

function attachChatPromptCacheBreakpoint(
  content: string | readonly OpenAICompatibleHarnessUserContentPart[],
  breakpoint: Readonly<{ mode: 'explicit'; ttl?: '30m' | '12h' }>,
): readonly Readonly<Record<string, unknown>>[] {
  if (typeof content === 'string') {
    return Object.freeze([Object.freeze({ type: 'text' as const, text: content, prompt_cache_breakpoint: breakpoint })])
  }
  const lastIndex = content.length - 1
  if (lastIndex < 0) return Object.freeze([])
  return Object.freeze(content.map((part, index) => (
    index === lastIndex
      ? Object.freeze({ ...part, prompt_cache_breakpoint: breakpoint })
      : part
  )))
}

function projectOfficialOpenAIChatSystemMessage(
  systemPrompt: string,
  cachePrefixLength: number | undefined,
  breakpoint?: Readonly<{ mode: 'explicit'; ttl?: '12h' }>,
): Readonly<Record<string, unknown>> {
  const prefixLength = cachePrefixLength ?? systemPrompt.length
  const publicPrefix = systemPrompt.slice(0, prefixLength)
  const content = publicPrefix && breakpoint
    ? [
        Object.freeze({ type: 'text' as const, text: publicPrefix, prompt_cache_breakpoint: breakpoint }),
        ...(prefixLength < systemPrompt.length
          ? [Object.freeze({ type: 'text' as const, text: systemPrompt.slice(prefixLength) })]
          : []),
      ]
    : [Object.freeze({ type: 'text' as const, text: systemPrompt })]
  return Object.freeze({
    role: 'developer' as const,
    content: Object.freeze(content),
  })
}

export function projectHarnessModelRequestToOpenAICompatible(
  request: Readonly<HarnessModelRequest>,
  config: Readonly<ProviderConfig>,
  adapterFingerprint?: string,
): Readonly<OpenAICompatibleHarnessModelProjection> {
  assertHarnessRequestEnvelope(request, integrationError)
  const systemPrompt = projectSystemPrompt(request)
  const systemBoundary = resolveOpenAISystemCacheBoundary(
    request.systemPrompt,
    request.systemPromptCachePrefixLength,
    systemPrompt,
  )
  const model = resolveOpenAICompatibleModel(config, request.modelId)
  const imageDetails: ChatImageDetails = !adapterFingerprint && !config.protocolAdapterId && !config.oauthCredentials
    && isOfficialOpenAIAPIRoute(config) && usesUnifiedOpenAIImageBudget(config.provider, model)
    ? 'unified' : usesNativeGPT6Chat(config, model) || supportsHunyuanImageDetails(config, model) ? 'native' : 'compatible'
  const preserveLow = !config.protocolAdapterId && supportsLowToolImageDetail(config.provider, model, config.baseUrl)
  // Chat supports 12h only on content blocks. Explicit mode with no breakpoints disables caching.
  const chatCacheTtl = resolveOpenAIChatCacheTtl(config, model)
  const explicitBreakpoint = chatCacheTtl === '12h_prefix'
    ? Object.freeze({ mode: 'explicit' as const, ttl: '12h' as const })
    : chatCacheTtl === '30m' ? Object.freeze({ mode: 'explicit' as const }) : undefined
  const sharedPrefixBreakpoint = resolveOpenAISharedPrefixCacheBreakpoint(
    explicitBreakpoint,
    systemBoundary.hasDynamicSystemSuffix,
  )
  const partitionedContext = partitionHarnessExternalContext(request.context, request.messageTimeline, request)
  const sharedSessionPrefixContext = externalContextContent(partitionedContext.sharedSessionPrefix, imageDetails)
  const instanceSessionPrefixContext = externalContextContent(partitionedContext.instanceSessionPrefix, imageDetails)
  // Bailian Chat requires string system messages. Mark the first stable user
  // block only, never a mutable system suffix, injected step or current question.
  const qwenCache = systemBoundary.hasDynamicSystemSuffix ? undefined : resolveQwenPromptCacheOptions(config, model)
  let qwenCacheApplied = false
  function cacheFirstPrefix(content: string | readonly OpenAICompatibleHarnessUserContentPart[]) {
    if (!qwenCache || qwenCacheApplied) return content
    qwenCacheApplied = true
    return attachChatPromptCacheBreakpoint(content, { mode: 'explicit' })
  }
  const messages: Readonly<Record<string, unknown>>[] = [
    ...(systemPrompt
      ? [chatCacheTtl
          ? projectOfficialOpenAIChatSystemMessage(systemPrompt, systemBoundary.prefixLength, explicitBreakpoint)
          : Object.freeze({ role: 'system' as const, content: systemPrompt })]
      : []),
    ...(sharedSessionPrefixContext
      ? [Object.freeze({
          role: 'user' as const,
          content: sharedPrefixBreakpoint
            ? attachChatPromptCacheBreakpoint(sharedSessionPrefixContext, sharedPrefixBreakpoint)
            : cacheFirstPrefix(sharedSessionPrefixContext),
        })]
      : []),
    ...(instanceSessionPrefixContext ? [Object.freeze({ role: 'user' as const, content: cacheFirstPrefix(instanceSessionPrefixContext) })] : []),
  ]
  const continuationScope = resolveOpenAICompatibleContinuationScope(config, model, fingerprintProviderContinuationEndpoint, adapterFingerprint)
  const turnStartTargetIndex = request.turnStartMessageIndex
  const appendStepContext = createExternalContextCursor(partitionedContext.stepContext, entries => {
    const content = externalContextContent(entries, imageDetails)
    if (content) messages.push({ role: 'user', content })
  })
  let externalContextInsertionIndex: number | undefined
  const appendForkContext = createExternalContextCursor(partitionedContext.forkPrefix, entries => {
    const content = externalContextContent(entries, imageDetails)
    if (content) {
      const index = messages.length
      messages.push({ role: 'user', content })
      if (externalContextInsertionIndex === index) externalContextInsertionIndex = messages.length
    }
  })

  for (let index = 0; index < request.messages.length; index += 1) {
    appendForkContext(index)
    if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined && index >= turnStartTargetIndex) {
      externalContextInsertionIndex = messages.length
    }
    appendStepContext(index)
    const message = request.messages[index]!
    const path = `messages[${index}]`
    if (message.role === 'system') continue
    if (message.role === 'tool' || message.toolResult) {
      integrationError(path, 'tool result does not immediately follow its assistant transaction.')
    }
    if (message.role === 'user') {
      if (message.toolCalls !== undefined) {
        integrationError(path, 'user messages cannot carry tool calls.')
      }
      const content = projectUserMessageContent(
        message.content,
        `${path}.content`,
        imageDetails,
      )
      const stableFirstUser = qwenCache && messages.length === (systemPrompt ? 1 : 0)
        && index < request.cacheHint.stablePrefixMessageCount && (turnStartTargetIndex === undefined || index < turnStartTargetIndex)
      messages.push(Object.freeze({ role: 'user' as const, content: stableFirstUser ? cacheFirstPrefix(content) : content }))
      if (turnStartTargetIndex === undefined) {
        externalContextInsertionIndex = messages.length
      }
      continue
    }
    if (message.role !== 'assistant') integrationError(`${path}.role`, 'unsupported role.')
    if (message.toolCalls !== undefined && !Array.isArray(message.toolCalls)) {
      integrationError(`${path}.toolCalls`, 'expected an array.')
    }
    const content = textContent(message.content, `${path}.content`)
    const calls: readonly HarnessToolCall[] = message.toolCalls ?? []
    if (calls.length === 0) {
      if (!content && !message.providerContinuation) integrationError(`${path}.content`, 'assistant message is empty.')
      const projected = projectOpenAICompatibleContinuation(
        message,
        continuationScope,
        { role: 'assistant', content },
      )
      // Reasoning-only history has no transferable visible content on another route.
      if (
        content
        || 'reasoning_content' in projected
        || 'encrypted_content' in projected
        || 'reasoning' in projected
        || 'reasoning_text' in projected
        || 'thinking' in projected
        || 'extra_content' in projected
        || 'server_tool_calls' in projected
      ) messages.push(projected)
      continue
    }

    const projectedCalls = projectHarnessToolCalls(calls, path, projectHistoricalToolCall, integrationError)
    messages.push(projectOpenAICompatibleContinuation(
      message,
      continuationScope,
      {
        role: 'assistant' as const,
        content: content || null,
        tool_calls: Object.freeze(projectedCalls.map((call) => call.wire)),
      },
    ))

    const pending = new Map(projectedCalls.map((call) => [call.id, call] as const))
    const resultByCallId = new Map<string, ReturnType<typeof projectToolResult>>()
    while (index + 1 < request.messages.length) {
      const candidate = request.messages[index + 1]!
      if (candidate.role !== 'tool' || !candidate.toolResult) break
      index += 1
      const resultPath = `messages[${index}]`
      const call = pending.get(candidate.toolResult.callId)
      if (!call) {
        integrationError(`${resultPath}.toolResult.callId`, 'orphan or duplicate tool result.')
      }
      pending.delete(call.id)
      resultByCallId.set(call.id, projectToolResult(
        candidate,
        resultPath,
        call,
        imageDetails,
        preserveLow,
      ))
    }
    if (pending.size > 0) {
      integrationError(path, 'assistant tool transaction is missing one or more results.')
    }
    const deferredImageContent: OpenAICompatibleToolImageTranscriptMessage['content'][number][] = []
    for (const call of projectedCalls) {
      const result = resultByCallId.get(call.id)!
      messages.push(result.toolMessage)
      deferredImageContent.push(...result.imageContent)
    }
    if (deferredImageContent.length > 0) {
      messages.push(Object.freeze({
        role: 'user' as const,
        content: Object.freeze(deferredImageContent),
      }))
    }
  }

  appendForkContext(Infinity)
  if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined) {
    externalContextInsertionIndex = messages.length
  }
  externalContextInsertionIndex ??= messages.length
  appendStepContext(request.messages.length)
  const context = externalContextContent(partitionedContext.turnScoped, imageDetails)
  // Keep this turn's external context in place while assistant/tool history grows.
  // Only real user input reanchors it; tool-result image messages are not anchors.
  if (context) messages.splice(externalContextInsertionIndex ?? messages.length, 0,
    Object.freeze({ role: 'user' as const, content: context }))
  if (request.trailingUserInstruction !== undefined) {
    if (
      typeof request.trailingUserInstruction !== 'string'
      || !request.trailingUserInstruction.trim()
    ) {
      integrationError('trailingUserInstruction', 'expected a non-empty string.')
    }
    messages.push(Object.freeze({
      role: 'user' as const,
      content: request.trailingUserInstruction,
    }))
  }
  if (!messages.some((message) => message.role !== 'system')) {
    integrationError('messages', 'OpenAI-compatible request history is empty.')
  }
  if (!Array.isArray(request.tools)) integrationError('tools', 'expected an array.')
  if (
    request.finalOutput !== undefined
    && (
      (request.finalOutput.toolMode !== 'available' && request.tools.length > 0)
      || Boolean(request.hostedTools?.length)
    )
  ) {
    integrationError(
      'tools',
      'structured final output cannot be combined with callable tools.',
    )
  }
  const clientTools = projectOpenAICompatibleTools(
    request.tools.map((tool): ProviderToolDefinition => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema as unknown as Readonly<Record<string, unknown>>,
    })),
  )
  const hostedTools = projectDeepSeekHostedSearch(
    request.hostedTools ?? [],
    request.tools.map((tool) => tool.name),
    config.provider,
  )
  return Object.freeze({
    messages: Object.freeze(messages),
    ...(chatCacheTtl === 'off' ? { promptCacheOptions: Object.freeze({ mode: 'explicit' as const }) } : {}),
    ...(qwenCacheApplied && qwenCache ? { promptCacheOptions: qwenCache } : {}),
    tools: Object.freeze(clientTools),
    hostedTools: Object.freeze(hostedTools),
  })
}

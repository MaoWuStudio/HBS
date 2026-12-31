// SPDX-License-Identifier: MPL-2.0
import { compatibleImageDetail, usesUnifiedOpenAIImageBudget } from '@shared/runtime/context/providerImagePolicy'
import { resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import { withWireImageDimensions } from '../protocol/provider-request-manifest'
import { resolveMainArkWebSearch } from '../capabilities/main-context-capability-registry'
import { clientVideoItem } from './astra-media'
import {
  appendResponsesInputText,
  isOpenAIResponsesChannel,
  portableResponsesHistory,
  responsesOutputAsInput,
  type ResponsesPromptCacheBreakpoint,
  type ResponsesUserInputPart,
} from './input-history'
import {
  assertHarnessRequestEnvelope,
  isDesktopObservationImage,
  projectHarnessSystemInstructionText,
  matchHarnessToolResult,
  projectHarnessToolCalls,
  projectHarnessToolDefinitions,
} from '../protocol/harness-model-primitives'
import { Buffer } from 'node:buffer'
import { createExternalContextCursor, partitionHarnessExternalContext } from '../protocol/external-context-placement'
import { runtimePromptImageBase64ByteLength } from '@shared/runtime/context/runtimePromptImage'
import {
  isJsonObject,
  serializeCanonicalJson,
  type HarnessContentPart,
  type HarnessExternalContext,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import { resolveProviderHostedToolCandidate } from '@shared/providers/providerHostedTools'
import { type ProviderToolDefinition, type ProviderToolTranscriptCall } from '@shared/providers/providerToolProtocol'
import {
  parseRuntimePromptImage,
  parseRuntimePromptImages,
  runtimePromptImageDataUrl,
  type RuntimePromptImage,
} from '@shared/runtime/context/runtimePromptImage'
import {
  createProviderImageSidecar,
  takeProviderImageSidecarRuntimePromptImage,
  type ProviderImageSidecar,
} from '../assets/provider-image-sidecar'
import {
  type OpenAIResponsesHistoryEntry,
  type OpenAIResponsesInputHistoryEntry,
  type OpenAIResponsesHostedTool,
  type OpenAIResponsesInputItem,
  type OpenAIResponsesReasoningEffort,
} from './index'
import { readProviderContinuation, type ProviderContinuationScope } from '../protocol/provider-continuation'
import type { ProviderReasoningReplay } from '../protocol/provider-reasoning-replay'
import { isModernOpenAIGptModel } from './model-policy'
import { APPLY_PATCH_TOOL_NAME, extractFreeformApplyPatchInput } from './apply-patch-tool'
import { resolveOpenAISharedPrefixCacheBreakpoint, resolveOpenAISystemCacheBoundary } from './prompt-cache-policy'
import {
  integrationError,
  usesOpenAIResponsesFormat,
  requiredIdentifier,
  type ResponsesHarnessModelProjection,
  projectHistoricalToolCall,
} from './harness-contract'

function reasoningUpdate(effort: string): Readonly<OpenAIResponsesHistoryEntry> {
  return { kind: 'responses_input', item: { type: 'configuration_update', reasoning: { effort: effort as OpenAIResponsesReasoningEffort } } }
}

function textOnlyContent(
  content: readonly HarnessContentPart[],
  path: string,
): string {
  if (!Array.isArray(content)) integrationError(path, 'expected an array of content parts.')
  return content.map((part, index) => {
    if (part.type !== 'text') {
      integrationError(
        `${path}[${index}]`,
        'expected text-only content at this transcript position.',
      )
    }
    if (typeof part.text !== 'string') {
      integrationError(`${path}[${index}].text`, 'expected a string.')
    }
    return part.text
  }).join('')
}

function projectSystemInstructions(request: Readonly<HarnessModelRequest>): string | undefined {
  return projectHarnessSystemInstructionText(request, textOnlyContent, integrationError)
}

const validatedImages = new WeakMap<Extract<HarnessContentPart, { type: 'image' }>, RuntimePromptImage>()
const responsesInlineImageKeys = new WeakMap<object, string>()
const cachedWireImageBlocks = new WeakMap<RuntimePromptImage, Map<string, Readonly<Extract<ResponsesUserInputPart, { type: 'input_image' }>>>>()
let nextResponsesInlineImageIdentity = 0

export function responsesInlineImageKey(node: object): string | undefined {
  return responsesInlineImageKeys.get(node)
}

function wireInputImageBlock(image: RuntimePromptImage, detail: 'auto' | 'low' | 'high' | 'original'): Readonly<Extract<ResponsesUserInputPart, { type: 'input_image' }>> {
  let byDetail = cachedWireImageBlocks.get(image)
  const cached = byDetail?.get(detail)
  if (cached) return cached
  const block = withWireImageDimensions(Object.freeze({
    type: 'input_image' as const,
    image_url: runtimePromptImageDataUrl(image),
    detail,
  }), image)
  if (Object.isFrozen(image)) {
    responsesInlineImageKeys.set(block, `${image.mediaType}:${detail}:${image.sha256 ?? `inline:${++nextResponsesInlineImageIdentity}`}`)
    if (!byDetail) { byDetail = new Map(); cachedWireImageBlocks.set(image, byDetail) }
    byDetail.set(detail, block)
  }
  return block
}

function projectHarnessImage(
  part: Extract<HarnessContentPart, { type: 'image' }>,
  path: string,
  provider: string,
): RuntimePromptImage {
  if (part.type !== 'image') {
    integrationError(`${path}.type`, 'unsupported content part.')
  }
  if (part.source.type !== 'base64') {
    integrationError(path, 'xAI image input must use an admitted base64 source.')
  }
  if (!usesOpenAIResponsesFormat(provider) && part.source.mediaType !== 'image/png' && part.source.mediaType !== 'image/jpeg') {
    integrationError(path, 'xAI image input only admits PNG or JPEG media.')
  }
  const cached = validatedImages.get(part)
  if (cached) return cached
  const admitted = parseRuntimePromptImage({
    type: 'image',
    mediaType: part.source.mediaType,
    data: part.source.data,
    detail: part.detail ?? 'auto',
    ...(part.name === undefined ? {} : { name: part.name }),
    ...(part.width === undefined ? {} : { width: part.width }),
    ...(part.height === undefined ? {} : { height: part.height }),
  })
  if (!admitted) integrationError(path, 'tool-result image is outside the provider media boundary.')
  const bytes = Buffer.from(admitted.data, 'base64')
  let sidecar: ProviderImageSidecar | undefined
  try {
    if (bytes.byteLength === 0 || bytes.toString('base64') !== admitted.data) {
      integrationError(`${path}.source.data`, 'expected canonical base64 image bytes.')
    }
    sidecar = createProviderImageSidecar(bytes)
    if (
      sidecar.mediaType !== admitted.mediaType
      || (admitted.width !== undefined && admitted.width !== sidecar.width)
      || (admitted.height !== undefined && admitted.height !== sidecar.height)
    ) {
      integrationError(path, 'tool-result image identity does not match its bytes.')
    }
    const normalized = takeProviderImageSidecarRuntimePromptImage(
      sidecar,
      admitted.detail,
    )
    const withName = normalized && parseRuntimePromptImage({
      ...normalized,
      ...(admitted.name === undefined ? {} : { name: admitted.name }),
    })
    if (!withName) integrationError(path, 'tool-result image is invalid.')
    if (Object.isFrozen(part) && Object.isFrozen(part.source)) validatedImages.set(part, withName)
    return withName
  } catch (error) {
    if (!sidecar) bytes.fill(0)
    if (error instanceof TypeError && error.message.startsWith('Invalid Harness Core')) {
      throw error
    }
    integrationError(path, 'tool-result image could not be validated safely.')
  } finally {
    sidecar?.dispose()
  }
  integrationError(path, 'tool-result image projection did not complete.')
}

interface ResponsesImageBudget {
  readonly allowPdf?: boolean
  readonly legacyCodex: boolean
  readonly unifiedDetail: boolean
  readonly provider: string
  readonly images: RuntimePromptImage[]
  urlCount: number
}

function projectToolResult(
  message: Readonly<HarnessModelMessage>,
  path: string,
  call: Readonly<ProviderToolTranscriptCall>,
  budget: ResponsesImageBudget,
  isCustomToolCall = false,
): Readonly<OpenAIResponsesHistoryEntry> {
  const { reference } = matchHarnessToolResult(message, path, () => call, integrationError)
  if (!Array.isArray(message.content)) {
    integrationError(`${path}.content`, 'expected an array of content parts.')
  }
  if (usesOpenAIResponsesFormat(budget.provider) || isCustomToolCall) {
    const content = call.name === 'media_read' ? message.content.filter(part => part.type !== 'file') : message.content
    const projected = projectPortableContent(content, `${path}.content`, budget, call.name)
    const output = [...projected.inputContent]
    if (!output.length && budget.provider === 'openai-codex') {
      appendResponsesInputText(output, reference.isError ? `[Tool ended with status: ${reference.status}.]` : '[Tool completed without output.]')
    }
    if (isCustomToolCall) {
      const textOnly = output.every((part) => part.type === 'input_text')
      return {
        kind: 'responses_input',
        item: {
          type: 'custom_tool_call_output',
          call_id: call.id,
          output: textOnly ? output.map((part) => part.text).join('') : output,
        },
      }
    }
    return {
      kind: 'responses_input',
      item: { type: 'function_call_output', call_id: call.id, output },
    }
  }
  const textParts: string[] = []
  const images: RuntimePromptImage[] = []
  message.content.forEach((part, index) => {
    if (part.type === 'text') {
      if (typeof part.text !== 'string') {
        integrationError(`${path}.content[${index}].text`, 'expected a string.')
      }
      textParts.push(part.text)
      return
    }
    if (part.type === 'image') {
      images.push(projectHarnessImage(part, `${path}.content[${index}]`, budget.provider))
      return
    }
    if (part.type === 'file') {
      const label = part.name ? `${part.name} (${part.source.mediaType})` : part.source.mediaType
      textParts.push(`[HBS multimodal file (${label}) was inspected via native file slicing on another model route; use read with text/pdf_text/zip formats if needed on this route.]`)
      return
    }
    integrationError(`${path}.content[${index}].type`, 'unsupported content part.')
  })
  if (images.length > 0 && !parseRuntimePromptImages(images)) {
    integrationError(`${path}.content`, 'tool-result images are invalid.')
  }
  budget.images.push(...images)
  return Object.freeze({
    kind: 'provider_transcript',
    entry: {
      kind: 'tool_result' as const,
      callId: call.id,
      toolName: call.name,
      content: textParts.join(''),
      isError: reference.isError,
      ...(images.length === 0 ? {} : { images: Object.freeze(images) }),
    },
  })
}

export function projectXaiToolInputSchema(inputSchema: ProviderToolDefinition['inputSchema']) {
  const schema = { ...inputSchema }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const branches = inputSchema[keyword]
    if (!Array.isArray(branches)) continue
    // The schema root already requires an object. xAI checks each root union
    // branch separately, even when the branch only adds a constraint.
    schema[keyword] = branches.map(branch => isJsonObject(branch) && !Object.hasOwn(branch, 'type')
      ? { ...branch, type: 'object' }
      : branch)
  }
  return schema
}

/**
 * Lowers the Host's hosted-tool selection for this Provider route. The plan
 * already chose the profile; this only checks that the profile belongs to the
 * route being sampled and that no option arrives before the profile has a
 * schema for it. A foreign or unknown profile is an integration error, never
 * a silently dropped tool.
 */
function projectHostedTools(
  hostedTools: HarnessModelRequest['hostedTools'],
  route: Readonly<{
    provider: string
    model?: string
    endpoint?: string
    protocolAdapterId?: string | null
    oauth?: boolean
  }>,
): readonly Readonly<OpenAIResponsesHostedTool>[] {
  if (hostedTools === undefined) return Object.freeze([])
  if (!Array.isArray(hostedTools)) integrationError('hostedTools', 'expected an array.')
  if (hostedTools.length === 0) return Object.freeze([])
  // Recheck the selected route against the same profile used to plan the search.
  const candidate = resolveProviderHostedToolCandidate({
    protocol: 'openai-responses', capability: 'web.search', ...route,
    arkWebSearch: route.provider === 'volcengine' ? resolveMainArkWebSearch(route.model, route.endpoint) : undefined,
  })
  const profile = candidate?.profile
  if (!profile || (route.provider === 'volcengine' && candidate?.evidence.support === 'unsupported')) integrationError('hostedTools', 'No official Responses search profile for this model and endpoint.')
  const { wireName } = profile
  if (wireName !== 'web_search' && wireName !== 'deepseek_web_search') {
    integrationError('hostedTools', 'Unsupported Responses search tool.')
  }
  const seen = new Set<string>()
  return Object.freeze(hostedTools.map((descriptor, index) => {
    const path = `hostedTools[${index}]`
    if (!descriptor || typeof descriptor !== 'object') integrationError(path, 'expected an object.')
    if (descriptor.capability !== 'web.search') {
      integrationError(`${path}.capability`, 'this adapter only hosts web search.')
    }
    if (descriptor.profileId !== profile.profileId) {
      integrationError(`${path}.profileId`, 'hosted tool profile does not belong to this Provider route.')
    }
    if (seen.has(descriptor.profileId)) integrationError(`${path}.profileId`, 'duplicate hosted tool.')
    seen.add(descriptor.profileId)
    if (
      descriptor.options !== undefined
      && (!isJsonObject(descriptor.options) || Object.keys(descriptor.options).length > 0)
    ) {
      integrationError(`${path}.options`, 'this hosted tool profile accepts no options yet.')
    }
    return Object.freeze({ type: wireName })
  }))
}

function projectPortableContent(
  content: readonly HarnessContentPart[],
  path: string,
  budget: ResponsesImageBudget,
  toolName?: string,
): Readonly<{
  inputContent: readonly ResponsesUserInputPart[]
  images: readonly RuntimePromptImage[]
}> {
  if (!Array.isArray(content)) integrationError(path, 'expected an array of content parts.')
  const inputContent: ResponsesUserInputPart[] = []
  const images: RuntimePromptImage[] = []
  for (const [index, part] of content.entries()) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      integrationError(`${path}[${index}]`, 'expected a content part object.')
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string') {
        integrationError(`${path}[${index}].text`, 'expected a string.')
      }
      appendResponsesInputText(inputContent, part.text)
      continue
    }
    if (part.type === 'file') {
      if (budget.allowPdf && !part.slice && part.source.type === 'base64'
        && part.source.mediaType.trim().toLowerCase() === 'application/pdf') {
        const data = part.source.data.trim()
        if (data && runtimePromptImageBase64ByteLength(data) !== null) {
          inputContent.push({ type: 'input_file', filename: part.name?.trim() || 'document.pdf',
            file_data: 'data:application/pdf;base64,' + data })
          continue
        }
      }
      const label = part.name ? `${part.name} (${part.source.mediaType})` : part.source.mediaType
      appendResponsesInputText(
        inputContent,
        `[HBS multimodal file (${label}) was inspected via native file slicing on another model route; use read with text/pdf_text/zip formats if needed on this route.]`,
      )
      continue
    }
    if (part.type !== 'image') {
      integrationError(`${path}[${index}].type`, 'unsupported content part.')
    }
    if (budget.legacyCodex && !toolName && part.detail !== undefined && part.detail !== 'auto'
      && !(budget.unifiedDetail && (part.detail === 'high' || part.detail === 'original'))) {
      integrationError(`${path}[${index}].detail`, 'Unsupported OpenAI Codex image detail for this model.')
    }
    const original = budget.unifiedDetail && part.detail !== 'low' && !isDesktopObservationImage(part, toolName)
    if (!budget.legacyCodex && usesOpenAIResponsesFormat(budget.provider) && part.source.type === 'url') {
      const url = requiredIdentifier(part.source.url, `${path}[${index}].source.url`)
      let parsed: URL
      try { parsed = new URL(url) } catch { integrationError(path, 'image URL is invalid.') }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        integrationError(path, 'image URL must be credential-free HTTPS.')
      }
      budget.urlCount += 1
      inputContent.push(withWireImageDimensions({ type: 'input_image' as const, image_url: url, detail: original ? 'original' : part.detail ?? 'auto' }, part))
      continue
    }
    const image = projectHarnessImage(part, `${path}[${index}]`, budget.provider)
    images.push(image)
    const detail = original ? 'original' : budget.legacyCodex ? 'auto' : compatibleImageDetail(image.detail, usesOpenAIResponsesFormat(budget.provider))
    inputContent.push(wireInputImageBlock(image, detail))
  }
  budget.images.push(...images)
  return Object.freeze({
    inputContent: Object.freeze(inputContent),
    images: Object.freeze(images),
  })
}

function userResponsesInputEntry(
  content: readonly ResponsesUserInputPart[],
): Readonly<OpenAIResponsesInputHistoryEntry> {
  const item = {
    role: 'user' as const,
    content: [...content],
  } satisfies OpenAIResponsesInputItem
  Object.freeze(item.content)
  return Object.freeze({ kind: 'responses_input' as const, item: Object.freeze(item) })
}

function externalContextEntries(
  contexts: readonly HarnessExternalContext[],
  budget: ResponsesImageBudget,
  trailingBreakpoint?: ResponsesPromptCacheBreakpoint,
): readonly Readonly<OpenAIResponsesInputHistoryEntry>[] {
  if (!Array.isArray(contexts)) integrationError('context', 'expected an array.')
  const entries: Readonly<OpenAIResponsesInputHistoryEntry>[] = []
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
    const projected = projectPortableContent(
      context.content,
      `context[${index}].content`,
      budget,
    )
    const inputContent: ResponsesUserInputPart[] = []
    appendResponsesInputText(
      inputContent,
      `[Harness external context ${JSON.stringify(identity)}]\n`,
    )
    for (const part of projected.inputContent) {
      if (part.type === 'input_text') appendResponsesInputText(inputContent, part.text)
      else inputContent.push(part)
    }
    appendResponsesInputText(inputContent, '\n[End Harness external context]\n')
    if (trailingBreakpoint && index === contexts.length - 1) {
      const last = inputContent.at(-1)
      if (last?.type === 'input_text') {
        inputContent[inputContent.length - 1] = Object.freeze({
          ...last,
          prompt_cache_breakpoint: trailingBreakpoint,
        })
      }
    }
    entries.push(userResponsesInputEntry(inputContent))
  }
  return Object.freeze(entries)
}

function assistantMessageEntry(
  content: string,
): Readonly<OpenAIResponsesHistoryEntry> {
  return Object.freeze({
    kind: 'message' as const,
    role: 'assistant' as const,
    content,
  })
}

export function projectHarnessModelRequestToResponses(
  request: Readonly<HarnessModelRequest>,
  scope?: Readonly<ProviderContinuationScope>,
  reasoningReplay?: ProviderReasoningReplay,
  options?: Readonly<{
    allowEmptyHistory?: boolean
    museToolCommentary?: boolean
    freeformApplyPatch?: boolean
    allowPdf?: boolean
    protocolAdapterId?: string | null
    oauth?: boolean
    sharedPrefixCacheBreakpoint?: ResponsesPromptCacheBreakpoint
  }>,
): Readonly<ResponsesHarnessModelProjection> {
  assertHarnessRequestEnvelope(request, integrationError)

  const instructions = projectSystemInstructions(request)
  const { hasDynamicSystemSuffix } = resolveOpenAISystemCacheBoundary(
    request.systemPrompt,
    request.systemPromptCachePrefixLength,
    instructions,
  )
  const sharedPrefixCacheBreakpoint = resolveOpenAISharedPrefixCacheBreakpoint(
    // Bailian bills every manual breakpoint, including any preceding mutable text.
    scope?.provider === 'qwen' && hasDynamicSystemSuffix ? undefined : options?.sharedPrefixCacheBreakpoint,
    hasDynamicSystemSuffix,
  )
  const freeformApplyPatch = options?.freeformApplyPatch === true
  const customCallIds = new Set<string>()
  const imageBudget: ResponsesImageBudget = {
    provider: scope?.provider ?? 'xai',
    allowPdf: options?.allowPdf,
    unifiedDetail: !!scope && !options?.protocolAdapterId && usesUnifiedOpenAIImageBudget(scope.provider, scope.modelId)
      && (scope.provider === 'openai-codex' ? !!resolveOfficialOpenAICodexEndpoint(scope.endpoint)
        : !options?.oauth && !!resolveOfficialOpenAIEndpoint(scope.endpoint)),
    legacyCodex: scope?.provider === 'openai-codex' && !isModernOpenAIGptModel(scope.modelId),
    images: [], urlCount: 0,
  }
  const partitionedContext = partitionHarnessExternalContext(request.context, request.messageTimeline, request)
  const sharedSessionPrefixEntries = externalContextEntries(
    partitionedContext.sharedSessionPrefix,
    imageBudget,
    sharedPrefixCacheBreakpoint,
  )
  const instanceSessionPrefixEntries = externalContextEntries(
    partitionedContext.instanceSessionPrefix,
    imageBudget,
  )
  const sessionPrefixEntries = [...sharedSessionPrefixEntries, ...instanceSessionPrefixEntries]
  const history: Readonly<OpenAIResponsesHistoryEntry>[] = [...sessionPrefixEntries]
  const mediaBatches = new Map<OpenAIResponsesInputItem, number>()
  const prefixItems = new Set(sessionPrefixEntries.map(entry => entry.item))
  const turnStartTargetIndex = request.turnStartMessageIndex
  const appendStepContext = createExternalContextCursor(partitionedContext.stepContext, entries => {
    history.push(...externalContextEntries(entries, imageBudget))
  })
  let externalContextInsertionIndex: number | undefined
  const appendForkContext = createExternalContextCursor(partitionedContext.forkPrefix, entries => {
    const index = history.length
    for (const entry of externalContextEntries(entries, imageBudget)) {
      history.push(entry)
      prefixItems.add(entry.item)
    }
    if (externalContextInsertionIndex === index) externalContextInsertionIndex = history.length
  })
  const appendContextBefore = (index: number) => {
    appendForkContext(index)
    if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined && index >= turnStartTargetIndex) {
      externalContextInsertionIndex = history.length
    }
    appendStepContext(index)
  }
  const pendingAsync = new Map<string, Readonly<ProviderToolTranscriptCall>>()
  for (let index = 0; index < request.messages.length; index += 1) {
    appendContextBefore(index)
    const message = request.messages[index]!
    const path = `messages[${index}]`
    if (message.role === 'system') continue
    if (message.role === 'tool' || message.toolResult) {
      const pending = message.toolResult && pendingAsync.get(message.toolResult.callId)
      if (pending) {
        history.push(projectToolResult(message, path, pending, imageBudget, customCallIds.has(pending.id)))
        pendingAsync.delete(pending.id)
        continue
      }
      integrationError(path, 'tool result does not immediately follow its assistant transaction.')
    }
    if (message.role === 'user') {
      const effort = reasoningReplay?.beforeMessages.get(index)
      if (effort) history.push(reasoningUpdate(effort))
      if (message.toolCalls !== undefined) {
        integrationError(path, 'user messages cannot carry tool calls.')
      }
      const content = projectPortableContent(
        message.content,
        `${path}.content`,
        imageBudget,
      )
      if (content.inputContent.length === 0) {
        integrationError(`${path}.content`, 'user message is empty.')
      }
      history.push(userResponsesInputEntry(content.inputContent))
      if (turnStartTargetIndex === undefined) {
        externalContextInsertionIndex = history.length
      }
      continue
    }
    if (message.role !== 'assistant') integrationError(`${path}.role`, 'unsupported role.')
    if (message.toolCalls !== undefined && !Array.isArray(message.toolCalls)) {
      integrationError(`${path}.toolCalls`, 'expected an array.')
    }
    const content = textOnlyContent(message.content, `${path}.content`)
    const native = scope ? readProviderContinuation(message, scope) : undefined
    const scopedItems = native && Array.isArray(native.outputItems) && native.outputItems.every((item) => isJsonObject(item))
      ? (native.outputItems as unknown as OpenAIResponsesInputItem[])
      : undefined
    const calls: readonly HarnessToolCall[] = message.toolCalls ?? []
    const sourceCalls = calls.length ? new Map<string, HarnessToolCall>() : undefined
    if (sourceCalls) {
      for (const call of calls) {
        if (call && !sourceCalls.has(call.id)) sourceCalls.set(call.id, call)
      }
    }
    const rawNativeItems = scopedItems && isOpenAIResponsesChannel(scope?.provider)
      ? scopedItems.flatMap(item => responsesOutputAsInput(item) ?? [])
      : scopedItems ?? portableResponsesHistory(message, content, scope, sourceCalls, freeformApplyPatch)
    const nativeCallsMatch = rawNativeItems ? !rawNativeItems
      .filter((item) => 'type' in item && (item.type === 'function_call' || item.type === 'custom_tool_call'))
      .some((item) => {
        if (!('call_id' in item) || typeof item.call_id !== 'string') return true
        const call = sourceCalls?.get(item.call_id)
        if (!call || !('name' in item) || item.name !== call.name) return true
        if (item.type === 'custom_tool_call') {
          if (!freeformApplyPatch || call.name !== APPLY_PATCH_TOOL_NAME || !('input' in item) || typeof item.input !== 'string') return true
          const expectedInput = extractFreeformApplyPatchInput(call.argumentsJson, call.arguments)
          return expectedInput === undefined || item.input !== expectedInput
        }
        if (!('arguments' in item)) return true
        if (call.arguments === null) return item.arguments !== call.argumentsJson
        try {
          return serializeCanonicalJson(JSON.parse(item.arguments)) !== serializeCanonicalJson(call.arguments)
        } catch {
          return true
        }
      }) : false
    const nativeItems = nativeCallsMatch ? rawNativeItems : undefined
    // On Muse, only text reconstructed from the same tool transaction is a preamble.
    const commentary: OpenAIResponsesInputHistoryEntry | undefined = options?.museToolCommentary && calls.length && content
      ? { kind: 'responses_input', item: { type: 'message', role: 'assistant', phase: 'commentary', content } }
      : undefined
    if (nativeItems) {
      // Compatible endpoints sometimes return only reasoning state in output,
      // despite streaming visible text and calls. Native state complements the
      // canonical transcript; absence of a wire item must never erase content.
      const hasMessage = nativeItems.some((item) => 'type' in item && item.type === 'message')
      let missingText = !hasMessage && Boolean(content)
      // Mark the projected members of each native response, including trailing reasoning.
      // Filtering on the wire may remove individual members, never the boundary.
      if (nativeItems.some(clientVideoItem)) {
        const batch = mediaBatches.size
        for (const item of nativeItems) mediaBatches.set(item, batch)
      }
      for (const item of nativeItems) {
        if (missingText && 'type' in item && (item.type === 'function_call' || item.type === 'custom_tool_call')) {
          history.push(commentary ?? assistantMessageEntry(content))
          missingText = false
        }
        if ('type' in item && item.type === 'custom_tool_call' && 'call_id' in item && typeof item.call_id === 'string') {
          customCallIds.add(item.call_id)
        }
        history.push({ kind: 'responses_input', item })
      }
      if (missingText) history.push(commentary ?? assistantMessageEntry(content))
    }
    if (calls.length === 0) {
      if (nativeItems) continue
      // A model change invalidates the native envelope. An empty interrupted
      // sample carries no portable output; never import the old model's items.
      const previousModel = message.providerContinuation?.modelId
      if (!content && scope?.provider === 'openai-codex' && previousModel && previousModel !== scope.modelId) {
        const previous = readProviderContinuation(message, { ...scope, modelId: previousModel })
        if (previous?.steered === true && Array.isArray(previous.outputItems) && !previous.outputItems.length) continue
      }
      if (!content) integrationError(`${path}.content`, 'assistant message is empty.')
      history.push(assistantMessageEntry(content))
      continue
    }
    const projectedCalls = projectHarnessToolCalls(calls, path, projectHistoricalToolCall, integrationError)
    const pushProjectedCalls = (assistantText: string, callsToEmit: readonly Readonly<ProviderToolTranscriptCall>[]) => {
      const hasFreeformPatch = freeformApplyPatch && callsToEmit.some((call) => (
        call.name === APPLY_PATCH_TOOL_NAME
        && extractFreeformApplyPatchInput(call.argumentsJson, sourceCalls?.get(call.id)?.arguments) !== undefined
      ))
      if (!hasFreeformPatch) {
        history.push(Object.freeze({
          kind: 'provider_transcript' as const,
          entry: Object.freeze({
            kind: 'assistant' as const,
            content: assistantText,
            toolCalls: Object.freeze(callsToEmit),
          }),
        }))
        return
      }
      if (assistantText) history.push(assistantMessageEntry(assistantText))
      for (const call of callsToEmit) {
        const patchInput = call.name === APPLY_PATCH_TOOL_NAME
          ? extractFreeformApplyPatchInput(call.argumentsJson, sourceCalls?.get(call.id)?.arguments)
          : undefined
        if (patchInput !== undefined) {
          customCallIds.add(call.id)
          history.push({
            kind: 'responses_input',
            item: {
              type: 'custom_tool_call',
              call_id: call.id,
              name: call.name,
              input: patchInput,
              ...(call.async === undefined ? {} : { async: call.async }),
            },
          })
        } else {
          history.push({
            kind: 'provider_transcript',
            entry: { kind: 'assistant', content: '', toolCalls: [call] },
          })
        }
      }
    }
    if (nativeItems) {
      const nativeIds = new Set(nativeItems.flatMap((item) => (
        'type' in item && (item.type === 'function_call' || item.type === 'custom_tool_call') && 'call_id' in item ? [item.call_id] : []
      )))
      const missingCalls = projectedCalls.filter((call) => !nativeIds.has(call.id))
      if (missingCalls.length > 0) pushProjectedCalls('', missingCalls)
    }
    if (!nativeItems) {
      if (commentary) history.push(commentary)
      pushProjectedCalls(commentary ? '' : content, projectedCalls)
    }

    const pending = new Map(projectedCalls.map((call) => [call.id, call] as const))
    // Async results may arrive after another sample has already seen part of this batch.
    const preserveArrivalOrder = isOpenAIResponsesChannel(scope?.provider)
      && (pendingAsync.size > 0 || projectedCalls.some(call => call.async))
    const resultByCallId = new Map<
      string,
      Readonly<OpenAIResponsesHistoryEntry>
    >()
    while (index + 1 < request.messages.length) {
      const candidate = request.messages[index + 1]!
      if (candidate.role !== 'tool' || !candidate.toolResult) break
      index += 1
      if (preserveArrivalOrder) appendContextBefore(index)
      const resultPath = `messages[${index}]`
      const call = pending.get(candidate.toolResult.callId)
      if (imageBudget.provider === 'openai-codex' && candidate.toolResult.status === 'completed'
        && sourceCalls?.get(candidate.toolResult.callId)?.arguments === null) {
        integrationError(resultPath, 'invalid arguments cannot have a successful result.')
      }
      if (!call && pendingAsync.has(candidate.toolResult.callId)) {
        const earlier = pendingAsync.get(candidate.toolResult.callId)!
        history.push(projectToolResult(candidate, resultPath, earlier, imageBudget, customCallIds.has(earlier.id)))
        pendingAsync.delete(earlier.id)
        continue
      }
      if (!call) {
        integrationError(`${resultPath}.toolResult.callId`, 'orphan or duplicate tool result.')
      }
      pending.delete(call.id)
      const result = projectToolResult(candidate, resultPath, call, imageBudget, customCallIds.has(call.id))
      if (preserveArrivalOrder) history.push(result)
      else resultByCallId.set(call.id, result)
    }
    for (const [id, pendingCall] of pending) {
      if (sourceCalls?.get(id)?.async === true) { pendingAsync.set(id, pendingCall); pending.delete(id) }
    }
    if (pending.size > 0) {
      integrationError(path, 'assistant tool transaction is missing one or more results.')
    }
    if (preserveArrivalOrder) continue
    const transactionImages = projectedCalls.flatMap(
      (call) => {
        const result = resultByCallId.get(call.id)
        return result?.kind === 'provider_transcript' && result.entry.kind === 'tool_result' ? result.entry.images ?? [] : []
      },
    )
    if (transactionImages.length > 0 && !parseRuntimePromptImages(transactionImages)) {
      integrationError(path, 'assistant tool transaction images are invalid.')
    }
    for (const call of projectedCalls) {
      const result = resultByCallId.get(call.id)
      if (result) history.push(result)
    }
  }

  appendForkContext(Infinity)
  if (turnStartTargetIndex !== undefined && externalContextInsertionIndex === undefined) {
    externalContextInsertionIndex = history.length
  }
  externalContextInsertionIndex ??= history.length
  appendStepContext(request.messages.length)
  // Keep turn-scoped quoted context in place while generated assistant/tool history grows.
  const turnEntries = externalContextEntries(partitionedContext.turnScoped, imageBudget)
  history.splice(externalContextInsertionIndex ?? history.length, 0, ...turnEntries)
  if (request.trailingUserInstruction !== undefined) {
    if (reasoningReplay?.beforeSuffix) history.push(reasoningUpdate(reasoningReplay.beforeSuffix))
    if (
      typeof request.trailingUserInstruction !== 'string'
      || !request.trailingUserInstruction.trim()
    ) {
      integrationError('trailingUserInstruction', 'expected a non-empty string.')
    }
    const suffix = Object.freeze([Object.freeze({
      type: 'input_text' as const,
      text: request.trailingUserInstruction,
    })])
    if (request.internalCompactionInstruction && (scope?.provider === 'openai' || scope?.provider === 'openai-codex')) {
      history.push({ kind: 'responses_input', item: { role: 'developer', content: [...suffix] } })
    } else history.push(userResponsesInputEntry(suffix))
  }
  if (!options?.allowEmptyHistory && history.length === 0) {
    integrationError('messages', 'xAI Responses request history is empty.')
  }
  if (!parseRuntimePromptImages(imageBudget.images)) {
    integrationError('messages', 'request images exceed the xAI media boundary.')
  }
  const tools = projectHarnessToolDefinitions(request.tools, integrationError)
  const hostedTools = projectHostedTools(request.hostedTools, {
    provider: imageBudget.provider, model: scope?.modelId ?? request.modelId,
    endpoint: scope?.endpoint, protocolAdapterId: options?.protocolAdapterId, oauth: options?.oauth,
  })
  for (const hosted of hostedTools) {
    if (tools.some((tool) => tool.name === hosted.type || tool.name === 'web_search')) {
      integrationError(
        'tools',
        `function tool "${hosted.type}" collides with the hosted tool of the same wire name.`,
      )
    }
  }
  if (request.finalOutput !== undefined && (tools.length > 0 && request.finalOutput.toolMode !== 'available' || hostedTools.length > 0)) {
    integrationError(
      'tools',
      'structured final output cannot be combined with callable tools.',
    )
  }
  return Object.freeze({
    history: Object.freeze(history),
    ...(mediaBatches.size ? { mediaBatches } : {}),
    ...(prefixItems.size ? { prefixItems } : {}),
    ...(turnEntries.length && request.steering ? {
      turnContext: new Map(turnEntries.map((entry, index) => [entry.item, partitionedContext.turnScoped[index]!])),
    } : {}),
    tools,
    hostedTools,
    ...(instructions ? { instructions } : {}),
  })
}

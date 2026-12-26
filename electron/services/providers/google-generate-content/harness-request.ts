// SPDX-License-Identifier: MPL-2.0
import { createExternalContextCursor, partitionHarnessExternalContext } from '../protocol/external-context-placement'
import { assertObjectJsonSchema, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import {
  isGeminiHeliumModel,
  isGoogleNonThinkingLegacyModel,
  isGoogleThinkingBudgetModel,
  resolveGoogleThinkingBudget,
  resolveGoogleThinkingLevel,
  resolveGoogleThinkingLevelFromBudget,
  shouldOmitGoogleTemperature,
} from '@shared/providers/capabilities/google'
import { projectGoogleServiceTier, resolveGoogleServiceTierRoute } from '@shared/providers/googleServiceTier'
import { matchHarnessToolResult, projectHarnessToolDefinitions } from '../protocol/harness-model-primitives'
import type { ProviderConfig } from '../../ai/types'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import { geminiCacheWriteControl, resolveGoogleGenerateContentEndpoint, supportsGoogleNativeFileSlicing } from './endpoint'
import { projectGoogleHostedSearch } from './hosted-search'
import { resolveMainModelReasoningCapability } from '../capabilities/main-context-capability-registry'
import { isOfficialGoogleGenerateContentBaseUrl } from '@shared/providers/providerDefaults'
import { googleContinuationScope, googleInteractionsContinuationScope } from './continuation'
import { normalizeGoogleToolJsonSchema, projectGoogleFunctionDeclarations } from '@hongbaoshu/ai'
import {
  type GeminiContent,
  type GeminiFunctionDeclaration,
  type GeminiGenerateContentRequest,
  type GeminiPart,
  type GeminiThinkingConfig,
  type GeminiTool,
} from './wire-client'
import {
  type GooglePartProjectionOptions,
  projectSystemInstruction,
  projectExternalContextParts,
  projectContentParts,
  projectAssistantMessage,
} from './harness-history'
import { integrationError } from './harness-contract'

type ProjectedGeminiThinkingConfig = GeminiThinkingConfig & {
  readonly thinkingBudget?: number
}

/**
 * Projects HBS reasoning settings into `generateContent.generationConfig.thinkingConfig`.
 *
 * - Gemini 3+ & Gemini 4+ models configure thinking via `thinkingLevel`.
 * - Gemini 2.5 models configure thinking via a model-specific numeric `thinkingBudget`.
 * - Retired Gemini 1.x / 2.0, Gemma, and non-thinking utility models omit `thinkingConfig`.
 */
function projectThinkingConfig(
  request: Readonly<HarnessModelRequest>,
  model: string,
): ProjectedGeminiThinkingConfig | undefined {
  if (isGoogleNonThinkingLegacyModel(model)) {
    return undefined
  }
  if (request.reasoning === undefined) {
    return { includeThoughts: true }
  }
  if (isGoogleThinkingBudgetModel(model)) {
    if (!request.reasoning.enabled || request.reasoning.effort === 'none') {
      return {
        ...(request.reasoning.summary === 'none' ? { includeThoughts: false } : {}),
        thinkingBudget: resolveGoogleThinkingBudget('none', model),
      }
    }
    const includeThoughts = request.reasoning.summary !== 'none'
    if (request.reasoning.budgetTokens !== undefined && Number.isFinite(request.reasoning.budgetTokens)) {
      const requestedBudget = Math.max(0, Math.trunc(request.reasoning.budgetTokens))
      const thinkingBudget = requestedBudget === 0
        ? resolveGoogleThinkingBudget('none', model)
        : requestedBudget
      return {
        includeThoughts,
        thinkingBudget,
      }
    }
    return {
      includeThoughts,
      thinkingBudget: resolveGoogleThinkingBudget(request.reasoning.effort, model),
    }
  }
  if (!request.reasoning.enabled || request.reasoning.effort === 'none') {
    const minLevel = resolveGoogleThinkingLevel('minimal', model)
    return {
      ...(request.reasoning.summary === 'none' ? { includeThoughts: false } : {}),
      thinkingLevel: minLevel.toUpperCase(),
    }
  }
  const includeThoughts = request.reasoning.summary !== 'none'
  if (request.reasoning.budgetTokens !== undefined) {
    const level = resolveGoogleThinkingLevelFromBudget(request.reasoning.budgetTokens, model)
    return {
      includeThoughts,
      thinkingLevel: level.toUpperCase(),
    }
  }
  const level = resolveGoogleThinkingLevel(request.reasoning.effort, model)
  return {
    includeThoughts,
    thinkingLevel: level.toUpperCase(),
  }
}

export interface GoogleWireModelSlice {
  readonly messageIndex: number
  readonly partStart: number
  readonly partEnd: number
}

/**
 * Maps each projected `role: 'model'` wire entry back to the exact source
 * `request.messages` assistant indices and part slices, preserving 1:N merges
 * when consecutive assistant turns are coalesced for `generateContent`.
 */
export const googleWireModelSlices = new WeakMap<GeminiContent, readonly GoogleWireModelSlice[]>()

// Google requires request-wide unique media names, including nested tool
// responses. Allocate in wire order so later reads cannot rename a cached prefix.
function uniqueInputNames(contents: GeminiContent[]) {
  const used = new Set<string>()
  const next = new Map<string, number>()
  function project(part: GeminiPart): GeminiPart {
    const response = part.functionResponse
    if (response?.parts) return { ...part, functionResponse: { ...response, parts: response.parts.map(project) } }
    const name = (part.fileData ?? part.inlineData)?.displayName
    if (!name) return part
    let displayName = name
    if (used.has(name)) {
      const dot = name.lastIndexOf('.')
      const [stem, suffix] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
      let index = next.get(name) ?? 2
      do { displayName = `${stem}-${index++}${suffix}` } while (used.has(displayName))
      next.set(name, index)
    }
    used.add(displayName)
    if (displayName === name) return part
    return part.fileData ? { ...part, fileData: { ...part.fileData, displayName } }
      : { ...part, inlineData: { ...part.inlineData!, displayName } }
  }
  return contents.map(entry => entry.role === 'user' ? { ...entry, parts: entry.parts.map(project) } : entry)
}

export function createGoogleGenerateContentWireRequest(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  options?: { streaming?: boolean; disableStreamFunctionCallArguments?: boolean; turnContextIndex?: number },
): GeminiGenerateContentRequest {
  const endpoint = resolveGoogleGenerateContentEndpoint(config, request.modelId)
  const model = endpoint.model
  const scope = googleContinuationScope(config, request.modelId)
  const interactionsScope = googleInteractionsContinuationScope(config, endpoint.canonicalEndpoint, endpoint.model)
  // Gemini 3+, Gemini 4+, and Gemini Helium support native file slicing and multimodal functionResponse.parts.
  const nativeFileSupport = supportsGoogleNativeFileSlicing(model)
  const multimodalFunctionResponse = nativeFileSupport
  const partOptions: GooglePartProjectionOptions = {
    isVertex: endpoint.isVertex,
    supportsPerPartResolution: nativeFileSupport,
    supportsSlicing: nativeFileSupport,
    defaultAutoVideoProcessing: isGeminiHeliumModel(model),
  }
  const systemInstruction = projectSystemInstruction(request)
  const partitionedContext = partitionHarnessExternalContext(request.context, request.messageTimeline, request)
  const turnStartTargetIndex = options?.turnContextIndex ?? request.turnStartMessageIndex
  const contents: GeminiContent[] = []

  const sessionPrefixParts = projectExternalContextParts(partitionedContext.sessionPrefix, partOptions)
  const externalContextParts = projectExternalContextParts(partitionedContext.turnScoped, partOptions)
  const appendPlainUserParts = (parts: readonly GeminiPart[]): void => {
    if (parts.length === 0) return
    const previous = contents.at(-1)
    if (previous?.role === 'user' && previous.parts.every((part) => !part.functionResponse)) {
      contents[contents.length - 1] = { role: 'user', parts: [...previous.parts, ...parts] }
    } else {
      contents.push({ role: 'user', parts: [...parts] })
    }
  }
  const appendStepContext = createExternalContextCursor(partitionedContext.stepContext, entries => {
    appendPlainUserParts(projectExternalContextParts(entries, partOptions))
  })
  appendPlainUserParts(sessionPrefixParts)

  const appendForkContext = createExternalContextCursor(partitionedContext.forkPrefix, entries => {
    appendPlainUserParts(projectExternalContextParts(entries, partOptions))
  })
  let turnStartEmitted = turnStartTargetIndex === undefined
  let lastRealUserContentIndex: number | undefined
  let index = 0
  while (index < request.messages.length) {
    appendForkContext(index)
    if (!turnStartEmitted && index >= turnStartTargetIndex!) {
      turnStartEmitted = true
      appendPlainUserParts(externalContextParts)
    }
    appendStepContext(index)
    const message = request.messages[index]!
    const path = `messages[${index}]`
    if (message.role === 'system') {
      index += 1
      continue
    }
    if (message.role === 'tool' || message.toolResult) {
      integrationError(path, 'tool result does not immediately follow its assistant transaction.')
    }
    if (message.role === 'user') {
      if (message.toolCalls !== undefined) {
        integrationError(path, 'user messages cannot carry tool protocol data.')
      }
      const projected = projectContentParts(
        message.content,
        `${path}.content`,
        partOptions,
      )
      if (projected.parts.length === 0) integrationError(path, 'user message is empty.')
      appendPlainUserParts(projected.parts)
      lastRealUserContentIndex = contents.length - 1
      index += 1
      continue
    }
    if (message.role === 'assistant') {
      const assistant = projectAssistantMessage(message, path, scope, interactionsScope, model, partOptions)
      const previous = contents.at(-1)
      if (previous?.role === 'model') {
        const priorSlices = googleWireModelSlices.get(previous) ?? []
        const merged: GeminiContent = { ...previous, parts: [...previous.parts, ...assistant.content.parts] }
        googleWireModelSlices.set(merged, [
          ...priorSlices,
          { messageIndex: index, partStart: previous.parts.length, partEnd: merged.parts.length },
        ])
        contents[contents.length - 1] = merged
      } else {
        const entry = assistant.content
        googleWireModelSlices.set(entry, [{ messageIndex: index, partStart: 0, partEnd: entry.parts.length }])
        contents.push(entry)
      }
      index += 1
      if (assistant.calls.length === 0) continue

      const pending = new Map(assistant.calls.map((call) => [call.id, call] as const))
      const resultByCallId = new Map<string, { responsePart: GeminiPart; fallbackMedia: GeminiPart[] }>()
      while (index < request.messages.length) {
        const resultMsg = request.messages[index]!
        if (resultMsg.role !== 'tool' && !resultMsg.toolResult) break
        const resultPath = `messages[${index}]`
        const { call: expectedCall, reference: ref } = matchHarnessToolResult(
          resultMsg, resultPath, id => pending.get(id), integrationError,
        )
        pending.delete(ref.callId)
        const projectedResult = projectContentParts(
          resultMsg.content,
          `${resultPath}.content`,
          partOptions,
        )
        const responsePayload: Record<string, unknown> = ref.isError
          ? { error: projectedResult.text || 'Tool execution failed.' }
          : { result: projectedResult.text }
        const functionResponseParts = multimodalFunctionResponse && projectedResult.mediaParts.length > 0
          ? projectedResult.mediaParts
          : undefined
        resultByCallId.set(expectedCall.id, {
          responsePart: {
            functionResponse: {
              ...(expectedCall.wireId ? { id: expectedCall.wireId } : {}),
              name: expectedCall.name,
              response: responsePayload,
              ...(functionResponseParts ? { parts: functionResponseParts } : {}),
            },
          },
          fallbackMedia: !multimodalFunctionResponse ? projectedResult.mediaParts : [],
        })
        index += 1
      }
      if (pending.size > 0) {
        integrationError(path, 'assistant tool transaction is missing one or more results.')
      }

      const responseParts: GeminiPart[] = []
      const fallbackMediaParts: GeminiPart[] = []
      for (const expectedCall of assistant.calls) {
        const settled = resultByCallId.get(expectedCall.id)!
        responseParts.push(settled.responsePart)
        fallbackMediaParts.push(...settled.fallbackMedia)
      }
      contents.push({ role: 'user', parts: responseParts })
      if (fallbackMediaParts.length > 0) {
        contents.push({
          role: 'user',
          parts: [{ text: 'Tool result image:' }, ...fallbackMediaParts],
        })
      }
      continue
    }
    integrationError(`${path}.role`, 'unsupported role.')
  }

  appendForkContext(Infinity)
  if (turnStartTargetIndex !== undefined) {
    if (!turnStartEmitted) {
      turnStartEmitted = true
      appendPlainUserParts(externalContextParts)
    }
  } else if (externalContextParts.length > 0) {
    if (lastRealUserContentIndex !== undefined) {
      const target = contents[lastRealUserContentIndex]!
      contents[lastRealUserContentIndex] = {
        role: 'user',
        parts: [...target.parts, ...externalContextParts],
      }
    } else if (contents[0]?.role === 'user' && contents[0].parts.every((part) => !part.functionResponse)) {
      contents[0] = { role: 'user', parts: [...externalContextParts, ...contents[0].parts] }
    } else {
      contents.unshift({ role: 'user', parts: [...externalContextParts] })
    }
  }
  appendStepContext(request.messages.length)
  if (request.trailingUserInstruction !== undefined) {
    if (typeof request.trailingUserInstruction !== 'string' || !request.trailingUserInstruction.trim()) {
      integrationError('trailingUserInstruction', 'expected a non-empty string.')
    }
    const previous = contents.at(-1)
    if (previous?.role === 'user' && previous.parts.every((part) => !part.functionResponse)) {
      contents[contents.length - 1] = {
        role: 'user',
        parts: [...previous.parts, { text: request.trailingUserInstruction }],
      }
    } else {
      contents.push({ role: 'user', parts: [{ text: request.trailingUserInstruction }] })
    }
  }
  if (contents.length === 0) integrationError('messages', 'request must contain at least one content turn.')

  const definitions = projectHarnessToolDefinitions(request.tools, integrationError, error => error.message)
  const functionDeclarations: GeminiFunctionDeclaration[] = projectGoogleFunctionDeclarations(definitions)
  const clientToolNames = definitions.map((definition) => definition.name)
  const hostedTools = projectGoogleHostedSearch(request.hostedTools ?? [], clientToolNames, config.provider)
  const wireTools: GeminiTool[] = [
    ...(functionDeclarations.length > 0 ? [{ functionDeclarations }] : []),
    ...hostedTools,
  ]

  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    hostMaxOutputTokens: request.maxOutputTokens,
    configuredMaxTokens: config.maxTokens,
  })
  const declared = config.provider === 'google' && isOfficialGoogleGenerateContentBaseUrl(config.baseUrl)
    ? resolveMainModelReasoningCapability({ backendType: 'native_agent', apiProvider: 'google', model, endpoint: config.baseUrl ?? null })
    : undefined
  const thinkingConfig = declared?.supportedTiers.length === 0 ? undefined : projectThinkingConfig(request, model)
  const admitsGoogleSampling = !shouldOmitGoogleTemperature('google', model)
  const includeTemperature = admitsGoogleSampling
    && typeof config.temperature === 'number'
    && Number.isFinite(config.temperature)
  const includeTopP = admitsGoogleSampling
    && typeof config.topP === 'number'
    && Number.isFinite(config.topP)
  const includeTopK = admitsGoogleSampling
    && typeof config.topK === 'number'
    && Number.isSafeInteger(config.topK)
    && config.topK >= 1
  const includeFrequencyPenalty = admitsGoogleSampling
    && !thinkingConfig
    && typeof config.frequencyPenalty === 'number'
    && Number.isFinite(config.frequencyPenalty)
  const includePresencePenalty = admitsGoogleSampling
    && !thinkingConfig
    && typeof config.presencePenalty === 'number'
    && Number.isFinite(config.presencePenalty)
  const finalOutputSchema = request.finalOutput
    ? (() => {
        assertObjectJsonSchema(request.finalOutput.jsonSchema)
        return {
          responseMimeType: 'application/json',
          responseJsonSchema: normalizeGoogleToolJsonSchema(
            request.finalOutput.jsonSchema as unknown as Readonly<Record<string, unknown>>,
          ),
        }
      })()
    : undefined

  const generationConfig = {
    ...(includeTemperature ? { temperature: config.temperature } : {}),
    ...(includeTopP ? { topP: config.topP } : {}),
    ...(includeTopK ? { topK: config.topK } : {}),
    ...(includeFrequencyPenalty ? { frequencyPenalty: config.frequencyPenalty } : {}),
    ...(includePresencePenalty ? { presencePenalty: config.presencePenalty } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(finalOutputSchema ?? {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
  }

  // Gemini Developer API (AI Studio) requires `includeServerSideToolInvocations: true`
  // when built-in `googleSearch` and client `functionDeclarations` are combined on
  // thinking-capable models. Vertex AI rejects `includeServerSideToolInvocations`
  // with HTTP 400 and uses standard `functionCallingConfig`, and rejects
  // `streamFunctionCallArguments` when built-in tools are present.
  const streamFunctionCallArguments = endpoint.isVertex
    && hostedTools.length === 0
    && Boolean(options?.streaming)
    && !options?.disableStreamFunctionCallArguments
  const toolConfig = functionDeclarations.length > 0
    ? !endpoint.isVertex && hostedTools.length > 0 && !isGoogleNonThinkingLegacyModel(model)
      ? { includeServerSideToolInvocations: true }
      : hostedTools.length === 0 || endpoint.isVertex
        ? {
            functionCallingConfig: {
              mode: 'AUTO' as const,
              ...(streamFunctionCallArguments ? { streamFunctionCallArguments: true } : {}),
            },
          }
        : undefined
    : undefined

  const serviceTierRoute = resolveGoogleServiceTierRoute(config)
  const serviceTier = projectGoogleServiceTier(
    request.speedTier,
    model,
    serviceTierRoute,
  )

  return {
    contents: endpoint.isVertex ? contents : uniqueInputNames(contents),
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(wireTools.length > 0 ? { tools: wireTools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    // Vertex AI routes Flex/Priority PayGo via HTTP headers and rejects body `serviceTier`.
    ...(!endpoint.isVertex && serviceTier ? { serviceTier } : {}),
    ...geminiCacheWriteControl(config, model),
    ...(!endpoint.isVertex && typeof config.store === 'boolean' ? { store: config.store } : {}),
  }
}

export function containsProjectedImage(contents: readonly GeminiContent[]): boolean {
  const isImage = (part: GeminiPart): boolean => Boolean((part.inlineData ?? part.fileData)?.mimeType?.startsWith('image/'))
    || Boolean(part.functionResponse?.parts?.some(isImage))
  return contents.some(content => content.parts.some(isImage))
}

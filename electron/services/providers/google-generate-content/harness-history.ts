// SPDX-License-Identifier: MPL-2.0
import {
  cloneFrozenJsonValue,
  isJsonObject,
  type HarnessContentPart,
  type HarnessExternalContext,
  type HarnessImagePart,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { isGoogleNonThinkingLegacyModel } from '@shared/providers/capabilities/google'
import { isProviderToolWireName } from '@shared/providers/providerToolProtocol'
import { verifiedImageDigest } from '../assets/verified-image-digest'
import { isRuntimePromptImageMediaType, parseRuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import { projectHarnessSystemInstructionText } from '../protocol/harness-model-primitives'
import { type ProviderContinuationScope } from '../protocol/provider-continuation'
import { isAllowedRemoteGeminiFileUri, projectGoogleHarnessFilePart } from './file-media'
import { googleWireImageSources, isGoogleBase64Image } from './image-upload'
import { readGoogleContinuation, readGoogleInteractionsContinuationAsParts, SKIP_THOUGHT_SIGNATURE_VALIDATOR } from './continuation'
import {
  type GeminiContent,
  type GeminiInlineData,
  type GeminiMediaResolution,
  type GeminiPart,
} from './wire-client'
import { integrationError, requiredIdentifier } from './harness-contract'

function textContent(content: readonly HarnessContentPart[], path: string): string {
  if (!Array.isArray(content)) integrationError(path, 'expected an array.')
  const chunks: string[] = []
  for (const [index, part] of content.entries()) {
    if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
      integrationError(`${path}[${index}]`, 'expected text content part.')
    }
    chunks.push(part.text)
  }
  return chunks.join('')
}

let nextInlineIdentity = 0

const inlineImageKeys = new WeakMap<object, string>()

export function inlineImageKey(node: object) {
  return inlineImageKeys.get(node)
}

const validatedInlineData = new WeakMap<HarnessImagePart['source'], GeminiInlineData>()

const DATA_URL_IMAGE_RE = /^data:(image\/(?:gif|jpeg|png|webp));base64,([a-z0-9+/]+={0,2})$/iu

function imagePartToInlineData(part: Readonly<HarnessImagePart>, path: string): GeminiInlineData {
  if (part.source.type === 'base64') {
    const cached = validatedInlineData.get(part.source)
    if (cached) return cached
    const digest = verifiedImageDigest(part)
    if (digest && isRuntimePromptImageMediaType(part.source.mediaType)) {
      const inline = Object.freeze({ mimeType: part.source.mediaType, data: part.source.data })
      inlineImageKeys.set(inline, `${inline.mimeType}:${digest}`)
      validatedInlineData.set(part.source, inline)
      return inline
    }
    const parsed = parseRuntimePromptImage({
      type: 'image',
      mediaType: part.source.mediaType,
      data: part.source.data,
      detail: part.detail ?? 'auto',
    })
    if (!parsed) integrationError(path, 'image bytes are not valid base64 image data.')
    const inline = Object.freeze({ mimeType: parsed.mediaType, data: parsed.data })
    if (Object.isFrozen(part.source) && Object.getOwnPropertyDescriptor(part.source, 'data')?.writable === false
        && Object.getOwnPropertyDescriptor(part.source, 'mediaType')?.writable === false) {
      inlineImageKeys.set(inline, `inline:${++nextInlineIdentity}`)
      validatedInlineData.set(part.source, inline)
    }
    return inline
  }
  if (part.source.type === 'url') {
    const match = DATA_URL_IMAGE_RE.exec(part.source.url.trim())
    const parsed = match
      ? parseRuntimePromptImage({
          type: 'image',
          mediaType: match[1]!.toLowerCase(),
          data: match[2]!,
          detail: part.detail ?? 'auto',
        })
      : null
    if (!parsed) integrationError(path, 'Google generateContent accepts base64 inline images only.')
    return Object.freeze({ mimeType: parsed.mediaType, data: parsed.data })
  }
  integrationError(path, 'unsupported image source.')
}

function projectGeminiMediaResolution(
  detail: HarnessImagePart['detail'],
  supportsPerPartResolution: boolean,
): GeminiMediaResolution | undefined {
  if (!supportsPerPartResolution) return undefined
  if (detail === 'low') return Object.freeze({ level: 'MEDIA_RESOLUTION_LOW' as const })
  if (detail === 'high') return Object.freeze({ level: 'MEDIA_RESOLUTION_HIGH' as const })
  if (detail === 'original') return Object.freeze({ level: 'MEDIA_RESOLUTION_ULTRA_HIGH' as const })
  return undefined
}

export interface GooglePartProjectionOptions {
  readonly isVertex: boolean
  readonly supportsPerPartResolution: boolean
  readonly supportsSlicing: boolean
  readonly defaultAutoVideoProcessing?: boolean
}

function projectGoogleImagePart(part: HarnessImagePart, path: string, options: GooglePartProjectionOptions): GeminiPart {
  const resolution = projectGeminiMediaResolution(part.detail, options.supportsPerPartResolution)
  const fields = resolution ? { mediaResolution: resolution } : {}
  if (part.source.type === 'url' && isAllowedRemoteGeminiFileUri(part.source.url, options.isVertex)) {
    if (!isRuntimePromptImageMediaType(part.source.mediaType)) integrationError(path, 'remote image requires a supported image MIME type.')
    return { fileData: { fileUri: part.source.url.trim(), mimeType: part.source.mediaType }, ...fields }
  }
  const projected = { inlineData: imagePartToInlineData(part, path), ...fields }
  if (isGoogleBase64Image(part)) googleWireImageSources.set(projected, part)
  return projected
}

export function projectContentParts(
  content: readonly HarnessContentPart[],
  path: string,
  options: GooglePartProjectionOptions = {
    isVertex: false,
    supportsPerPartResolution: false,
    supportsSlicing: false,
  },
): { text: string; parts: GeminiPart[]; mediaParts: GeminiPart[] } {
  if (!Array.isArray(content)) integrationError(path, 'expected an array.')
  const textChunks: string[] = []
  const parts: GeminiPart[] = []
  const mediaParts: GeminiPart[] = []
  for (const [index, part] of content.entries()) {
    if (!part || typeof part !== 'object') integrationError(`${path}[${index}]`, 'expected a content part object.')
    if (part.type === 'text') {
      if (typeof part.text !== 'string') integrationError(`${path}[${index}].text`, 'expected a string.')
      textChunks.push(part.text)
      if (part.text.length > 0) parts.push({ text: part.text })
      continue
    }
    if (part.type === 'image') {
      const imagePart = projectGoogleImagePart(part, `${path}[${index}]`, options)
      parts.push(imagePart)
      mediaParts.push(imagePart)
      continue
    }
    if (part.type === 'file') {
      const filePart = projectGoogleHarnessFilePart(part, `${path}[${index}]`, options)
      parts.push(filePart)
      mediaParts.push(filePart)
      continue
    }
    integrationError(`${path}[${index}].type`, 'unsupported content part.')
  }
  return { text: textChunks.join(''), parts, mediaParts }
}

export function projectSystemInstruction(request: Readonly<HarnessModelRequest>) {
  const text = projectHarnessSystemInstructionText(request, textContent, integrationError)
  if (text === undefined) return undefined
  // Split only at a real envelope boundary. Both parts keep system authority;
  // Interactions joins them with the original paragraph separator.
  const boundary = request.systemPromptCachePrefixLength
  const stable = boundary && request.systemPrompt?.slice(0, boundary).trim()
  if (stable && text.startsWith(stable + '\n\n')) {
    return { parts: [{ text: stable }, { text: text.slice(stable.length + 2) }] }
  }
  return { parts: [{ text }] }
}

export function projectExternalContextParts(
  contexts: readonly HarnessExternalContext[],
  options: GooglePartProjectionOptions,
): GeminiPart[] {
  if (!Array.isArray(contexts)) integrationError('context', 'expected an array.')
  if (contexts.length === 0) return []
  const parts: GeminiPart[] = []
  for (const [index, context] of contexts.entries()) {
    if (!context || typeof context !== 'object') integrationError(`context[${index}]`, 'expected an object.')
    const identity = context.label ?? context.id ?? `context-${index + 1}`
    const prefix = `[Harness external context ${JSON.stringify(identity)}]\n`
    const suffix = '\n[End Harness external context]\n'
    const projected = projectContentParts(
      context.content,
      `context[${index}].content`,
      options,
    )
    parts.push({ text: prefix }, ...projected.parts, { text: suffix })
  }
  return parts
}

function projectHistoricalToolCallArgs(call: Readonly<HarnessToolCall>, path: string): Record<string, unknown> {
  const name = requiredIdentifier(call.name, `${path}.name`)
  if (!isProviderToolWireName(name)) {
    integrationError(`${path}.name`, 'tool name is not valid on the provider wire.')
  }
  if (typeof call.argumentsJson !== 'string') {
    integrationError(`${path}.argumentsJson`, 'expected serialized JSON arguments.')
  }
  if (call.arguments !== null) {
    if (!isJsonObject(call.arguments)) {
      integrationError(`${path}.arguments`, 'expected a JSON object.')
    }
    return cloneFrozenJsonValue(call.arguments)
  }
  return { rawArguments: call.argumentsJson }
}

interface ProjectedAssistantCall {
  readonly id: string
  readonly name: string
  readonly wireId?: string
}

function isGeminiContinuationPart(value: unknown): value is GeminiPart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const part = value as Record<string, unknown>
  if (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string') return false
  if (part.thought !== undefined && typeof part.thought !== 'boolean') return false
  if (part.text !== undefined) return typeof part.text === 'string'
  if (part.functionCall !== undefined) {
    if (!isJsonObject(part.functionCall)) return false
    return typeof part.functionCall.name === 'string' && part.functionCall.name.trim().length > 0
  }
  if (part.toolCall !== undefined) {
    if (!isJsonObject(part.toolCall)) return false
    return typeof part.toolCall.toolType === 'string' && part.toolCall.toolType.trim().length > 0
  }
  if (part.toolResponse !== undefined) {
    if (!isJsonObject(part.toolResponse)) return false
    return typeof part.toolResponse.toolType === 'string' && part.toolResponse.toolType.trim().length > 0
  }
  if (part.executableCode !== undefined) return isJsonObject(part.executableCode)
  if (part.codeExecutionResult !== undefined) return isJsonObject(part.codeExecutionResult)
  if (part.inlineData !== undefined) return isJsonObject(part.inlineData)
  if (part.fileData !== undefined) return isJsonObject(part.fileData)
  return typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
}

export function projectAssistantMessage(
  message: Readonly<HarnessModelMessage>,
  path: string,
  scope: Readonly<ProviderContinuationScope>,
  interactionsScope: Readonly<ProviderContinuationScope>,
  model: string,
  options: GooglePartProjectionOptions,
): { content: GeminiContent; calls: ProjectedAssistantCall[] } {
  const seenExpectedIds = new Set<string>()
  const expectedCalls = (message.toolCalls ?? []).map((call, idx) => {
    const id = requiredIdentifier(call.id, `${path}.toolCalls[${idx}].id`)
    if (seenExpectedIds.has(id)) {
      integrationError(`${path}.toolCalls[${idx}].id`, 'duplicate tool call id.')
    }
    seenExpectedIds.add(id)
    return {
      id,
      name: requiredIdentifier(call.name, `${path}.toolCalls[${idx}].name`),
      args: projectHistoricalToolCallArgs(call, `${path}.toolCalls[${idx}]`),
    }
  })

  const continuation = readGoogleContinuation(message, scope)
  if (continuation && Array.isArray(continuation.parts) && continuation.parts.every(isGeminiContinuationPart)) {
    const callIds: string[] = []
    if (Array.isArray(continuation.toolCallIds)) {
      for (const entry of continuation.toolCallIds) {
        if (typeof entry === 'string') callIds.push(entry)
      }
    }
    const calls: ProjectedAssistantCall[] = []
    let fcIndex = 0
    for (const part of continuation.parts) {
      if (!part.functionCall?.name) continue
      const mappedId = callIds[fcIndex] ?? expectedCalls[fcIndex]?.id ?? part.functionCall.id ?? `google_call_${fcIndex}`
      const wireId = typeof part.functionCall.id === 'string' && part.functionCall.id.trim()
        ? part.functionCall.id.trim()
        : undefined
      calls.push({ id: mappedId, name: part.functionCall.name, ...(wireId ? { wireId } : {}) })
      fcIndex += 1
    }
    if (calls.length === expectedCalls.length && calls.every((c, i) => c.id === expectedCalls[i]!.id && c.name === expectedCalls[i]!.name)) {
      return {
        content: {
          role: 'model',
          parts: cloneFrozenJsonValue(continuation.parts as unknown as JsonObject[]) as unknown as GeminiPart[],
        },
        calls,
      }
    }
  }

  const interactionsContinuation = readGoogleInteractionsContinuationAsParts(message, interactionsScope)
  if (interactionsContinuation) {
    const calls: ProjectedAssistantCall[] = []
    let fcIndex = 0
    for (const part of interactionsContinuation.parts) {
      if (!part.functionCall?.name) continue
      const expected = expectedCalls[fcIndex]
      const wireId = interactionsContinuation.wireCallIds[fcIndex]
      calls.push({ id: expected?.id ?? wireId ?? `google_call_${fcIndex}`, name: part.functionCall.name, ...(wireId ? { wireId } : {}) })
      fcIndex += 1
    }
    if (calls.length === expectedCalls.length && calls.every((c, i) => c.id === expectedCalls[i]!.id && c.name === expectedCalls[i]!.name)) {
      return {
        content: {
          role: 'model',
          parts: cloneFrozenJsonValue(interactionsContinuation.parts as unknown as JsonObject[]) as unknown as GeminiPart[],
        },
        calls,
      }
    }
  }

  const projected = projectContentParts(message.content, `${path}.content`, options)
  const parts: GeminiPart[] = [...projected.parts]
  const calls: ProjectedAssistantCall[] = []
  const skipValidator = !isGoogleNonThinkingLegacyModel(model)
  for (const [callIndex, call] of expectedCalls.entries()) {
    parts.push({
      functionCall: {
        name: call.name,
        args: call.args,
      },
      ...(callIndex === 0 && skipValidator ? { thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR } : {}),
    })
    calls.push({ id: call.id, name: call.name })
  }
  if (parts.length === 0) parts.push({ text: '' })
  return { content: { role: 'model', parts }, calls }
}

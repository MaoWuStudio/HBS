// SPDX-License-Identifier: MPL-2.0
import { withWireImageDimensions } from '../protocol/provider-request-manifest'
import { createHash } from 'node:crypto'
import { isJsonObject, serializeCanonicalJson, type HarnessModelMessage, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { normalizeCanonicalModelSlug } from '@shared/providers/modelIdentity'
import { readProviderContinuation, type ProviderContinuationScope } from '../protocol/provider-continuation'
import { providerWireJsonChunks } from '../protocol/provider-wire-json'
import type { GeminiGenerateContentRequest, GeminiPart } from '../google-generate-content/wire-client'
import { SKIP_THOUGHT_SIGNATURE_VALIDATOR } from '../google-generate-content/continuation'
import { googleWireModelSlices } from '../google-generate-content/harness-model'
import { googleWireImageSources, type GoogleBase64Image } from '../google-generate-content/image-upload'

type Step = Record<string, unknown>

export function wireHash(value: unknown): string {
  const hash = createHash('sha256')
  for (const chunk of providerWireJsonChunks(value)) hash.update(chunk)
  return hash.digest('hex')
}

export function publicOutputKey(text: string, calls: readonly { id: string; name: string; arguments: JsonObject | null; argumentsJson: string }[]) {
  return wireHash([text, calls.map(call => [call.id, call.name, call.arguments ? serializeCanonicalJson(call.arguments) : call.argumentsJson])])
}

function messageKey(message: HarnessModelMessage) {
  if (!message.content.every(part => part.type === 'text')) return undefined
  return publicOutputKey(message.content.map(part => part.text).join(''), message.toolCalls ?? [])
}

const INTERACTION_DOCUMENT_MIMES = new Set([
  'application/pdf',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
])

function projectMediaProcessing(
  part: GeminiPart,
  type: 'image' | 'audio' | 'video' | 'document',
  modelId: string,
): Step | string | undefined | null {
  const hasDoc = Boolean(part.documentMetadata || part.spreadsheetMetadata)
  const hasAudio = Boolean(part.audioMetadata)
  const hasVideo = Boolean(part.videoMetadata || part.mediaProcessing)
  if (!hasDoc && !hasAudio && !hasVideo) return undefined
  if (type === 'document' && !hasAudio && !hasVideo) {
    return {
      type: 'static',
      ...(part.documentMetadata ? {
        page_options: {
          ...(part.documentMetadata.startPage !== undefined ? { start_page: part.documentMetadata.startPage } : {}),
          ...(part.documentMetadata.endPage !== undefined ? { end_page: part.documentMetadata.endPage } : {}),
          ...(part.documentMetadata.contentLayers?.length
            ? { content_layers: part.documentMetadata.contentLayers.map(layer => layer.toLowerCase()) }
            : {}),
        },
      } : {}),
      ...(part.spreadsheetMetadata ? {
        spreadsheet_options: {
          ...(part.spreadsheetMetadata.sheetIndex !== undefined ? { sheet_index: part.spreadsheetMetadata.sheetIndex } : {}),
          ...(part.spreadsheetMetadata.visibleCells !== undefined ? { visible_cells: part.spreadsheetMetadata.visibleCells } : {}),
          ...(part.spreadsheetMetadata.contentLayers?.length
            ? { content_layers: part.spreadsheetMetadata.contentLayers.map(layer => layer.toLowerCase()) }
            : {}),
        },
      } : {}),
    }
  }
  if (type === 'audio' && !hasDoc && !hasVideo && part.audioMetadata) {
    return {
      type: 'static',
      ...(part.audioMetadata.startOffset !== undefined ? { start_offset: part.audioMetadata.startOffset } : {}),
      ...(part.audioMetadata.endOffset !== undefined ? { end_offset: part.audioMetadata.endOffset } : {}),
    }
  }
  if (type === 'video' && !hasDoc && !hasAudio) {
    if (part.videoMetadata) {
      if (part.mediaProcessing === 'AGENTIC' || part.mediaProcessing === 'AUTO') return null
      // Cloud Interactions static video processing options support Helium, Hydrogen, Neon, and Carbon, not Argon.
      if (normalizeCanonicalModelSlug(modelId) === 'gemini-4-argon') return null
      return {
        type: 'static',
        ...(part.videoMetadata.startOffset !== undefined ? { start_offset: part.videoMetadata.startOffset } : {}),
        ...(part.videoMetadata.endOffset !== undefined ? { end_offset: part.videoMetadata.endOffset } : {}),
        ...(part.videoMetadata.fps !== undefined ? { fps: part.videoMetadata.fps } : {}),
        ...(part.videoMetadata.contentLayers?.length
          ? { content_layers: part.videoMetadata.contentLayers.map(layer => layer.toLowerCase()) }
          : {}),
      }
    }
    return part.mediaProcessing?.toLowerCase()
  }
  return null
}

function content(part: GeminiPart, modelId: string): Step | undefined {
  if (typeof part.text === 'string') return part.text.length > 0 ? { type: 'text', text: part.text } : undefined
  const media = part.fileData ?? part.inlineData
  if (!media) return undefined
  const mime = media.mimeType
  const type = mime?.startsWith('image/') ? 'image' : mime?.startsWith('audio/') ? 'audio'
    : mime?.startsWith('video/') ? 'video' : mime && INTERACTION_DOCUMENT_MIMES.has(mime) ? 'document' : undefined
  if (!type || (type === 'audio' && part.mediaResolution)) return undefined
  const processing = projectMediaProcessing(part, type, modelId)
  if (processing === null) return undefined
  return {
    type, mime_type: mime,
    ...(type === 'video' && media.displayName ? { name: media.displayName } : {}),
    ...(processing !== undefined ? { processing } : {}),
    ...(part.mediaResolution ? { resolution: part.mediaResolution.level.replace('MEDIA_RESOLUTION_', '').toLowerCase() } : {}),
    ...('data' in media ? { data: media.data } : { uri: media.fileUri }),
  }
}

function isEmptyTextItem(value: unknown): boolean {
  return isJsonObject(value) && value.type === 'text' && (typeof value.text !== 'string' || value.text.length === 0)
}

function replaySteps(message: HarnessModelMessage, scope: ProviderContinuationScope): readonly JsonObject[] | undefined {
  const native = readProviderContinuation(message, scope)
  if (!native || native.publicOutputKey !== messageKey(message) || !Array.isArray(native.steps)) return undefined
  const allowed = ['thought', 'model_output', 'function_call', 'google_search_call', 'google_search_result', 'processing_call', 'processing_result']
  if (!native.steps.every((s): s is JsonObject => isJsonObject(s) && typeof s.type === 'string' && allowed.includes(s.type))) {
    return undefined
  }
  const sanitized: JsonObject[] = []
  for (const step of native.steps) {
    if (step.type === 'model_output' && Array.isArray(step.content)) {
      const filtered = step.content.filter(item => !isEmptyTextItem(item))
      if (filtered.length === 0) continue
      sanitized.push(filtered.length === step.content.length ? step : { ...step, content: filtered })
      continue
    }
    if (step.type === 'thought' && Array.isArray(step.summary)) {
      const filtered = step.summary.filter(item => !isEmptyTextItem(item))
      if (filtered.length === 0) {
        const rest = { ...step }
        delete rest.summary
        sanitized.push(rest)
      } else {
        sanitized.push(filtered.length === step.summary.length ? step : { ...step, summary: filtered })
      }
      continue
    }
    sanitized.push(step)
  }
  return sanitized.length > 0 ? sanitized : undefined
}

export function projectInteraction(request: HarnessModelRequest, wire: GeminiGenerateContentRequest, scope: ProviderContinuationScope, previousMessageCount?: number) {
  const input: Step[] = []
  const images: { block: Step; source: GoogleBase64Image }[] = []
  const projectContent = (part: GeminiPart) => {
    const block = content(part, scope.modelId)
    const source = googleWireImageSources.get(part)
    if (block && source) images.push({ block: withWireImageDimensions(block, source), source })
    return block
  }
  const assistants = request.messages.map((message, index) => ({ message, index })).filter(entry => entry.message.role === 'assistant')
  let boundary: { start: number; end: number; imageEnd: number; publicKey?: string } | undefined
  let assistantIndex = 0
  let pending: readonly string[] = []
  const projectPartsSlice = (
    parts: readonly GeminiPart[],
    assistant: { message: HarnessModelMessage; index: number } | undefined,
  ): boolean => {
    const start = input.length
    const ids = assistant?.message.toolCalls?.map(call => call.id) ?? []
    const native = assistant && replaySteps(assistant.message, scope)
    if (assistant) pending = native ? native.filter(step => step.type === 'function_call').map(step => String(step.id)) : ids
    if (native) {
      input.push(...native)
    } else {
      let blocks: Step[] = []
      const flush = () => {
        if (blocks.length) input.push({ type: assistant ? 'model_output' : 'user_input', content: blocks })
        blocks = []
      }
      let callIndex = 0
      let resultIndex = 0
      for (const part of parts) {
        // A signature on a server tool or code block cannot stand in for that block.
        // Replay it on its native protocol when no lossless Step mapping exists.
        if (part.toolCall || part.toolResponse || 'executableCode' in part || 'codeExecutionResult' in part) return false
        // Unsigned historical function calls rely on GenerateContent's validator sentinel,
        // which Interactions steps cannot represent; replay on GenerateContent instead.
        if (part.thoughtSignature === SKIP_THOUGHT_SIGNATURE_VALIDATOR) return false
        if (part.thought || part.thoughtSignature) {
          flush()
          const thoughtText = part.thought && typeof part.text === 'string' && part.text.length > 0
            ? part.text
            : undefined
          const previousThought = input.at(-1)
          if (previousThought?.type === 'thought' && !previousThought.signature) {
            if (thoughtText) {
              const existingSummary = Array.isArray(previousThought.summary)
                ? previousThought.summary as Array<{ type?: unknown; text?: unknown }>
                : []
              const lastSummary = existingSummary.at(-1)
              if (lastSummary && lastSummary.type === 'text' && typeof lastSummary.text === 'string') {
                lastSummary.text = `${lastSummary.text}${thoughtText}`
              } else {
                previousThought.summary = [...existingSummary, { type: 'text', text: thoughtText }]
              }
            }
            if (part.thoughtSignature) {
              previousThought.signature = part.thoughtSignature
            }
          } else if (thoughtText || part.thoughtSignature) {
            input.push({
              type: 'thought',
              ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
              ...(thoughtText ? { summary: [{ type: 'text', text: thoughtText }] } : {}),
            })
          }
          if (part.thought || Object.keys(part).every(key => key === 'thoughtSignature' || (key === 'text' && !part.text))) continue
        }
        if (Object.keys(part).length > 0 && Object.keys(part).every(key => key === 'text' && !part.text)) continue
        if (part.functionCall) {
          flush()
          input.push({ type: 'function_call', id: ids[callIndex++], name: part.functionCall.name, arguments: part.functionCall.args ?? {} })
        } else if (part.functionResponse) {
          flush()
          const response = part.functionResponse
          const isError = Object.hasOwn(response.response, 'error')
          const text = response.response[isError ? 'error' : 'result']
          const media = (response.parts ?? []).map(projectContent)
          if (media.some(block => !block)) return false
          const resultItems = [...(typeof text === 'string' && text.length > 0 ? [{ type: 'text', text }] : []), ...media]
          const result = scope.provider === 'google-vertex' && media.length === 0
            ? (typeof text === 'string' && text.length > 0 ? { [isError ? 'error' : 'result']: text } : {})
            : (resultItems.length > 0 ? resultItems : {})
          input.push({ type: 'function_result', call_id: pending[resultIndex++], name: response.name,
            ...(isError ? { is_error: true } : {}),
            result })
        } else {
          const block = projectContent(part)
          if (!block) return false
          blocks.push(block)
        }
      }
      flush()
      if (input.length === start) return false
    }
    if (assistant && assistant.index === previousMessageCount) {
      boundary = { start, end: input.length, imageEnd: images.length, publicKey: messageKey(assistant.message) }
    }
    return true
  }
  for (const entry of wire.contents) {
    if (entry.role === 'model') {
      const slices = googleWireModelSlices.get(entry)
      if (slices && slices.length > 0) {
        for (const slice of slices) {
          const msg = request.messages[slice.messageIndex]
          if (!msg || msg.role !== 'assistant') return undefined
          if (!projectPartsSlice(entry.parts.slice(slice.partStart, slice.partEnd), { message: msg, index: slice.messageIndex })) {
            return undefined
          }
          assistantIndex += 1
        }
        continue
      }
      const assistant = assistants[assistantIndex++]
      if (!projectPartsSlice(entry.parts, assistant)) return undefined
      continue
    }
    if (!projectPartsSlice(entry.parts, undefined)) return undefined
  }
  const generation = wire.generationConfig
  const thinking = generation?.thinkingConfig
  const tools: Step[] = []
  for (const tool of wire.tools ?? []) {
    if ('googleSearch' in tool) tools.push({ type: 'google_search' })
    else for (const fn of tool.functionDeclarations) tools.push({
      type: 'function', name: fn.name, ...(fn.description !== undefined ? { description: fn.description } : {}), parameters: fn.parametersJsonSchema,
    })
  }
  const generationConfig = {
    ...(generation?.temperature !== undefined ? { temperature: generation.temperature } : {}),
    ...(generation?.maxOutputTokens !== undefined ? { max_output_tokens: generation.maxOutputTokens } : {}),
    ...(thinking?.thinkingLevel ? { thinking_level: thinking.thinkingLevel.toLowerCase() } : {}),
    ...(thinking?.includeThoughts !== undefined ? { thinking_summaries: thinking.includeThoughts ? 'auto' : 'none' } : {}),
  }
  const settings = {
    model: scope.modelId, stream: true, store: true,
    ...(wire.systemInstruction ? { system_instruction: wire.systemInstruction.parts.map(p => p.text).join('\n\n') } : {}),
    ...(tools.length ? { tools } : {}),
    ...(Object.keys(generationConfig).length ? { generation_config: generationConfig } : {}),
  }
  return { settings, ...(wire.serviceTier ? { serviceTier: wire.serviceTier } : {}), input, boundary, images }
}

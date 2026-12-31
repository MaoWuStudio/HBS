// SPDX-License-Identifier: MPL-2.0
import type { GeminiFunctionCall } from '@hongbaoshu/ai'
import { SseLines } from '@hongbaoshu/ai'
import { parseProviderErrorBody, providerErrorDetail } from '@shared/providers/provider-error-body'
import { vertexServiceTierHeaders } from '@shared/providers/googleServiceTier'
import { googleProtocolError, parseGoogleRetryInfoDelayMs } from './protocol-error'
import { beginGoogleRateRequest, chatRateScope, observeRateLimitFetch } from '../usage/provider-rate-observations'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { modelRequestFetch, resolveProviderHostFetch } from '../protocol/host-fetch'
import { observeProviderFetch, type ProviderTransportProgress } from '../protocol/provider-request-manifest-observer'
import { providerRetryAfterMs } from '../protocol/provider-request-failure'
import { providerWireJsonChunks } from '../protocol/provider-wire-json'
import { setImmediate as yieldToMain } from 'node:timers/promises'

import type { ProviderConfig } from '../../ai/types'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'
import { getProviderResponseRecordingFetch, type ProviderResponseRecordingContext } from '../diagnostics/provider-response-recording'
import { observeVertexGenerateContent, type VertexRequestContext } from './vertex-support'
import type { ProviderRequestPromptTokenCount } from '../protocol/provider-request-manifest'
import {
  isGoogleVertexRoute,
  resolveGoogleGenerateContentEndpoint,
  type ResolvedGoogleGenerateContentEndpoint,
} from './endpoint'

const PROVIDER_TOKEN_COUNT_TIMEOUT_MS = 4_000
const GEMINI_UPLOADED_FILE_CACHE_TTL_MS = 47 * 60 * 60 * 1_000
const GEMINI_FILE_PROCESSING_POLL_MS = 1_000
export const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20'

export class GeminiFileProcessingError extends Error {}

interface CachedGeminiUploadedFile {
  readonly fileUri: string
  readonly mimeType: string
  readonly expiresAt: number
}

const uploadedGeminiFilesCache = new Map<string, CachedGeminiUploadedFile>()

function uploadCacheKey(origin: string, credential: string | undefined, sha256: string, mimeType: string): string {
  const principal = credential ? createHash('sha256').update(credential).digest('hex') : 'keyless'
  return [origin, principal, sha256, mimeType].join(':')
}

export function peekGeminiUploadedFileCache(origin: string, credential: string | undefined, sha256: string, mimeType: string) {
  const cached = uploadedGeminiFilesCache.get(uploadCacheKey(origin, credential, sha256, mimeType))
  return cached && cached.expiresAt > Date.now() ? cached : undefined
}

export function invalidateGeminiUploadedFileByUri(fileUri: string): boolean {
  let removed = false
  for (const [key, cached] of uploadedGeminiFilesCache) {
    if (cached.fileUri === fileUri) removed = uploadedGeminiFilesCache.delete(key) || removed
  }
  return removed
}

export function clearGeminiUploadedFilesCacheForTesting(): void {
  uploadedGeminiFilesCache.clear()
}

export interface GeminiInlineData {
  readonly mimeType: string
  readonly data: string
  readonly displayName?: string
}

export interface GeminiFileData {
  readonly fileUri: string
  readonly mimeType?: string
  readonly displayName?: string
}

export type GeminiDocumentContentLayer = 'PAGE_IMAGE' | 'PAGE_TEXT'
export type GeminiSpreadsheetContentLayer = 'DATA' | 'FORMULAS' | 'VISUAL'
export type GeminiVideoContentLayer = 'FRAMES' | 'AUDIO' | 'TRANSCRIPT'
export type GeminiMediaProcessing = 'AUTO' | 'STATIC' | 'AGENTIC'

export interface GeminiDocumentMetadata {
  readonly startPage?: number
  readonly endPage?: number
  readonly contentLayers?: readonly GeminiDocumentContentLayer[]
}

export interface GeminiSpreadsheetMetadata {
  readonly sheetIndex?: number
  readonly visibleCells?: string
  readonly contentLayers?: readonly GeminiSpreadsheetContentLayer[]
}

export interface GeminiAudioMetadata {
  readonly startOffset?: string
  readonly endOffset?: string
}

export interface GeminiVideoMetadata {
  readonly startOffset?: string
  readonly endOffset?: string
  readonly fps?: number
  readonly contentLayers?: readonly GeminiVideoContentLayer[]
}

export interface GeminiFunctionResponse {
  readonly id?: string
  readonly name: string
  readonly response: Record<string, unknown>
  readonly parts?: readonly GeminiPart[]
}

export interface GeminiServerToolCall {
  readonly id?: string
  readonly toolType: string
  readonly args?: Record<string, unknown>
  readonly toolName?: string
}

export interface GeminiServerToolResponse {
  readonly id?: string
  readonly toolType: string
  readonly response?: Record<string, unknown>
  readonly toolName?: string
}

export type GeminiMediaResolutionLevel =
  | 'MEDIA_RESOLUTION_LOW'
  | 'MEDIA_RESOLUTION_MEDIUM'
  | 'MEDIA_RESOLUTION_HIGH'
  | 'MEDIA_RESOLUTION_ULTRA_HIGH'

export interface GeminiMediaResolution {
  readonly level: GeminiMediaResolutionLevel
}

export interface GeminiPart {
  readonly text?: string
  readonly thought?: boolean
  readonly thoughtSignature?: string
  readonly inlineData?: GeminiInlineData
  readonly fileData?: GeminiFileData
  readonly mediaResolution?: GeminiMediaResolution
  readonly mediaProcessing?: GeminiMediaProcessing
  readonly documentMetadata?: GeminiDocumentMetadata
  readonly spreadsheetMetadata?: GeminiSpreadsheetMetadata
  readonly audioMetadata?: GeminiAudioMetadata
  readonly videoMetadata?: GeminiVideoMetadata
  readonly functionCall?: GeminiFunctionCall
  readonly functionResponse?: GeminiFunctionResponse
  readonly toolCall?: GeminiServerToolCall
  readonly toolResponse?: GeminiServerToolResponse
}

export interface GeminiContent {
  readonly role: 'user' | 'model'
  readonly parts: readonly GeminiPart[]
}

export interface GeminiFunctionDeclaration {
  readonly name: string
  readonly description?: string
  readonly parametersJsonSchema: Record<string, unknown>
}

export type GeminiTool =
  | Readonly<{ functionDeclarations: readonly GeminiFunctionDeclaration[] }>
  | Readonly<{ googleSearch: Record<string, never> }>

/**
 * Gemini thinking configuration: Gemini 3+ uses `thinkingLevel`, while
 * compatible Gemini 2.5 models use `thinkingBudget`.
 */
export interface GeminiThinkingConfig {
  readonly includeThoughts?: boolean
  readonly thinkingLevel?: string
  readonly thinkingBudget?: number
}

export interface GeminiGenerationConfig {
  readonly temperature?: number
  readonly topP?: number
  readonly topK?: number
  readonly frequencyPenalty?: number
  readonly presencePenalty?: number
  readonly maxOutputTokens?: number
  readonly responseMimeType?: string
  readonly responseJsonSchema?: Record<string, unknown>
  readonly thinkingConfig?: GeminiThinkingConfig
}

export interface GeminiToolConfig {
  readonly functionCallingConfig?: Readonly<{
    mode: 'AUTO' | 'ANY' | 'NONE' | 'VALIDATED'
    allowedFunctionNames?: readonly string[]
    streamFunctionCallArguments?: boolean
  }>
  readonly includeServerSideToolInvocations?: boolean
}

export interface GeminiGenerateContentRequest {
  readonly contents: readonly GeminiContent[]
  readonly systemInstruction?: Readonly<{ parts: readonly Readonly<{ text: string }>[] }>
  readonly tools?: readonly GeminiTool[]
  readonly toolConfig?: GeminiToolConfig
  readonly generationConfig?: GeminiGenerationConfig
  readonly serviceTier?: 'standard' | 'flex' | 'priority'
  readonly cacheControl?: Readonly<{ mode: 'OFF' }>
  readonly continuationToken?: string
  readonly store?: boolean
}

// Blob joins its immutable parts without constructing a contiguous JS string.
async function encodeGeminiBody(request: GeminiGenerateContentRequest, signal: AbortSignal, wire: unknown = request): Promise<string | Blob> {
  let inlineChars = 0
  const count = (part: GeminiPart) => {
    inlineChars += part.inlineData?.data.length ?? 0
    part.functionResponse?.parts?.forEach(count)
  }
  for (const message of request.contents) message.parts.forEach(count)
  if (inlineChars <= 4 * 1024 * 1024) return JSON.stringify(wire)
  return encodeChunkedGoogleJson(wire, signal)
}

function countInteractionInlineChars(value: unknown): number {
  if (Array.isArray(value)) {
    let sum = 0
    for (const item of value) sum += countInteractionInlineChars(item)
    return sum
  }
  if (!isRecord(value)) return 0
  let sum = typeof value.data === 'string' && typeof value.type === 'string' ? value.data.length : 0
  if (Array.isArray(value.content)) sum += countInteractionInlineChars(value.content)
  if (Array.isArray(value.result)) sum += countInteractionInlineChars(value.result)
  return sum
}

async function encodeInteractionBody(body: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<string | Blob> {
  if (countInteractionInlineChars(body.input) <= 4 * 1024 * 1024) return JSON.stringify(body)
  return encodeChunkedGoogleJson(body, signal)
}

function createSliceBlob(chunks: string[]): Blob {
  return new Blob(chunks.length <= 1 ? chunks : [chunks.join('')])
}

async function encodeChunkedGoogleJson(wire: unknown, signal: AbortSignal): Promise<Blob> {
  const blobs: Blob[] = []
  let chunks: string[] = []
  let units = 0
  for (const chunk of providerWireJsonChunks(wire)) {
    chunks.push(chunk)
    units += chunk.length
    if (units >= 256 * 1024) {
      blobs.push(createSliceBlob(chunks))
      chunks = []
      units = 0
      await yieldToMain()
      signal.throwIfAborted()
    }
  }
  if (chunks.length > 0) {
    blobs.push(createSliceBlob(chunks))
  }
  return new Blob(blobs, { type: 'application/json' })
}

export interface GeminiGroundingSegment {
  readonly partIndex?: number
  readonly startIndex?: number
  readonly endIndex?: number
  readonly text?: string
}

export interface GeminiGroundingSupport {
  readonly segment?: GeminiGroundingSegment
  readonly groundingChunkIndices?: readonly number[]
}

export interface GeminiGroundingChunk {
  readonly web?: Readonly<{ uri?: string; url?: string; title?: string }>
  readonly retrievedContext?: Readonly<{ uri?: string; url?: string; title?: string; text?: string }>
}

export interface GeminiGroundingMetadata {
  readonly webSearchQueries?: readonly string[]
  readonly groundingChunks?: readonly GeminiGroundingChunk[]
  readonly groundingSupports?: readonly GeminiGroundingSupport[]
  readonly searchEntryPoint?: Readonly<Record<string, unknown>>
}

export interface GeminiCandidate {
  readonly content?: Readonly<{ role?: string; parts?: readonly GeminiPart[] }>
  readonly finishReason?: string
  readonly finishMessage?: string
  readonly groundingMetadata?: GeminiGroundingMetadata
  readonly continuationToken?: string
}

export interface GeminiUsageMetadata {
  readonly promptTokenCount?: number
  readonly initialPromptTokenCount?: number
  readonly candidatesTokenCount?: number
  readonly thoughtsTokenCount?: number
  readonly cachedContentTokenCount?: number
  readonly toolUsePromptTokenCount?: number
  readonly totalTokenCount?: number
}

export interface GeminiGenerateContentResponse {
  readonly candidates?: readonly GeminiCandidate[]
  readonly promptFeedback?: Readonly<{ blockReason?: string; blockReasonMessage?: string }>
  readonly usageMetadata?: GeminiUsageMetadata
  readonly modelVersion?: string
  readonly responseId?: string
}

interface GoogleInferenceOptions extends VertexRequestContext {
  readonly signal: AbortSignal
  readonly vertexSharedRequestType?: 'priority' | 'flex'
  readonly onTransportProgress?: ProviderTransportProgress
}

export interface GoogleGenerateContentTransport {
  readonly endpoint: ResolvedGoogleGenerateContentEndpoint
  readonly sharedHostFetch?: typeof fetch
  streamInteractions(
    body: Readonly<Record<string, unknown>>,
    options: GoogleInferenceOptions,
  ): AsyncIterable<Record<string, unknown>>
  generateContent(
    request: GeminiGenerateContentRequest,
    options: GoogleInferenceOptions,
  ): Promise<GeminiGenerateContentResponse>
  streamGenerateContent(
    request: GeminiGenerateContentRequest,
    options: GoogleInferenceOptions,
  ): AsyncIterable<GeminiGenerateContentResponse>
  countTokens(
    request: GeminiGenerateContentRequest,
    options: Readonly<{ signal: AbortSignal }>,
  ): Promise<ProviderRequestPromptTokenCount | undefined>
  uploadFile(
    input: Readonly<({ bytes: Uint8Array; sha256?: string } | { base64: string; byteLength: number; sha256: string } | { handle: import('node:fs/promises').FileHandle; byteLength: number; sha256: string }) & {
      mimeType: string
      displayName?: string
    }>,
    options: Readonly<{ signal: AbortSignal; recording?: ProviderResponseRecordingContext }>,
  ): Promise<Readonly<{ fileUri: string; mimeType: string }>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** These are cumulative snapshots for one interaction, never per-step charges. */
export function interactionFrameUsage(frame: Record<string, unknown>) {
  const usage = frame.event_type === 'step.delta' && isRecord(frame.metadata)
    ? frame.metadata.total_usage
    : isRecord(frame.interaction) && isRecord(frame.interaction.usage) ? frame.interaction.usage : frame.usage
  return isRecord(usage) ? usage : undefined
}

async function buildGoogleHttpError(response: Response): Promise<Error> {
  const rawText = await response.text().catch(() => '')
  const parsed = parseProviderErrorBody(rawText)
  const normalized = Array.isArray(parsed) ? parsed[0] : parsed
  const errorDetail = providerErrorDetail(parsed)
  const message = (errorDetail && typeof errorDetail.message === 'string' && errorDetail.message.trim())
    || rawText.trim()
    || `Google Gemini API error (${response.status})`
  const retryAfterMs = providerRetryAfterMs(response.headers) ?? parseGoogleRetryInfoDelayMs(errorDetail)
  return Object.assign(new Error(message), {
    status: response.status,
    ...(errorDetail ? { error: errorDetail } : {}),
    ...(isRecord(normalized) ? { body: normalized } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
}

async function* parseSseJsonFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const lines = new SseLines()
  let dataLines: string[] = []

  const flushFrame = (): Record<string, unknown> | undefined => {
    if (dataLines.length === 0) return undefined
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (!payload || payload === '[DONE]') return undefined
    const parsed: unknown = JSON.parse(payload)
    if (!isRecord(parsed)) {
      throw new TypeError('Google Gemini SSE chunk must be a JSON object.')
    }
    return parsed
  }

  const processLine = (line: string): Record<string, unknown> | undefined => {
    if (line === '') return flushFrame()
    if (line.startsWith(':')) return undefined
    if (line.startsWith('data:')) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
    return undefined
  }

  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      for (const line of lines.read(done ? undefined : value)) {
        const frame = processLine(line)
        if (frame) yield frame
      }
      if (done) break
    }
    const trailing = flushFrame()
    if (trailing) yield trailing
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export interface CreateGoogleGenerateContentTransportOptions {
  readonly vertexAuthFetch?: typeof fetch
}

export function createGoogleGenerateContentTransport(
  config: Readonly<ProviderConfig>,
  overrideModel?: string,
  baseFetchImpl?: typeof fetch,
  options?: Readonly<CreateGoogleGenerateContentTransportOptions>,
): GoogleGenerateContentTransport | null {
  const credential = config.authToken || config.apiKey
  if (!credential && !config.keyless && !config.providerFetch) return null

  const endpoint = resolveGoogleGenerateContentEndpoint(config, overrideModel)
  const rawFetch = modelRequestFetch(config, config.providerFetch ?? resolveProviderHostFetch(baseFetchImpl))
  const isVertex = isGoogleVertexRoute(config)
  const secrets = [config.apiKey, config.authToken].filter((value): value is string => typeof value === 'string')
  const vertexFetch = isVertex && !options?.vertexAuthFetch
    ? createGoogleVertexFetch(credential ?? '', endpoint.canonicalEndpoint, rawFetch)
    : undefined
  const authFetch: typeof fetch = isVertex
    ? (options?.vertexAuthFetch ?? ((input, init) => vertexFetch!(input, init, (headers) => {
        const minted = headers.get('authorization')?.replace(/^Bearer\s+/iu, '')
        if (minted && !secrets.includes(minted)) secrets.push(minted)
      })))
    : rawFetch

  const resolveFetch = (recording?: ProviderResponseRecordingContext): typeof fetch => {
    if (!recording) return authFetch
    return getProviderResponseRecordingFetch(recording, authFetch, secrets) ?? authFetch
  }

  const inferenceFetch = ({ recording, onTransportProgress }: GoogleInferenceOptions, request?: GeminiGenerateContentRequest) => {
    const transport = resolveFetch(recording && request ? { ...recording, nativeGenerationConfig: request.generationConfig } : recording)
    const scope = recording && chatRateScope(config, recording.sessionId, recording.model)
    const observed = observeProviderFetch(scope ? observeRateLimitFetch(transport, scope) : transport, onTransportProgress)
    let report: ((input: unknown) => void) | undefined
    return {
      fetch: (input: Parameters<typeof fetch>[0], init: RequestInit) => {
        if (scope && !init.signal?.aborted) report = beginGoogleRateRequest(scope)
        return observed(input, init)
      },
      usage: (input: unknown) => report?.(input),
    }
  }

  const nonVertexAuthHeaders: Record<string, string> = !isVertex
    ? config.apiKey
      ? { 'x-goog-api-key': config.apiKey }
      : config.authToken
        ? { Authorization: `Bearer ${config.authToken}` }
        : {}
    : {}

  const buildHeaders = (
    vertexRoutingParamKey: 'model' | 'endpoint' = 'model',
    vertexSharedRequestType?: 'priority' | 'flex',
  ): Record<string, string> => ({
    'Content-Type': 'application/json',
    ...(endpoint.vertexModelResource
      ? { 'x-goog-request-params': `${vertexRoutingParamKey}=${encodeURIComponent(endpoint.vertexModelResource)}` }
      : {}),
    ...(isVertex ? vertexServiceTierHeaders(vertexSharedRequestType) : {}),
    ...nonVertexAuthHeaders,
  })

  const transport: GoogleGenerateContentTransport = {
    endpoint,
    sharedHostFetch: rawFetch,
    async *streamInteractions(body, options) {
      const call = inferenceFetch(options)
      const response = await call.fetch(endpoint.interactionsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(isVertex ? vertexServiceTierHeaders(options.vertexSharedRequestType) : {}),
          ...nonVertexAuthHeaders,
          'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
          Accept: 'text/event-stream',
        },
        body: await encodeInteractionBody(body, options.signal),
        signal: options.signal,
      })
      if (!response.ok) throw await buildGoogleHttpError(response)
      if (!response.body) throw new Error('Google Interactions response is missing its event stream.')
      for await (const frame of parseSseJsonFrames(response.body, options.signal)) {
        const usage = interactionFrameUsage(frame)
        if (usage) call.usage(usage.total_input_tokens)
        yield frame
      }
    },
    async generateContent(request, options) {
      const call = inferenceFetch(options, request)
      const response = await call.fetch(endpoint.generateUrl, {
        method: 'POST',
        headers: buildHeaders('model', options.vertexSharedRequestType),
        body: await encodeGeminiBody(request, options.signal),
        signal: options.signal,
      })
      const observeId = observeVertexGenerateContent(endpoint, response, false, options)
      if (!response.ok) throw await buildGoogleHttpError(response)
      const data: unknown = await response.json()
      if (!isRecord(data)) {
        throw new TypeError('Google Gemini generateContent response must be a JSON object.')
      }
      if (isRecord(data.error)) throw googleProtocolError(data.error)
      observeId?.(data)
      if (isRecord(data.usageMetadata)) call.usage(data.usageMetadata.promptTokenCount)
      return data as GeminiGenerateContentResponse
    },
    async *streamGenerateContent(request, options) {
      const call = inferenceFetch(options, request)
      const response = await call.fetch(endpoint.streamUrl, {
        method: 'POST',
        headers: {
          ...buildHeaders('model', options.vertexSharedRequestType),
          Accept: 'text/event-stream',
        },
        body: await encodeGeminiBody(request, options.signal),
        signal: options.signal,
      })
      const observeId = observeVertexGenerateContent(endpoint, response, true, options)
      if (!response.ok) throw await buildGoogleHttpError(response)
      if (!response.body) {
        throw new Error('Google Gemini streaming response did not include a readable body.')
      }
      for await (const frame of parseSseJsonFrames(response.body, options.signal)) {
        if (isRecord(frame.error)) throw googleProtocolError(frame.error)
        observeId?.(frame)
        if (isRecord(frame.usageMetadata)) call.usage(frame.usageMetadata.promptTokenCount)
        yield frame as GeminiGenerateContentResponse
      }
    },
    async countTokens(request, options) {
      if (options.signal.aborted) return undefined
      const timeoutSignal = AbortSignal.timeout(PROVIDER_TOKEN_COUNT_TIMEOUT_MS)
      const countSignal = AbortSignal.any([options.signal, timeoutSignal])
      try {
        const countPayload = isVertex
          ? {
              contents: request.contents,
              ...(request.systemInstruction ? { systemInstruction: request.systemInstruction } : {}),
              ...(request.tools ? { tools: request.tools } : {}),
              ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
            }
          : {
              generateContentRequest: {
                model: `models/${endpoint.model}`,
                contents: request.contents,
                ...(request.systemInstruction ? { systemInstruction: request.systemInstruction } : {}),
                ...(request.tools ? { tools: request.tools } : {}),
                ...(request.toolConfig ? { toolConfig: request.toolConfig } : {}),
                ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
              },
            }
        const response = await authFetch(endpoint.countTokensUrl, {
          method: 'POST',
          headers: buildHeaders('endpoint'),
          body: await encodeGeminiBody(request, countSignal, countPayload),
          signal: countSignal,
        })
        if (!response.ok) return undefined
        const data: unknown = await response.json()
        if (!isRecord(data) || !Number.isSafeInteger(data.totalTokens) || Number(data.totalTokens) < 0) {
          return undefined
        }
        return Object.freeze({
          source: 'provider_count_api' as const,
          promptTokens: Number(data.totalTokens),
          provenance: isVertex ? 'vertex_count_tokens_v1' as const : 'gemini_count_tokens_v1' as const,
        })
      } catch {
        return undefined
      }
    },
    async uploadFile(input, options) {
      if (isVertex) {
        throw new Error('Gemini Files API resumable uploads apply only to the Google Gemini Developer API endpoint.')
      }
      const origin = new URL(endpoint.canonicalEndpoint).origin
      options.signal.throwIfAborted()
      const byteLength = 'bytes' in input ? input.bytes.byteLength : input.byteLength
      if (!Number.isSafeInteger(byteLength) || byteLength < 0) throw new Error('Invalid upload size.')
      const contentDigest = 'bytes' in input ? input.sha256 ?? createHash('sha256').update(input.bytes).digest('hex') : input.sha256
      const cacheKey = uploadCacheKey(origin, credential, contentDigest, input.mimeType)
      const cached = uploadedGeminiFilesCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        return Object.freeze({ fileUri: cached.fileUri, mimeType: cached.mimeType })
      }

      const fetchFn = resolveFetch(options.recording)
      const startResponse = await fetchFn(`${origin}/upload/v1beta/files`, {
        method: 'POST',
        headers: {
          ...buildHeaders(),
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(byteLength),
          'X-Goog-Upload-Header-Content-Type': input.mimeType,
        },
        body: JSON.stringify({
          file: {
            mime_type: input.mimeType,
            ...(input.displayName ? { display_name: input.displayName } : {}),
          },
        }),
        signal: options.signal,
      })
      if (!startResponse.ok) throw await buildGoogleHttpError(startResponse)
      const uploadUrl = startResponse.headers.get('x-goog-upload-url')?.trim()
      if (!uploadUrl) {
        throw new Error('Google Gemini Files API did not return an x-goog-upload-url header.')
      }

      const digest = 'handle' in input ? createHash('sha256') : undefined
      let offset = 0, rawUploaded: unknown
      do {
        options.signal.throwIfAborted()
        const size = Math.min(8 * 1024 * 1024, byteLength - offset)
        const chunk = new Uint8Array(size)
        if ('handle' in input) {
          let filled = 0
          while (filled < size) {
            const { bytesRead } = await input.handle.read(chunk, filled, size - filled, offset + filled)
            if (!bytesRead) throw new Error('chat_attachment_original_unavailable')
            filled += bytesRead
          }
          digest!.update(chunk)
        } else if ('base64' in input) {
          const encoded = input.base64.slice(Math.floor(offset / 3) * 4, Math.ceil((offset + size) / 3) * 4)
          chunk.set(Buffer.from(encoded, 'base64').subarray(offset % 3, offset % 3 + size))
        } else chunk.set(input.bytes.subarray(offset, offset + size))
        const last = offset + size === byteLength
        if (last && digest && digest.digest('hex') !== contentDigest) throw new Error('chat_attachment_original_unavailable')
        options.signal.throwIfAborted()
        const response = await fetchFn(uploadUrl, {
          method: 'POST',
          headers: { 'X-Goog-Upload-Offset': String(offset), 'X-Goog-Upload-Command': last ? 'upload, finalize' : 'upload' },
          body: chunk,
          signal: options.signal,
        })
        if (!response.ok) throw await buildGoogleHttpError(response)
        if (last) rawUploaded = await response.json()
        else await response.body?.cancel()
        offset += size
      } while (offset < byteLength)
      const fileRecord = isRecord(rawUploaded) && isRecord(rawUploaded.file)
        ? rawUploaded.file
        : isRecord(rawUploaded)
          ? rawUploaded
          : undefined
      if (!fileRecord || typeof fileRecord.uri !== 'string' || !fileRecord.uri.trim()) {
        throw new TypeError('Google Gemini Files API upload response did not include a file URI.')
      }

      let currentRecord: Record<string, unknown> = fileRecord
      const resourceName = typeof fileRecord.name === 'string' && fileRecord.name.trim()
        ? fileRecord.name.trim().replace(/^\/+/u, '')
        : undefined
      while ((currentRecord.state === 'PROCESSING' || currentRecord.state === 'STATE_UNSPECIFIED') && resourceName) {
        options.signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            options.signal.removeEventListener('abort', onAbort)
            resolve()
          }, GEMINI_FILE_PROCESSING_POLL_MS)
          const onAbort = () => {
            clearTimeout(timer)
            reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
          }
          options.signal.addEventListener('abort', onAbort, { once: true })
          if (options.signal.aborted) onAbort()
        })
        const pollResponse = await fetchFn(`${origin}/v1beta/${resourceName}`, {
          method: 'GET',
          headers: nonVertexAuthHeaders,
          signal: options.signal,
        })
        if (!pollResponse.ok) throw await buildGoogleHttpError(pollResponse)
        const polled: unknown = await pollResponse.json()
        const nextRecord = isRecord(polled) && isRecord(polled.file)
          ? polled.file
          : isRecord(polled)
            ? polled
            : undefined
        if (!nextRecord) break
        currentRecord = nextRecord
      }
      if (currentRecord.state === 'FAILED') {
        const failDetail = isRecord(currentRecord.error) && typeof currentRecord.error.message === 'string'
          ? currentRecord.error.message.trim()
          : 'Google Gemini failed to process the uploaded file.'
        throw new GeminiFileProcessingError(failDetail)
      }

      const resolvedUri = typeof currentRecord.uri === 'string' && currentRecord.uri.trim()
        ? currentRecord.uri.trim()
        : fileRecord.uri.trim()
      const resolvedMime = typeof currentRecord.mimeType === 'string' && currentRecord.mimeType.trim()
        ? currentRecord.mimeType.trim()
        : input.mimeType
      const now = Date.now()
      for (const [key, entry] of uploadedGeminiFilesCache) {
        if (entry.expiresAt <= now) uploadedGeminiFilesCache.delete(key)
      }
      uploadedGeminiFilesCache.set(cacheKey, {
        fileUri: resolvedUri,
        mimeType: resolvedMime,
        expiresAt: Date.now() + GEMINI_UPLOADED_FILE_CACHE_TTL_MS,
      })
      return Object.freeze({ fileUri: resolvedUri, mimeType: resolvedMime })
    },
  }
  return Object.freeze(transport)
}

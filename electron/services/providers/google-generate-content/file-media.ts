// SPDX-License-Identifier: MPL-2.0
import { Buffer, constants as bufferLimits } from 'node:buffer'
import { createHash } from 'node:crypto'

import type {
  HarnessContentPart,
  HarnessFilePart,
  HarnessFileSlice,
  HarnessModel,
  HarnessModelMessage,
  HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { canonicalYoutubeUrl, supportsGoogleMediaRead } from '@shared/tools/mediaRead'
import {
  assertGoogleDocumentSize,
  classifyGoogleMultimodalFileMimeType,
  formatGoogleDurationSeconds,
  parseGoogleMultimodalSliceInput,
  parseHbsStoredFileContentUrl,
  readHbsStoredMediaRoute,
  type GoogleMultimodalFileCategory,
} from '@shared/providers/googleMultimodalFiles'

import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { openChatStoredFile, verifyChatStoredFile, readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { readSessionFileAttachment } from '../../persistence/database/session-file-attachments'
import { inheritProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { GOOGLE_SINGLE_IMAGE_UPLOAD_BYTES, googleImageBytes, isGoogleBase64Image, resolveGoogleImages, type MediaOptions } from './image-upload'
import { peekGeminiUploadedFileCache } from './wire-client'
import { supportsGoogleNativeFileSlicing, usesOfficialGoogleGenerateContent } from './endpoint'
import type {
  GeminiAudioMetadata,
  GeminiDocumentMetadata,
  GeminiFileData,
  GeminiInlineData,
  GeminiMediaProcessing,
  GeminiMediaResolution,
  GeminiPart,
  GeminiSpreadsheetMetadata,
  GeminiVideoMetadata,
} from './wire-client'

/**
 * Inline files at or below 4 MiB avoid an extra upload round-trip on AI Studio;
 * keep reusable video originals on the Files API. Small standalone inline
 * clips can fail during Files processing even when the same bytes decode inline.
 */
export const GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024

const mediaDisabled = Symbol('Google native media disabled')
type MediaPolicyRequest = HarnessModelRequest & { [mediaDisabled]?: true }

/** Keep the preference local to this model lease. Other providers and sessions
 * may share a transport and retain their own independent media permissions. */
export function withoutGoogleMediaRead(model: HarnessModel): HarnessModel {
  return {
    capabilities: model.capabilities,
    releaseTurn: model.releaseTurn?.bind(model),
    async *stream(request) {
      const bound: MediaPolicyRequest = { ...request, [mediaDisabled]: true }
      const release = inheritProviderImageRequestPreparation(request, bound)
      try { yield* model.stream(bound) } finally { release() }
    },
  }
}

function fileIntegrationError(path: string, detail: string): never {
  throw new TypeError(`Invalid Harness Core request field "${path}": ${detail}`)
}

function projectFileMediaResolution(
  detail: HarnessFilePart['detail'],
  category: GoogleMultimodalFileCategory,
  supportsPerPartResolution: boolean,
): GeminiMediaResolution | undefined {
  if (!supportsPerPartResolution || category === 'audio') return undefined
  if (detail === 'low') return Object.freeze({ level: 'MEDIA_RESOLUTION_LOW' as const })
  // Document and video blocks support low/medium/high (`ultra_high` is image-only).
  if (detail === 'high' || detail === 'original') return Object.freeze({ level: 'MEDIA_RESOLUTION_HIGH' as const })
  return undefined
}

function projectSliceMetadata(
  slice: Readonly<HarnessFileSlice> | undefined,
  mimeType: string,
  fileName: string | undefined,
  path: string,
  supportsSlicing: boolean,
): {
  readonly documentMetadata?: GeminiDocumentMetadata
  readonly spreadsheetMetadata?: GeminiSpreadsheetMetadata
  readonly audioMetadata?: GeminiAudioMetadata
  readonly videoMetadata?: GeminiVideoMetadata
  readonly mediaProcessing?: GeminiMediaProcessing
} {
  if (!slice) return {}
  if (!supportsSlicing) {
    fileIntegrationError(`${path}.slice`, 'native file slicing is unavailable on this model.')
  }
  const classified = classifyGoogleMultimodalFileMimeType(mimeType, fileName)
  if (!classified) {
    fileIntegrationError(`${path}.source.mediaType`, `file slicing is not supported for MIME type "${mimeType}".`)
  }
  const normalized = parseGoogleMultimodalSliceInput(slice, classified.category)
  if (!normalized) return {}

  const documentMetadata: GeminiDocumentMetadata | undefined = normalized.pages
    ? Object.freeze({
        ...(normalized.pages.startPage === undefined ? {} : { startPage: normalized.pages.startPage }),
        ...(normalized.pages.endPage === undefined ? {} : { endPage: normalized.pages.endPage }),
        ...(normalized.pages.contentLayers === undefined
          ? {}
          : {
              contentLayers: Object.freeze(normalized.pages.contentLayers.map((layer) => (
                layer === 'page_image' ? 'PAGE_IMAGE' as const : 'PAGE_TEXT' as const
              ))),
            }),
      })
    : undefined

  const spreadsheetMetadata: GeminiSpreadsheetMetadata | undefined = normalized.spreadsheet
    ? Object.freeze({
        ...(normalized.spreadsheet.sheetIndex === undefined ? {} : { sheetIndex: normalized.spreadsheet.sheetIndex }),
        ...(normalized.spreadsheet.visibleCells === undefined ? {} : { visibleCells: normalized.spreadsheet.visibleCells }),
        ...(normalized.spreadsheet.contentLayers === undefined
          ? {}
          : {
              contentLayers: Object.freeze(normalized.spreadsheet.contentLayers.map((layer) => (
                layer === 'data'
                  ? 'DATA' as const
                  : layer === 'formulas'
                    ? 'FORMULAS' as const
                    : 'VISUAL' as const
              ))),
            }),
      })
    : undefined

  const audioMetadata: GeminiAudioMetadata | undefined = normalized.audio
    ? Object.freeze({
        ...(normalized.audio.startOffsetSeconds === undefined
          ? {}
          : { startOffset: formatGoogleDurationSeconds(normalized.audio.startOffsetSeconds) }),
        ...(normalized.audio.endOffsetSeconds === undefined
          ? {}
          : { endOffset: formatGoogleDurationSeconds(normalized.audio.endOffsetSeconds) }),
      })
    : undefined

  const hasVideoMetadataFields = Boolean(
    normalized.video
    && (
      normalized.video.startOffsetSeconds !== undefined
      || normalized.video.endOffsetSeconds !== undefined
      || normalized.video.fps !== undefined
      || normalized.video.contentLayers !== undefined
    ),
  )
  const videoMetadata: GeminiVideoMetadata | undefined = normalized.video && hasVideoMetadataFields
    ? Object.freeze({
        ...(normalized.video.startOffsetSeconds === undefined
          ? {}
          : { startOffset: formatGoogleDurationSeconds(normalized.video.startOffsetSeconds) }),
        ...(normalized.video.endOffsetSeconds === undefined
          ? {}
          : { endOffset: formatGoogleDurationSeconds(normalized.video.endOffsetSeconds) }),
        ...(normalized.video.fps === undefined ? {} : { fps: normalized.video.fps }),
        ...(normalized.video.contentLayers === undefined
          ? {}
          : {
              contentLayers: Object.freeze(normalized.video.contentLayers.map((layer) => (
                layer === 'frames'
                  ? 'FRAMES' as const
                  : layer === 'audio'
                    ? 'AUDIO' as const
                    : 'TRANSCRIPT' as const
              ))),
            }),
      })
    : undefined

  const mediaProcessing: GeminiMediaProcessing | undefined = normalized.video?.processing
    ? (
        normalized.video.processing === 'auto'
          ? 'AUTO'
          : normalized.video.processing === 'agentic'
            ? 'AGENTIC'
            : 'STATIC'
      )
    : undefined

  return {
    ...(documentMetadata ? { documentMetadata } : {}),
    ...(spreadsheetMetadata ? { spreadsheetMetadata } : {}),
    ...(audioMetadata ? { audioMetadata } : {}),
    ...(videoMetadata ? { videoMetadata } : {}),
    ...(mediaProcessing ? { mediaProcessing } : {}),
  }
}

function isCanonicalBase64(value: string): boolean {
  if (!value || value.length % 4 !== 0) return false
  try {
    return Buffer.from(value, 'base64').toString('base64') === value
  } catch {
    return false
  }
}

export function isAllowedRemoteGeminiFileUri(rawUrl: unknown, isVertex: boolean): boolean {
  if (typeof rawUrl !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.username || parsed.password || parsed.hash) return false
  if (parsed.protocol === 'https:' && ['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtu.be'].includes(parsed.hostname)) {
    return !isVertex && !!canonicalYoutubeUrl(rawUrl)
  }
  if (isVertex) {
    return parsed.protocol === 'gs:' || parsed.protocol === 'https:'
  }
  return parsed.protocol === 'https:' && parsed.hostname === 'generativelanguage.googleapis.com'
}

export function projectGoogleHarnessFilePart(
  part: Readonly<HarnessFilePart>,
  path: string,
  options: Readonly<{
    isVertex: boolean
    supportsPerPartResolution: boolean
    supportsSlicing: boolean
    defaultAutoVideoProcessing?: boolean
  }>,
): GeminiPart {
  const rawName = typeof part.name === 'string' && part.name.trim() ? part.name.trim() : undefined
  const classified = classifyGoogleMultimodalFileMimeType(part.source.mediaType, rawName)
  if (!classified) {
    fileIntegrationError(
      `${path}.source.mediaType`,
      `Google Gemini native multimodal file input does not accept MIME type "${part.source.mediaType}".`,
    )
  }
  const mimeType = classified.mimeType
  const sliceFields = projectSliceMetadata(
    part.slice,
    mimeType,
    rawName,
    path,
    options.supportsSlicing,
  )
  const resolvedSliceFields = classified.category === 'video'
    && options.defaultAutoVideoProcessing
    && options.supportsSlicing
    && !sliceFields.videoMetadata
    && !sliceFields.mediaProcessing
    ? { ...sliceFields, mediaProcessing: 'AUTO' as const }
    : sliceFields
  const mediaResolution = projectFileMediaResolution(
    part.detail,
    classified.category,
    options.supportsPerPartResolution,
  )

  if (part.source.type === 'base64') {
    const trimmed = part.source.data.trim()
    if (!isCanonicalBase64(trimmed)) {
      fileIntegrationError(`${path}.source.data`, 'file bytes are not valid canonical base64 data.')
    }
    const inlineData: GeminiInlineData = Object.freeze({
      mimeType,
      data: trimmed,
      ...(!options.isVertex && rawName ? { displayName: rawName } : {}),
    })
    return Object.freeze({
      inlineData,
      ...(mediaResolution ? { mediaResolution } : {}),
      ...resolvedSliceFields,
    })
  }

  if (part.source.type === 'url') {
    const youtube = canonicalYoutubeUrl(part.source.url)
    if (youtube && mimeType !== 'video/mp4') fileIntegrationError(path, 'YouTube requires a video/mp4 file part.')
    const uri = youtube ?? part.source.url.trim()
    if (!isAllowedRemoteGeminiFileUri(uri, options.isVertex)) {
      fileIntegrationError(
        `${path}.source.url`,
        options.isVertex
          ? 'Vertex AI file parts require a resolved inline payload, gs:// URI, or HTTPS URI.'
          : 'Google Gemini Developer API file parts require a resolved inline payload, a Google Files URI or a public YouTube video.',
      )
    }
    const fileData: GeminiFileData = Object.freeze({
      fileUri: uri,
      mimeType,
      ...(!options.isVertex && rawName ? { displayName: rawName } : {}),
    })
    return Object.freeze({
      fileData,
      ...(mediaResolution ? { mediaResolution } : {}),
      ...resolvedSliceFields,
    })
  }

  fileIntegrationError(`${path}.source`, 'unsupported file source.')
}

function describeInlineFile(base64: string, field: string) {
  const hash = createHash('sha256')
  let byteLength = 0
  // Legacy inline attachments already occupy a string. Decode only aligned base64 windows.
  const window = 4 * 1024 * 1024
  if (!base64.length || base64.length % 4) fileIntegrationError(field, 'invalid base64 file.')
  for (let i = 0; i < base64.length; i += window) {
    const encoded = base64.slice(i, i + window)
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded || i + window < base64.length && encoded.endsWith('=')) fileIntegrationError(field, 'invalid base64 file.')
    hash.update(bytes)
    byteLength += bytes.byteLength
  }
  return { base64, byteLength, sha256: hash.digest('hex') }
}

function resolveHostBackedFile(
  part: Readonly<HarnessFilePart>,
  sessionId: string,
  path: string,
): (({ base64: string } | { storedFile: ChatStoredFile }) & { byteLength: number; sha256: string }) | null {
  if (part.source.type === 'base64') {
    return describeInlineFile(part.source.data.trim(), path + '.source.data')
  }

  const url = part.source.url.trim()
  const storedRef = parseHbsStoredFileContentUrl(url)
  if (storedRef) {
    if (part.source.sha256 && part.source.sha256 !== storedRef.sha256 && `sha256:${part.source.sha256}` !== storedRef.sha256) {
      fileIntegrationError(`${path}.source.sha256`, 'stored file digest does not match URL reference.')
    }
    if (part.source.byteLength !== undefined && part.source.byteLength !== storedRef.byteLength) {
      fileIntegrationError(`${path}.source.byteLength`, 'stored file length does not match URL reference.')
    }
    verifyChatStoredFile(storedRef)
    return { storedFile: storedRef, byteLength: storedRef.byteLength, sha256: storedRef.sha256.slice('sha256:'.length) }
  }

  if (isChatAttachmentReadAddress(url)) {
    const attachment = readSessionFileAttachment(sessionId, url)
    if (!attachment) {
      throw new Error(`Session attachment "${url}" is no longer available in this conversation.`)
    }
    if (attachment.storedFile) {
      const storedFile = attachment.storedFile
      verifyChatStoredFile(storedFile)
      return { storedFile, byteLength: storedFile.byteLength, sha256: storedFile.sha256.slice('sha256:'.length) }
    }
    return describeInlineFile(attachment.content, path + '.source.data')
  }

  return null
}

function shouldUploadToGeminiFilesApi(
  usesFilesApi: boolean,
  byteLength: number,
  category: ReturnType<typeof classifyGoogleMultimodalFileMimeType>,
  part: Readonly<HarnessFilePart>,
): boolean {
  if (!usesFilesApi) return false
  const selection = part.slice?.video
  if (category?.category === 'video' && (part.source.type !== 'base64' || part.name
    || selection?.startOffsetSeconds !== undefined || selection?.endOffsetSeconds !== undefined)) return true
  return byteLength > GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES
}

/**
 * Overlays file-handle resolutions and large-image Files API URLs from `resolved`
 * onto a `prepareProviderImageWireRequest` candidate derived from `original`,
 * keeping the WeakMap preparation scope bound to `original` intact.
 */
export function applyResolvedGoogleFiles(
  candidate: HarnessModelRequest,
  original: Readonly<HarnessModelRequest>,
  resolved: Readonly<HarnessModelRequest>,
): HarnessModelRequest {
  if (resolved === original) return candidate
  const overlayParts = (
    candidateParts: readonly HarnessContentPart[],
    originalParts: readonly HarnessContentPart[] | undefined,
    resolvedParts: readonly HarnessContentPart[] | undefined,
  ): readonly HarnessContentPart[] => {
    if (!originalParts || !resolvedParts || resolvedParts === originalParts) return candidateParts
    let changed = false
    // Preparing an image may add a text notice or remove a previous one.
    // Media keep their order; match them before applying file-to-text replacements.
    let index = 0
    const next = candidateParts.map(part => {
      if (part.type === 'text') return part
      while (originalParts[index]?.type === 'text') index++
      const orig = originalParts[index]
      const res = resolvedParts[index++]
      if (!orig || orig.type !== part.type || !res || res === orig) return part
      if (part.type === 'file' || (part.type === 'image' && res.type === 'image' && res.source.type === 'url')) {
        changed = true
        return res
      }
      return part
    })
    return changed ? Object.freeze(next) : candidateParts
  }
  let messagesChanged = false
  const messages = candidate.messages.map((message, index) => {
    const content = overlayParts(message.content, original.messages[index]?.content, resolved.messages[index]?.content)
    if (content === message.content) return message
    messagesChanged = true
    return Object.freeze({ ...message, content })
  })
  let contextChanged = false
  const context = candidate.context.map((entry, index) => {
    const content = overlayParts(entry.content, original.context[index]?.content, resolved.context[index]?.content)
    if (content === entry.content) return entry
    contextChanged = true
    return Object.freeze({ ...entry, content })
  })
  if (!messagesChanged && !contextChanged) return candidate
  return Object.freeze({
    ...candidate,
    ...(messagesChanged ? { messages: Object.freeze(messages) } : {}),
    ...(contextChanged ? { context: Object.freeze(context) } : {}),
  })
}

/**
 * Resolves Host-retained file handles (`hongbaoshu://stored-file/...` and
 * `hongbaoshu://attachment/...`) and uploads large files or videos through the
 * Gemini Files API before synchronous wire projection runs.
 */
export async function resolveGoogleHarnessRequestFiles(
  request: Readonly<HarnessModelRequest>,
  options: MediaOptions,
): Promise<HarnessModelRequest> {
  const endpoint = options.transport.endpoint
  const usesFilesApi = !endpoint.isVertex && usesOfficialGoogleGenerateContent(options.config)
  // Offload mandatory large originals before send-copy preparation. Small images
  // are budgeted later, in the actual Interactions delta or full wire order.
  const images = new Map<HarnessContentPart, HarnessContentPart>()
  if (usesFilesApi) {
    // A tool image may already be in the server cursor. Do not pre-upload
    // the entire tool history before Interactions has selected its delta.
    const interactions = options.config.openaiProtocol !== 'google_generate_content'
      && options.config.requestMode !== 'non_streaming' && !request.finalOutput && supportsGoogleNativeFileSlicing(endpoint.model)
    const large = [...request.messages, ...request.context].flatMap(entry => entry.content.filter(isGoogleBase64Image)
      .filter(part => {
        const transient = interactions && (('role' in entry && entry.role === 'tool') || part.name === 'live.jpg' || part.name === 'live.png')
        return googleImageBytes(part) > (transient ? GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES : GOOGLE_SINGLE_IMAGE_UPLOAD_BYTES)
      }))
    const files = await resolveGoogleImages(large, options, GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES)
    files.forEach((file, i) => {
      if (file) images.set(large[i]!, { ...large[i]!, source: { type: 'url', url: file.fileUri, mediaType: file.mimeType } })
    })
  }
  const hasFiles = (entry: { content: readonly HarnessContentPart[] }) => entry.content.some(part => part.type === 'file')
  if (!images.size && !request.messages.some(hasFiles) && !request.context.some(hasFiles)) return request

  const resolveParts = async (
    parts: readonly HarnessContentPart[],
    pathPrefix: string,
    toolResult = false,
  ): Promise<readonly HarnessContentPart[]> => {
    let changed = false
    const nextParts: HarnessContentPart[] = []
    for (const [index, part] of parts.entries()) {
      options.signal.throwIfAborted()
      if (part.type !== 'file') {
        const image = images.get(part)
        if (image) changed = true
        nextParts.push(image ?? part)
        continue
      }
      const partPath = `${pathPrefix}[${index}]`
      const classified = classifyGoogleMultimodalFileMimeType(part.source.mediaType, part.name)
      const route = part.source.type === 'url' ? readHbsStoredMediaRoute(part.source.url) : undefined
      const audiovisual = classified?.category === 'audio' || classified?.category === 'video' || /^(audio|video)\//iu.test(part.source.mediaType)
      if (route === 'openai' || (audiovisual && (request as MediaPolicyRequest)[mediaDisabled])) {
        changed = true
        nextParts.push({ type: 'text', text: route === 'openai'
          ? '[The local media reference belongs to another provider. No media was uploaded.]'
          : '[Native audio and video input is disabled for this provider.]' })
        continue
      }
      if ((route === 'google' || (toolResult && audiovisual)) && !supportsGoogleMediaRead(endpoint.model, endpoint.isVertex)) {
        changed = true
        nextParts.push({ type: 'text', text: '[This model cannot replay native media tool results.]' })
        continue
      }
      if (!classified) {
        fileIntegrationError(
          `${partPath}.source.mediaType`,
          `Google Gemini native multimodal file input does not accept MIME type "${part.source.mediaType}".`,
        )
      }
      if (part.source.type === 'url' && canonicalYoutubeUrl(part.source.url) && !usesFilesApi) {
        changed = true
        nextParts.push({ type: 'text', text: '[YouTube media requires the official Gemini Developer API.]' })
        continue
      }
      let resolvedLocal
      try {
        resolvedLocal = resolveHostBackedFile(part, request.sessionId, partPath)
      } catch (error) {
        if (route !== 'google' || error instanceof TypeError) throw error
        changed = true
        nextParts.push({ type: 'text', text: '[The retained media version is unavailable. Read the current source again.]' })
        continue
      }
      options.signal.throwIfAborted()
      if (!resolvedLocal) {
        nextParts.push(part)
        continue
      }
      if (usesFilesApi || endpoint.isVertex) {
        assertGoogleDocumentSize({ apiProvider: options.config.provider, model: endpoint.model },
          classified, resolvedLocal.byteLength, part.name ?? classified.mimeType)
      }

      changed = true
      if (shouldUploadToGeminiFilesApi(usesFilesApi, resolvedLocal.byteLength, classified, part)) {
        const cached = peekGeminiUploadedFileCache(new URL(endpoint.canonicalEndpoint).origin,
          options.config.authToken || options.config.apiKey, resolvedLocal.sha256, classified.mimeType)
        if (cached) options.cachedUris?.add(cached.fileUri)
        const opened = !cached && 'storedFile' in resolvedLocal ? await openChatStoredFile(resolvedLocal.storedFile) : null
        let uploaded
        try {
          uploaded = cached ?? await options.transport.uploadFile({
            ...('base64' in resolvedLocal ? { base64: resolvedLocal.base64 } : { handle: opened!.handle }),
            byteLength: resolvedLocal.byteLength,
            mimeType: classified.mimeType, displayName: part.name, sha256: resolvedLocal.sha256,
          }, { signal: options.signal, recording: options.recording })
          await opened?.verify()
        } finally { await opened?.handle.close() }
        nextParts.push(Object.freeze({
          ...part,
          source: Object.freeze({
            type: 'url' as const,
            url: uploaded.fileUri,
            mediaType: uploaded.mimeType,
          }),
        }))
      } else {
        // This preparation is shared by GenerateContent and Interactions.
        // The latter budgets the compressed request, not each raw attachment.
        // Check only whether the inline base64 string can be represented here.
        if ('storedFile' in resolvedLocal && Math.ceil(resolvedLocal.byteLength / 3) * 4 > bufferLimits.MAX_STRING_LENGTH) {
          throw new Error(`File "${part.name ?? classified.mimeType}" is too large to encode as a single inline base64 string.`)
        }
        nextParts.push(Object.freeze({
          ...part,
          source: Object.freeze({
            type: 'base64' as const,
            mediaType: classified.mimeType,
            data: 'base64' in resolvedLocal ? resolvedLocal.base64 : (await readChatAttachmentBytes({ content: '', storedFile: resolvedLocal.storedFile })).toString('base64'),
          }),
        }))
      }
    }
    return changed ? Object.freeze(nextParts) : parts
  }

  let messagesChanged = false
  const messages: HarnessModelMessage[] = []
  for (const [index, message] of request.messages.entries()) {
    const resolvedContent = await resolveParts(message.content, `messages[${index}].content`, message.role === 'tool')
    if (resolvedContent !== message.content) {
      messagesChanged = true
      messages.push(Object.freeze({ ...message, content: resolvedContent }))
    } else {
      messages.push(message)
    }
  }

  let contextChanged = false
  const context = []
  for (const [index, entry] of request.context.entries()) {
    const resolvedContent = await resolveParts(entry.content, `context[${index}].content`)
    if (resolvedContent !== entry.content) {
      contextChanged = true
      context.push(Object.freeze({ ...entry, content: resolvedContent }))
    } else {
      context.push(entry)
    }
  }

  if (!messagesChanged && !contextChanged) return request
  return Object.freeze({
    ...request,
    ...(messagesChanged ? { messages: Object.freeze(messages) } : {}),
    ...(contextChanged ? { context: Object.freeze(context) } : {}),
  })
}

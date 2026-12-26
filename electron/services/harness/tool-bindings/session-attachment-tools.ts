// SPDX-License-Identifier: MPL-2.0
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { assertObjectJsonSchema, isJsonObject, type HarnessContentPart, type HarnessTool, type HarnessToolDefinition, type HarnessToolResolver, type JsonObject } from '@hongbaoshu/harness-core'
import {
  assertGoogleDocumentSize,
  classifyGoogleMultimodalFileMimeType,
  createHbsStoredFileContentUrl,
  parseGoogleMultimodalSliceInput,
} from '@shared/providers/googleMultimodalFiles'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import { createChatAttachmentReadAddress, isChatAttachmentReadAddress, parseChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { createMediaReadParameters, mediaReaderDescription, nativeMediaReader, type MediaReader } from '@shared/tools/mediaRead'
import { createExtractKeyframesParameters, EXTRACT_KEYFRAMES_TOOL_NAME } from '@shared/tools/extractKeyframes'
import { DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE, resolveDedicatedRuntimeToolSchemaDefinitionExact } from '@shared/tools/dedicatedRuntimeToolSchema'
import { matchesLegacyPortableImageId, type HbsStoredUserFileAttachment } from '../../persistence/database/hbs-user-file-attachments'
import { discardUnpublishedChatStoredFile, readChatAttachmentBytes, readChatStoredFileTextWindow, retainChatStoredBytes } from '../../persistence/chat-stored-file'
import {
  hasSessionAttachments,
  readSessionAttachments,
  readSessionImageAttachmentBytes,
  type HbsSessionAttachmentEntry,
  type HbsSessionImageAttachment,
} from '../../persistence/database/session-file-attachments'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createWorkspaceFileCodec } from '../../workspace/files/workspace-file-codec'
import { readWorkspaceTextCharacterWindow } from '../../workspace/files/workspace-text-codec'
import { parseNotebookFile, readNotebookCells, readNotebookImage } from '../../workspace/files/notebook-file-reader'
import { createDecodedProviderImageSidecar, projectRuntimeImagePart, takeProviderImageSidecarRuntimePromptImage } from '../../providers/assets/provider-image-sidecar'
import { readAttachmentDocumentProjection } from '../context/attachment-document-cache'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './tool-resolver'
import { mediaReadOptions, legacyMediaSliceValidation, projectHbsHarnessMediaRead, projectRemoteMediaRead } from './media-read-tool'
import { projectHbsHarnessExtractKeyframes } from './extract-keyframes'

const codec = createWorkspaceFileCodec({ resolveWorkspacePath: () => { throw new Error('Attachment reads do not resolve workspace paths.') } })

export function hasHbsSessionFileAttachments(sessionId: string): boolean {
  return hasSessionAttachments(sessionId)
}

function readCurrentAttachments(sessionId: string): readonly HbsSessionAttachmentEntry[] {
  return readSessionAttachments(sessionId)
}

function integerArgument(args: JsonObject, key: string, fallback: number, minimum: number): number {
  const value = args[key] ?? fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new TypeError(`${key} must be an integer at least ${minimum}.`)
  return value
}

function describeFile(file: HbsStoredUserFileAttachment) {
  const mimeType = file.storedFile ? file.mimeType ?? 'application/octet-stream' : codec.detectMimeType(file.name, Buffer.from(file.content.slice(0, 684), 'base64'))
  const byteLength = file.storedFile?.byteLength ?? Buffer.byteLength(file.content, 'base64')
  return { path: createChatAttachmentReadAddress(file.attachmentId), attachmentId: file.attachmentId, name: file.name, byteLength, mimeType: mimeType === 'application/octet-stream' ? file.mimeType ?? mimeType : mimeType, ...(file.annotationIds ? { annotationIds: [...file.annotationIds] } : {}) }
}

function describeImage(image: HbsSessionImageAttachment) {
  return {
    path: createChatAttachmentReadAddress(image.attachmentId),
    attachmentId: image.attachmentId,
    kind: 'image' as const,
    name: image.name,
    byteLength: image.byteLength,
    mimeType: image.mimeType,
    ...(image.width !== undefined ? { width: image.width } : {}),
    ...(image.height !== undefined ? { height: image.height } : {}),
    ...(image.annotationIds ? { annotationIds: [...image.annotationIds] } : {}),
  }
}

function describeAttachment(entry: HbsSessionAttachmentEntry) {
  return entry.kind === 'file' ? describeFile(entry.file) : describeImage(entry.image)
}

function readImageAttachment(
  image: HbsSessionImageAttachment,
  args: JsonObject,
  offset: number,
  sessionId: string,
): unknown {
  const metadata = describeImage(image)
  const format = args.format ?? 'metadata'
  const length = integerArgument(args, 'length', format === 'bytes' ? 6000 : 8000, 1)
  if (format === 'metadata') {
    return {
      ...metadata,
      availableFormats: ['metadata', 'bytes'],
      imageHelper: 'Pass this hongbaoshu://attachment/<id> path directly to generate_image (sourceImages/markup/mask), view_image (path/detail/crop), or use write with path and source_attachment to save a workspace copy. Do not transcribe Base64 or search local application storage.',
      workingCopy: { tool: 'write', source_attachment: metadata.path },
    }
  }
  if (format === 'bytes') {
    const { bytes } = readSessionImageAttachmentBytes(sessionId, metadata.path)
    const slice = bytes.subarray(Math.min(offset, bytes.length), Math.min(bytes.length, offset + length))
    return {
      ...metadata,
      encoding: 'base64',
      offset,
      content: slice.toString('base64'),
      nextOffset: offset + slice.length < bytes.length ? offset + slice.length : null,
    }
  }
  if (format === 'text') {
    throw new Error('此附件是图片，不是纯文本。可直接将此地址传入 generate_image（sourceImages）或 view_image（查看/局部放大），或用 write 的 source_attachment 保存工作副本。')
  }
  if (format === 'media') {
    throw new Error(`Attachment "${image.name}" (${image.mimeType}) is already an inline session image. Pass its hongbaoshu://attachment/<id> path directly to generate_image (sourceImages) or view_image (detail/crop), or use format="bytes".`)
  }
  throw new TypeError(`Image attachment "${image.name}" supports format="metadata" or "bytes". Pass its path directly to generate_image or view_image.`)
}

async function readFile(file: HbsStoredUserFileAttachment, args: JsonObject, offset: number, signal: AbortSignal, cache: {
  sessionId: string; generation: number; contentHash: string
}, media: {
  types?: readonly RuntimePromptImageMediaType[]
  multimodalFileSupport?: boolean | 'pdf'
  apiProvider?: string
  model?: string
  keyframesEnabled: boolean
  mediaReadRoute?: MediaReader
  ready: (part: HarnessContentPart) => void
}): Promise<unknown> {
  const metadata = describeFile(file)
  const format = args.format ?? 'metadata'
  const archive = metadata.mimeType.includes('zip') || /\.(?:docx|docm|xlsx|xlsm|pptx|pptm|odt|ods|odp)$/iu.test(file.name)
  const binaryImage = metadata.mimeType.startsWith('image/') && metadata.mimeType !== 'image/svg+xml'
  const classifiedMultimodal = classifyGoogleMultimodalFileMimeType(metadata.mimeType, file.name)
  const supportsFile = media.multimodalFileSupport === true
    || (media.multimodalFileSupport === 'pdf' && metadata.mimeType === 'application/pdf')
  const audiovisual = classifiedMultimodal?.category === 'video' || classifiedMultimodal?.category === 'audio'
  const readers = audiovisual ? mediaReadOptions(media.mediaReadRoute, media.keyframesEnabled && classifiedMultimodal.category === 'video', true, classifiedMultimodal.category === 'video') : {}
  const length = integerArgument(args, 'length', format === 'bytes' || format === 'zip_entry_bytes' ? 6000 : format === 'zip_entries' ? 100 : 8000, 1)
  if (format === 'metadata') {
    const formats = metadata.mimeType === 'application/pdf' ? ['pdf_text']
      : archive ? ['zip_entries', 'zip_entry_text', 'zip_entry_bytes']
        : binaryImage ? [] : /\.ipynb$/iu.test(file.name) ? ['text', 'notebook'] : ['text']
    const mediaFormat = supportsFile && classifiedMultimodal && !audiovisual ? ['media'] : []
    if (audiovisual) return {
      ...metadata, availableFormats: ['metadata', 'bytes'], readers,
      ...(media.mediaReadRoute ? { mediaReader: { tool: 'media_read', path: metadata.path } } : {}),
      workingCopy: { tool: 'write', source_attachment: metadata.path },
    }
    return { ...metadata, availableFormats: ['metadata', 'bytes', ...formats, ...mediaFormat],
      documentHelper: 'PDF requires Python and pypdf; ZIP inspection requires Python. PDF text covers the text layer only: render pages with no text before deciding whether OCR is needed. For editing or rendering use write with path and source_attachment to save an exact working copy, then pass that path to the document skill. Do not transcribe Base64 or search application storage.',
      workingCopy: { tool: 'write', source_attachment: metadata.path },
    }
  }
  if (format === 'media') {
    if (audiovisual && nativeMediaReader(media.mediaReadRoute) !== 'google') throw new Error('read(format=media) cannot open this recording. Available readers for this path: ' + JSON.stringify(readers))
    if (media.multimodalFileSupport === 'pdf' && args.slice !== undefined) {
      throw new Error('This route accepts whole PDF attachments only. Use pdf_text for a page range.')
    }
    if (!supportsFile) {
      throw new Error('This model route does not accept native multimodal file slicing (format=media); use pdf_text, zip_entries, text, or bytes instead.')
    }
    if (!classifiedMultimodal) {
      throw new Error(`Attachment "${file.name}" (${metadata.mimeType}) is not a supported native multimodal document, spreadsheet, audio, or video format.`)
    }
    if (media.multimodalFileSupport === 'pdf' && metadata.byteLength > 50 * 1024 * 1024) {
      throw new Error(`Attachment "${file.name}" is ${metadata.byteLength} bytes, exceeding the 50 MB native document limit.`)
    }
    assertGoogleDocumentSize(media, classifiedMultimodal, metadata.byteLength, file.name)
    const detail = args.detail
    if (detail !== undefined && detail !== 'auto' && detail !== 'low' && detail !== 'high' && detail !== 'original') {
      throw new TypeError('detail must be "auto", "low", "high", or "original".')
    }
    const normalizedSlice = parseGoogleMultimodalSliceInput(args.slice, classifiedMultimodal.category)
    const source = file.storedFile
      ? Object.freeze({
          type: 'url' as const,
          url: createHbsStoredFileContentUrl(file.storedFile),
          mediaType: classifiedMultimodal.mimeType,
          byteLength: file.storedFile.byteLength,
          sha256: file.storedFile.sha256,
        })
      : Object.freeze({
          type: 'base64' as const,
          mediaType: classifiedMultimodal.mimeType,
          data: file.content,
        })
    media.ready(Object.freeze({
      type: 'file' as const,
      source,
      name: file.name,
      ...(detail === undefined ? {} : { detail }),
      ...(normalizedSlice === undefined ? {} : { slice: normalizedSlice }),
    }))
    return {
      ...metadata,
      format: 'media',
      fileAvailable: true,
      mediaType: classifiedMultimodal.mimeType,
      category: classifiedMultimodal.category,
      ...(audiovisual ? { transfer: 'whole_original_for_native_analysis' } : {}),
      ...(detail === undefined ? {} : { detail }),
      ...(normalizedSlice === undefined ? {} : { slice: normalizedSlice }),
    }
  }
  if (format === 'bytes') {
    const data = await readChatAttachmentBytes(file, { start: offset, length })
    return { ...metadata, encoding: 'base64', offset, content: data.toString('base64'), nextOffset: offset + data.length < metadata.byteLength ? offset + data.length : null }
  }
  if (format === 'text') {
    if (metadata.mimeType === 'application/pdf' || archive || binaryImage) throw new Error('此附件不是纯文本。请使用对应的文档读取格式，或用 write 的 source_attachment 保存工作副本后处理；原始附件已保留。')
    if (file.storedFile) return { ...metadata, ...await readChatStoredFileTextWindow(file.storedFile, offset, length, signal) }
    const decoded = codec.decodeText(Buffer.from(file.content, 'base64'))
    if (!decoded) throw new Error('This attachment has no recognized text encoding. The original remains available through format=bytes.')
    return { ...metadata, encoding: decoded.encoding, ...readWorkspaceTextCharacterWindow([decoded.content], offset, length) }
  }
  const buffer = await readChatAttachmentBytes(file)
  signal.throwIfAborted()
  if (format === 'notebook') {
    const document = parseNotebookFile(buffer)
    if (args.notebook_image === undefined) return { ...metadata, ...readNotebookCells(document, args, { path: metadata.path }) }
    const selected = readNotebookImage(document, args.notebook_image)
    if (!media.types?.some(type => type === selected.mimeType)) throw new Error(`This model route does not accept ${selected.mimeType}. Notebook text and original bytes remain available.`)
    const sidecar = await createDecodedProviderImageSidecar(selected.bytes)
    try {
      if (sidecar.mediaType !== selected.mimeType) throw new Error('Notebook image MIME type does not match its encoded bytes.')
      const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
      if (!image) throw new Error('Notebook image is unavailable.')
      media.ready(projectRuntimeImagePart(image))
      return { ...metadata, format, imageAvailable: true, mediaType: image.mediaType, width: image.width, height: image.height }
    } finally { sidecar.dispose() }
  }
  if (format !== 'pdf_text' && format !== 'zip_entries' && format !== 'zip_entry_text' && format !== 'zip_entry_bytes') throw new TypeError('Unknown attachment read format.')
  if (args.entry !== undefined && typeof args.entry !== 'string') throw new TypeError('entry must be a string.')
  const projection = await readAttachmentDocumentProjection({ ...cache, attachmentId: file.attachmentId, bytes: buffer, format, offset, length,
    ...(typeof args.entry === 'string' ? { entry: args.entry } : {}), signal })
  return { ...metadata, ...projection, ...(format === 'pdf_text' ? { workingCopy: { tool: 'write', source_attachment: metadata.path } } : {}) }
}

interface AttachmentPageIdentity {
  readonly sessionId: string
  readonly path: string
  readonly format: string
  readonly entry: string | null
  readonly view: string
}

function pageOffset(cursor: unknown, identity: AttachmentPageIdentity): number {
  if (cursor === undefined) return 0
  if (typeof cursor !== 'string') throw new TypeError('Attachment cursor must be a string.')
  let value: unknown
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown }
  catch { throw new TypeError('Invalid attachment cursor.') }
  if (!isJsonObject(value) || value.version !== 2 || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0
    || Object.entries(identity).some(([key, expected]) => value[key] !== expected)) {
    throw new TypeError('Attachment cursor no longer matches this session, resource, format or entry. Start a new read without cursor.')
  }
  return Number(value.offset)
}

function pageResult(result: JsonObject, identity: AttachmentPageIdentity, args: JsonObject): JsonObject {
  const { nextOffset, ...projection } = result
  if (nextOffset !== undefined && nextOffset !== null && (!Number.isSafeInteger(nextOffset) || Number(nextOffset) < 0)) {
    throw new TypeError('Invalid attachment continuation offset.')
  }
  const nextCursor = typeof nextOffset === 'number'
    ? Buffer.from(JSON.stringify({ version: 2, ...identity, offset: nextOffset })).toString('base64url') : null
  const offsetUnit = identity.format === 'bytes' || identity.format === 'zip_entry_bytes' ? 'bytes'
    : identity.format === 'text' || identity.format === 'pdf_text' || identity.format === 'zip_entry_text' ? 'characters' : 'items'
  return { ...projection, path: identity.path, offsetUnit, nextCursor,
    nextRead: nextCursor === null ? null : { path: identity.path, format: identity.format, cursor: nextCursor,
      ...(identity.entry === null ? {} : { entry: identity.entry }), ...(args.length === undefined ? {} : { length: args.length }),
    },
  }
}

/** Shared declaration only; attachment and workspace execution keep separate authority. */
export function projectHbsHarnessSessionReadToolDefinition(workspaceReader?: Readonly<HarnessToolDefinition>): HarnessToolDefinition {
  const entry = getCanonicalToolRegistryEntry('file_read')!
  const definition = entry.schema?.schemaSource === DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE
    ? resolveDedicatedRuntimeToolSchemaDefinitionExact(entry.schema.toolName) : undefined
  if (!definition) throw new Error('file_read_schema_unavailable')
  const inputSchema = workspaceReader?.inputSchema ?? definition.createParameters()
  assertObjectJsonSchema(inputSchema)
  return { name: entry.wireName, description: workspaceReader?.description ?? entry.description ?? 'Read files and current-session attachments.', inputSchema }
}

/** One read tool; immutable session sources and admitted filesystem sources retain their own authority. */
export function createHbsHarnessSessionReadToolResolver(input: Readonly<{
  sessionId: string
  turnId: string
  runtimeAuthorityGeneration: number
  workspaceReader?: Readonly<HarnessTool>
  workspaceMediaReader?: Readonly<HarnessTool>
  workspaceKeyframesReader?: Readonly<HarnessTool>
  sessionFileReadEnabled?: boolean
  sessionMediaReadEnabled?: boolean
  sessionExtractKeyframesEnabled?: boolean
  providerMediaReadRoute?: MediaReader
  providerMediaReadDisabled?: boolean
  youtubeDisabled?: boolean
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  providerMultimodalFileSupport?: boolean | 'pdf'
  apiProvider?: string
  model?: string
  dispatchSignal?: AbortSignal
}>): HarnessToolResolver {
  const entry = getCanonicalToolRegistryEntry('file_read')!
  const definition = projectHbsHarnessSessionReadToolDefinition(input.workspaceReader)
  const providerImageMediaTypes = input.providerImageMediaTypes ? Object.freeze([...input.providerImageMediaTypes]) : undefined
  const providerMultimodalFileSupport = input.providerMultimodalFileSupport
  const mediaRoute = input.sessionMediaReadEnabled && !input.providerMediaReadDisabled ? input.providerMediaReadRoute : undefined
  const mediaEntry = getCanonicalToolRegistryEntry('media_read')!
  const mediaSchema = createMediaReadParameters(mediaRoute, nativeMediaReader(mediaRoute) === 'google' && !input.youtubeDisabled)
  assertObjectJsonSchema(mediaSchema)
  const keyframesEnabled = Boolean(input.sessionExtractKeyframesEnabled && providerImageMediaTypes?.some(type => type === 'image/jpeg' || type === 'image/png'))
  const keyframesEntry = getCanonicalToolRegistryEntry(EXTRACT_KEYFRAMES_TOOL_NAME)!
  const keyframesSchema = createExtractKeyframesParameters()
  assertObjectJsonSchema(keyframesSchema)
  return async (context) => {
    const resolver = createHbsHarnessToolResolver({
      sessionId: input.sessionId, turnId: input.turnId,
      registrations: [...(input.sessionFileReadEnabled === false ? [] : [{
        capabilityId: entry.capabilityId,
        definition,
        concurrency: 'parallel_safe' as const,
        ...(nativeMediaReader(mediaRoute) === 'google' ? legacyMediaSliceValidation(definition.inputSchema) : {}),
      }]), ...(mediaRoute ? [{
        capabilityId: mediaEntry.capabilityId,
        definition: { name: mediaEntry.wireName, description: mediaReaderDescription(mediaRoute, mediaEntry.description), inputSchema: mediaSchema },
        concurrency: 'parallel_safe' as const,
      }] : []), ...(keyframesEnabled ? [{
        capabilityId: keyframesEntry.capabilityId,
        definition: { name: keyframesEntry.wireName, description: keyframesEntry.description, inputSchema: keyframesSchema },
        concurrency: 'parallel_safe' as const,
      }] : [])],
      executionPort: { execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
        const assertCurrent = () => {
          if (request.signal.aborted || input.dispatchSignal?.aborted) throw new Error('Attachment read cancelled.')
          if (getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('Attachment session authority has been revoked.')
        }
        try {
          assertCurrent()
          if (request.toolName === mediaEntry.wireName && mediaRoute) {
            const remote = projectRemoteMediaRead(request.arguments, mediaRoute, input.youtubeDisabled)
            if (remote) return remote
          }
          if (!isChatAttachmentReadAddress(request.arguments.path)) throw new Error('Invalid session attachment address.')
          const entries = readCurrentAttachments(input.sessionId)
          const id = parseChatAttachmentReadAddress(request.arguments.path).attachmentId
          let entry = id === undefined ? undefined : entries.find(candidate => candidate.attachmentId === id)
          if (!entry && id?.startsWith('image-')) {
            const matches = entries.filter(candidate => candidate.kind === 'image'
              && matchesLegacyPortableImageId(input.sessionId, candidate.messageId, candidate.image.imageIndex, id))
            if (matches.length === 1) entry = matches[0]
          }
          if (id !== undefined && !entry) throw new Error('Attachment is not available in this conversation history.')
          const signal = input.dispatchSignal ? AbortSignal.any([input.dispatchSignal, request.signal]) : request.signal
          if (request.toolName === mediaEntry.wireName) {
            if (entry?.kind !== 'file' || !mediaRoute) throw new Error('Select an available audio or video attachment in this session.')
            const file = entry.file
            const storedFile = file.storedFile ?? await retainChatStoredBytes(Buffer.from(file.content, 'base64'), signal)
            try {
              const check = () => {
                assertCurrent()
                if (!readCurrentAttachments(input.sessionId).some(candidate =>
                  candidate.kind === 'file' && candidate.attachmentId === file.attachmentId
                  && candidate.file.content === file.content && candidate.file.storedFile?.id === file.storedFile?.id)) {
                  throw new Error('Attachment history changed while reading. Read the current attachment list again.')
                }
              }
              if (request.arguments.review) request.releaseReadLock?.()
              const result = await projectHbsHarnessMediaRead({
                args: request.arguments, path: createChatAttachmentReadAddress(file.attachmentId),
                name: file.name, mimeType: file.mimeType, storedFile, signal, route: mediaRoute,
                sessionId: input.sessionId, assertCurrent: check,
              })
              check()
              if (!file.storedFile && !result.content.some(part => part.type === 'file')) await discardUnpublishedChatStoredFile(storedFile)
              return result
            } catch (error) {
              if (!file.storedFile) await discardUnpublishedChatStoredFile(storedFile)
              throw error
            }
          }
          if (request.toolName === keyframesEntry.wireName) {
            if (entry?.kind !== 'file' || !keyframesEnabled) throw new Error('Select an available video attachment in this session.')
            const file = entry.file
            const storedFile = file.storedFile ?? await retainChatStoredBytes(Buffer.from(file.content, 'base64'), signal)
            try {
              request.releaseReadLock?.()
              const result = await projectHbsHarnessExtractKeyframes({
                args: request.arguments, path: createChatAttachmentReadAddress(file.attachmentId),
                name: file.name, storedFile, providerImageMediaTypes, signal,
              })
              assertCurrent()
              if (!readCurrentAttachments(input.sessionId).some(candidate =>
                candidate.kind === 'file' && candidate.attachmentId === file.attachmentId
                && candidate.file.content === file.content && candidate.file.storedFile?.id === file.storedFile?.id)) {
                throw new Error('Attachment history changed while reading. Read the current attachment list again.')
              }
              return result
            } finally {
              if (!file.storedFile) await discardUnpublishedChatStoredFile(storedFile)
            }
          }
          if (Object.keys(request.arguments).some((key) => !['path', 'format', 'cursor', 'start', 'length', 'entry', 'notebook_image', 'detail', 'slice'].includes(key))) {
            throw new TypeError('Attachments use path, format, start or cursor, length, entry, notebook_image, detail, and slice; file line offset/limit do not apply.')
          }
          const format = request.arguments.format ?? 'metadata'
          if (typeof format !== 'string' || !['metadata', 'text', 'bytes', 'pdf_text', 'zip_entries', 'zip_entry_text', 'zip_entry_bytes', 'notebook', 'media'].includes(format)) throw new TypeError('Unknown attachment read format.')
          if (format === 'media' && ['cursor', 'start', 'length', 'entry', 'notebook_image'].some(key => request.arguments[key] !== undefined)) {
            throw new TypeError('format=media accepts only path, format, detail, and slice.')
          }
          if (format !== 'media' && (request.arguments.detail !== undefined || request.arguments.slice !== undefined)) {
            throw new TypeError('detail and slice require format=media.')
          }
          if (request.arguments.notebook_image !== undefined && (format !== 'notebook' || request.arguments.start !== undefined || request.arguments.length !== undefined)) throw new TypeError('notebook_image requires format=notebook without start/length.')
          if (format === 'notebook' && request.arguments.cursor !== undefined) throw new TypeError('Notebook reads use the returned cell start, not attachment cursors.')
          const zipEntry = request.arguments.entry ?? null
          if (zipEntry !== null && (typeof zipEntry !== 'string' || format !== 'zip_entry_text' && format !== 'zip_entry_bytes')) throw new TypeError('entry applies only to zip_entry_text or zip_entry_bytes.')
          if (!entry && format !== 'metadata') throw new TypeError('The attachment index supports metadata only. Read a returned file path for content.')
          const contentHash = entry
            ? entry.kind === 'file'
              ? entry.file.storedFile?.sha256.slice(7) ?? createHash('sha256').update(Buffer.from(entry.file.content, 'base64')).digest('hex')
              : entry.image.sha256?.slice(7) ?? createHash('sha256').update(JSON.stringify([entry.image.messageId, entry.image.imageIndex, entry.image.byteLength])).digest('hex')
            : ''
          const identity: AttachmentPageIdentity = { sessionId: input.sessionId, path: createChatAttachmentReadAddress(id), format, entry: typeof zipEntry === 'string' ? zipEntry : null,
            view: entry ? contentHash : createHash('sha256').update(JSON.stringify(entries.map(item => item.attachmentId))).digest('hex'),
          }
          if (request.arguments.cursor !== undefined && request.arguments.start !== undefined) throw new TypeError('Use either attachment start or cursor, never both.')
          const offset = request.arguments.cursor === undefined ? integerArgument(request.arguments, 'start', 0, 0) : pageOffset(request.arguments.cursor, identity)
          const length = integerArgument(request.arguments, 'length', 25, 1)
          const mediaParts: HarnessContentPart[] = []
          const result = entry
            ? entry.kind === 'file'
              ? await readFile(entry.file, request.arguments, offset, signal, { sessionId: input.sessionId, generation: input.runtimeAuthorityGeneration, contentHash }, {
                  types: providerImageMediaTypes, keyframesEnabled, multimodalFileSupport: providerMultimodalFileSupport, mediaReadRoute: mediaRoute,
                  apiProvider: input.apiProvider, model: input.model, ready: part => mediaParts.push(part),
                })
              : readImageAttachment(entry.image, request.arguments, offset, input.sessionId)
            : {
                attachments: entries.slice(offset, offset + length).map(describeAttachment),
                totalAttachments: entries.length,
                nextOffset: offset + length < entries.length ? offset + length : null,
              }
          assertCurrent()
          const stillVisible = readCurrentAttachments(input.sessionId)
          if (entry
            ? entry.kind === 'file'
              ? !stillVisible.some((candidate) => candidate.kind === 'file' && candidate.attachmentId === entry.attachmentId && candidate.file.content === entry.file.content && candidate.file.storedFile?.id === entry.file.storedFile?.id)
              : !stillVisible.some((candidate) => candidate.kind === 'image' && candidate.attachmentId === entry.attachmentId && candidate.image.byteLength === entry.image.byteLength && candidate.image.sha256 === entry.image.sha256)
            : JSON.stringify(stillVisible.map((candidate) => candidate.attachmentId)) !== JSON.stringify(entries.map((candidate) => candidate.attachmentId))) {
            throw new Error('Attachment history changed while reading. Read the current attachment list again.')
          }
          if (!isJsonObject(result)) throw new TypeError('Invalid attachment read result.')
          const payload = format === 'notebook' || format === 'media' ? result : pageResult(result, identity, request.arguments)
          const payloadText = JSON.stringify(payload)
          return { status: 'completed', content: [{ type: 'text', text: payloadText }, ...mediaParts], programData: JSON.parse(payloadText) as JsonObject }
        } catch (error) {
          return { status: request.signal.aborted || input.dispatchSignal?.aborted ? 'cancelled' : 'failed', retryable: false, reasonCode: 'chat_attachment_read_failed', content: [{ type: 'text', text: error instanceof Error ? error.message : 'Attachment read failed.' }] }
        }
      } },
    })
    return (await resolver(context)).map(tool => Object.freeze({ ...tool, execute: async (request: Parameters<HarnessTool['execute']>[0]) => {
      if ((tool.name === mediaEntry.wireName && typeof request.arguments.path === 'string' && /^https?:/iu.test(request.arguments.path.trim()))
        || isChatAttachmentReadAddress(request.arguments.path)) return tool.execute(request)
      if (tool.name === mediaEntry.wireName) return input.workspaceMediaReader?.execute(request) ?? {
        status: 'failed' as const, content: [{ type: 'text' as const, text: 'No filesystem media authority is bound to this turn. Use a current-session attachment address.' }],
      }
      if (tool.name === keyframesEntry.wireName) return input.workspaceKeyframesReader?.execute(request) ?? {
        status: 'failed' as const, content: [{ type: 'text' as const, text: 'No filesystem video authority is bound to this turn. Use a current-session attachment address.' }],
      }
      const workspacePdfOrNotebookOrMedia = Boolean(input.workspaceReader)
        && (request.arguments.format === 'notebook'
          || request.arguments.format === 'pdf_text'
          || request.arguments.format === 'media'
          || request.arguments.format === undefined)
        && request.arguments.cursor === undefined
        && request.arguments.entry === undefined
        && (request.arguments.format === 'media' || (request.arguments.detail === undefined && request.arguments.slice === undefined))
      if (!workspacePdfOrNotebookOrMedia && ['format', 'cursor', 'start', 'length', 'entry', 'notebook_image', 'detail', 'slice'].some(key => request.arguments[key] !== undefined)) return {
        status: 'failed' as const, content: [{ type: 'text' as const, text: 'Attachment format/start/cursor/length/entry require a hongbaoshu://attachment address.' }],
      }
      if (input.workspaceReader) return input.workspaceReader.execute(request)
      return { status: 'failed' as const, content: [{ type: 'text' as const, text: 'No filesystem read authority is bound to this turn. Use a current-session attachment address.' }] }
    } }))
  }
}

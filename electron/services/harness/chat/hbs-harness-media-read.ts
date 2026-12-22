// SPDX-License-Identifier: MPL-2.0
import {
  assertObjectJsonSchema, isJsonObject, validateToolArguments,
  type HarnessFilePart, type HarnessToolDefinition, type JsonObject,
} from '@hongbaoshu/harness-core'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import {
  classifyGoogleMultimodalFileMimeType, createHbsStoredFileContentUrl, parseGoogleMultimodalSliceInput,
} from '@shared/providers/googleMultimodalFiles'
import { canonicalYoutubeUrl, createMediaReadParameters, type MediaReadRoute } from '@shared/tools/mediaRead'
import { detectPreviewMimeTypeFromSignature, inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { openChatStoredFile } from '../../persistence/chat-stored-file'
import { probeMediaReadSource } from '../../workspace/media/media-read-source'
import type { HbsHarnessToolHostOutcome, HbsHarnessToolRegistration } from './hbs-harness-tool-resolver'

/** Accept a previously issued Gemini call without restoring AV to read's public schema. */
export function legacyMediaSliceValidation(schema: HarnessToolDefinition['inputSchema']): Pick<HbsHarnessToolRegistration, 'schemaValidation' | 'validate'> {
  assertObjectJsonSchema(schema)
  return {
    schemaValidation: 'host',
    validate(args) {
      if (isJsonObject(args) && args.format === 'media' && isJsonObject(args.slice)
        && (args.slice.audio !== undefined || args.slice.video !== undefined)) {
        try {
          parseGoogleMultimodalSliceInput(args.slice, args.slice.audio !== undefined ? 'audio' : 'video')
          const { slice: _slice, ...regular } = args
          return validateToolArguments(schema, regular)
        } catch {
          // Invalid legacy inputs still receive ordinary schema diagnostics.
        }
      }
      return validateToolArguments(schema, args)
    },
  }
}

function selectTracks(args: JsonObject, category: 'audio' | 'video', probe?: Awaited<ReturnType<typeof probeMediaReadSource>>) {
  const tracks = args.tracks
  if (tracks !== undefined && args.content_layers !== undefined) throw new Error('Use either tracks or content_layers.')
  const layers = Array.isArray(tracks) ? tracks.map(track => track === 'video' ? 'frames' : 'audio') : args.content_layers
  const window = { startOffsetSeconds: args.start_sec, endOffsetSeconds: args.end_sec }
  if (window.endOffsetSeconds !== undefined && Number(window.endOffsetSeconds) <= Number(window.startOffsetSeconds ?? 0)) {
    throw new Error('end_sec must be greater than start_sec.')
  }
  if (probe && (Number(args.start_sec ?? 0) >= probe.duration || Number(args.end_sec ?? 0) > probe.duration)) {
    throw new Error(`The requested interval is outside [0, ${probe.duration}) source seconds.`)
  }
  if (category === 'audio') {
    if (Array.isArray(tracks) && tracks.includes('video')) throw new Error('This source has no video track.')
    if (args.content_layers !== undefined || args.fps !== undefined || args.processing !== undefined || args.detail !== undefined) {
      throw new Error('Audio files support tracks and source offsets only.')
    }
    return parseGoogleMultimodalSliceInput({ audio: window }, category)
  }
  if (probe && !probe.hasAudio && Array.isArray(layers) && (layers.includes('audio') || layers.includes('transcript'))) {
    throw new Error('This video has no audio track.')
  }
  if ((args.processing === 'auto' || args.processing === 'agentic') && (layers !== undefined || args.start_sec !== undefined || args.end_sec !== undefined || args.fps !== undefined)) {
    throw new Error(`Use ${args.processing} only with a whole video, without start_sec, end_sec, fps, tracks or content_layers.`)
  }
  if (args.fps !== undefined && Array.isArray(layers) && !layers.includes('frames')) throw new Error('fps requires video frames.')
  return parseGoogleMultimodalSliceInput({
    video: { ...window, fps: args.fps, processing: args.processing, contentLayers: layers },
  }, category)
}

/** Resolve before filesystem dispatch, including for routes without workspace authority. */
export function projectRemoteMediaRead(args: JsonObject, route: MediaReadRoute, youtubeDisabled?: boolean): HbsHarnessToolHostOutcome | undefined {
  if (typeof args.path !== 'string' || !/^https?:/iu.test(args.path.trim())) return
  const url = canonicalYoutubeUrl(args.path)
  if (!url || route !== 'google' || youtubeDisabled) {
    const message = (route === 'google' && !youtubeDisabled
      ? 'Only public YouTube HTTPS videos are supported as external URLs.'
      : 'This provider cannot read external video URLs directly.')
      + ' Open the page in an embedded browser tab with browser, use record_clip or record_start / record_stop, then pass the returned attachmentUri (hongbaoshu://attachment/<id>) to media_read as path.'
    return { status: 'failed', retryable: false, reasonCode: 'media_read_external_url_unsupported',
      content: [{ type: 'text', text: message }], programData: { message, tool: 'browser', action: 'record_clip' } }
  }
  try {
    const schema = createMediaReadParameters(route)
    assertObjectJsonSchema(schema)
    const validation = validateToolArguments(schema, args)
    if (!validation.valid) throw new TypeError(JSON.stringify(validation.issues))
    const slice = selectTracks(args, 'video')
    const detail = args.detail
    const part: HarnessFilePart = {
      type: 'file', name: 'youtube.mp4', source: { type: 'url', url, mediaType: 'video/mp4' },
      ...(slice ? { slice } : {}),
      ...(detail === 'auto' || detail === 'high' || detail === 'low' || detail === 'original' ? { detail } : {}),
    }
    const text = JSON.stringify({ path: url, category: 'video', mediaType: 'video/mp4', slice, detail, transfer: 'youtube_url' })
    return { status: 'completed', content: [{ type: 'text', text }, part], programData: JSON.parse(text) as JsonObject, displayJson: text }
  } catch (error) {
    return { status: 'failed', retryable: false, reasonCode: 'media_read_failed',
      content: [{ type: 'text', text: error instanceof Error ? error.message : 'Invalid media selection.' }] }
  }
}

/** Both authorities hand off immutable originals. A selection describes analysis,
 * never a promise that an upstream file upload will be physically cropped. */
export async function projectHbsHarnessMediaRead(input: Readonly<{
  args: JsonObject
  path: string
  name: string
  mimeType?: string
  route: MediaReadRoute
  storedFile: ChatStoredFile
  signal: AbortSignal
}>): Promise<HbsHarnessToolHostOutcome> {
  const { args, name, path, route, storedFile, signal } = input
  signal.throwIfAborted()
  const schema = createMediaReadParameters(route)
  assertObjectJsonSchema(schema)
  const validation = validateToolArguments(schema, args)
  if (!validation.valid) throw new TypeError(JSON.stringify(validation.issues))
  if (storedFile.byteLength === 0) throw new TypeError('Empty media file.')
  const original = await openChatStoredFile(storedFile)
  try {
    const header = Buffer.alloc(128)
    const { bytesRead } = await original.handle.read(header, 0, header.length, 0)
    let mediaType = detectPreviewMimeTypeFromSignature(header.subarray(0, bytesRead))
      ?? (input.mimeType && input.mimeType !== 'application/octet-stream' ? input.mimeType : inferPreviewMimeTypeFromPath(name))
    if (!/^(?:audio|video)\//u.test(mediaType)) throw new TypeError('media_read accepts audio or video only.')
    // Local decoding is required by the OpenAI callback. Google reads the
    // original natively, so unavailable probing leaves duration/tracks unknown.
    const probe = await probeMediaReadSource(original.absolutePath, signal).catch((error: unknown) => {
      signal.throwIfAborted()
      if (route !== 'google') throw error
      return undefined
    })
    if (probe && !probe.video && !probe.hasAudio) throw new Error('This source contains no audio or video streams.')
    const category = probe ? (probe.video ? 'video' : 'audio') : mediaType.startsWith('video/') ? 'video' : 'audio'
    if (category === 'audio' && mediaType === 'video/mp4') mediaType = 'audio/mp4'
    if (category === 'audio' && mediaType === 'video/webm') mediaType = 'audio/webm'
    if (!mediaType.startsWith(category + '/')) throw new TypeError('The media container does not match its tracks.')
    if (route === 'google') {
      const classified = classifyGoogleMultimodalFileMimeType(mediaType, name)
      if (classified?.category !== category) throw new Error(`This Google route cannot accept ${mediaType} natively.`)
      mediaType = classified.mimeType
    }
    const slice = selectTracks(args, category, probe)
    const detail = args.detail
    const part: HarnessFilePart = {
      type: 'file', name,
      source: {
        type: 'url', url: createHbsStoredFileContentUrl(storedFile, route), mediaType,
        byteLength: storedFile.byteLength, sha256: storedFile.sha256,
      },
      ...(slice ? { slice } : {}),
      ...(detail === 'auto' || detail === 'high' || detail === 'low' || detail === 'original' ? { detail } : {}),
    }
    const receipt = {
      path, name, category, mediaType, sourceVersion: storedFile.sha256, byteLength: storedFile.byteLength,
      ...(slice ? { slice } : {}), ...(part.detail ? { detail } : {}),
      ...(probe ? { durationSec: probe.duration, hasAudio: probe.hasAudio, hasVideo: Boolean(probe.video) } : {}),
      transfer: route === 'google' ? 'whole_original_for_native_analysis'
        : category === 'audio' || slice?.video?.contentLayers?.every(layer => layer === 'audio')
          ? 'selected_audio_mono_16khz' : 'versioned_local_reference',
    }
    const text = JSON.stringify(receipt)
    await original.verify()
    signal.throwIfAborted()
    return { status: 'completed', content: [{ type: 'text', text }, part], programData: JSON.parse(text) as JsonObject, displayJson: text }
  } finally {
    await original.handle.close()
  }
}

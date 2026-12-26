// SPDX-License-Identifier: MPL-2.0
import {
  assertObjectJsonSchema, isJsonObject, validateToolArguments,
  type HarnessFilePart, type HarnessTool, type HarnessToolDefinition, type JsonObject,
} from '@hongbaoshu/harness-core'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import {
  classifyGoogleMultimodalFileMimeType, createHbsStoredFileContentUrl, parseGoogleMultimodalSliceInput,
} from '@shared/providers/googleMultimodalFiles'
import { canonicalYoutubeUrl, createMediaReadParameters, nativeMediaReader, type MediaReader } from '@shared/tools/mediaRead'
import { detectPreviewMimeTypeFromSignature, inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { openChatStoredFile } from '../../persistence/chat-stored-file'
import { mediaReviewExperiment, reviewMediaClip } from '../../workspace/media/media-review'
import { probeMediaReadSource } from '../../workspace/media/media-read-source'
import type { HbsHarnessToolHostOutcome, HbsHarnessToolRegistration } from './tool-resolver'

/** Only direct calls can own a handle. Nested calls are awaited by their script. */
export function projectAsyncMediaReview(tool: HarnessToolDefinition, nativeAsync = mediaReviewExperiment.nativeAsync) {
  if (tool.name !== 'media_read' || !isJsonObject(tool.inputSchema.properties) || !tool.inputSchema.properties.review) return
  const inputSchema = { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
    task_handle: { type: 'string', minLength: 1, description: nativeAsync
      ? 'Reviews run in background. Optional unique handle for wait_for_tools. Results arrive automatically.'
      : 'Set a unique handle to review a past clip while continuing independent work. Result arrives automatically. Omit if needed now.' },
  } }
  assertObjectJsonSchema(inputSchema)
  return { inputSchema, async: true as const }
}

export function bindAsyncMediaReview(tool: HarnessTool, nativeAsync = mediaReviewExperiment.nativeAsync): HarnessTool {
  const surface = tool.modelVisibility !== 'programmatic' && projectAsyncMediaReview(tool, nativeAsync)
  if (!surface) return tool
  return { ...tool, ...surface, ...(!nativeAsync && { asyncSampling: 'named' as const }),
    execute(context) {
      const { task_handle: handle, ...args } = context.arguments
      if (handle === undefined) return tool.execute(context)
      if (context.parentCallId || typeof handle !== 'string' || !handle.trim() || !args.review) {
        return { status: 'failed', content: [{ type: 'text', text: 'Use task_handle on a direct review or the outer run_tool_script only.' }] }
      }
      return tool.execute({ ...context, arguments: args })
    },
  }
}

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

/** Compact capabilities for a specific receipt, without eagerly attaching any frames. */
export function mediaReadOptions(reader: MediaReader | undefined, frames: boolean, hasAudio = true, hasVideo = true) {
  return {
    ...(nativeMediaReader(reader) && { media_read: 'native' }),
    ...(typeof reader === 'object' && reader.review.tracks.some(track => track === 'video' ? hasVideo : hasAudio)
      && { review: 'media_read with review question' }),
    ...(frames && { extract_keyframes: 'scene pairs or intervals, times_only skips images' }),
  }
}

/** Resolve before filesystem dispatch, including for routes without workspace authority. */
export function projectRemoteMediaRead(args: JsonObject, reader: MediaReader, youtubeDisabled?: boolean): HbsHarnessToolHostOutcome | undefined {
  if (typeof args.path !== 'string' || !/^https?:/iu.test(args.path.trim())) return
  const route = nativeMediaReader(reader)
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
    if (args.metadata_only || args.source_version !== undefined) throw new Error('Metadata and source versions require a local file or session attachment.')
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
  route: MediaReader
  sessionId?: string
  assertCurrent?: () => void
  storedFile: ChatStoredFile
  signal: AbortSignal
}>): Promise<HbsHarnessToolHostOutcome> {
  const { args, name, path, storedFile, signal } = input
  const route = nativeMediaReader(input.route)
  signal.throwIfAborted()
  const schema = createMediaReadParameters(input.route)
  assertObjectJsonSchema(schema)
  const validation = validateToolArguments(schema, args)
  if (!validation.valid) throw new TypeError(JSON.stringify(validation.issues))
  const question = typeof args.review === 'string' ? args.review.trim() : undefined
  if (question !== undefined && (!question || args.metadata_only || args.detail !== undefined
    || args.processing !== undefined || args.content_layers !== undefined)) {
    throw new Error('Use review with a non-empty question, optional start_sec, end_sec, tracks and video fps only.')
  }
  if (args.fps !== undefined && !question && route !== 'google') throw new Error('fps on this route requires a video review.')
  if (!route && !question && !args.metadata_only) throw new Error('No native reader. Set metadata_only or supply a review question for media.understand.')
  if (storedFile.byteLength === 0) throw new TypeError('Empty media file.')
  if (args.source_version !== undefined && args.source_version !== storedFile.sha256) {
    throw new Error('Media changed since the previous read. Check the new source before selecting a range.')
  }
  const original = await openChatStoredFile(storedFile)
  try {
    const header = Buffer.alloc(128)
    const { bytesRead } = await original.handle.read(header, 0, header.length, 0)
    let mediaType = detectPreviewMimeTypeFromSignature(header.subarray(0, bytesRead))
      ?? (input.mimeType && input.mimeType !== 'application/octet-stream' ? input.mimeType : inferPreviewMimeTypeFromPath(name))
    if (!/^(?:audio|video)\//u.test(mediaType)) throw new TypeError('media_read accepts audio or video only.')
    // Metadata requests can still identify the verified original without a decoder.
    // Only tolerate a missing executable here, never a missing source file.
    let missingProbe = false
    const probe = await probeMediaReadSource(original.absolutePath, signal).catch((error: unknown) => {
      signal.throwIfAborted()
      if (args.metadata_only && typeof error === 'object' && error !== null
        && 'code' in error && error.code === 'ENOENT'
        && 'syscall' in error && error.syscall === 'spawn ffprobe'
        && 'path' in error && error.path === 'ffprobe') {
        missingProbe = true
        return undefined
      }
      // Google can read the whole original natively. OpenAI and reviews need local decoding.
      if (route !== 'google' || question) throw error
      return undefined
    })
    if (probe && !probe.video && !probe.hasAudio) throw new Error('This source contains no audio or video streams.')
    const category = probe ? (probe.video ? 'video' : 'audio') : mediaType.startsWith('video/') ? 'video' : 'audio'
    if (category === 'audio' && mediaType === 'video/mp4') mediaType = 'audio/mp4'
    if (category === 'audio' && mediaType === 'video/webm') mediaType = 'audio/webm'
    if (!mediaType.startsWith(category + '/')) throw new TypeError('The media container does not match its tracks.')
    if (route === 'google' && !question) {
      const classified = classifyGoogleMultimodalFileMimeType(mediaType, name)
      if (classified?.category !== category) throw new Error(`This Google route cannot accept ${mediaType} natively.`)
      mediaType = classified.mimeType
    }
    const slice = selectTracks(args, category, probe)
    const detail = args.detail
    let review
    if (question) {
      if (typeof input.route !== 'object' || !input.sessionId || !input.assertCurrent || !probe) throw new Error('Media review unavailable.')
      const selected = Array.isArray(args.tracks) ? args.tracks : undefined
      const tracks: ('audio' | 'video')[] = []
      if (probe.video && (!selected || selected.includes('video'))) tracks.push('video')
      if (probe.hasAudio && (!selected || selected.includes('audio'))) tracks.push('audio')
      const check = input.assertCurrent
      review = await reviewMediaClip({
        source: original.absolutePath, sessionId: input.sessionId, review: input.route.review, question, tracks, fps: slice?.video?.fps,
        start: Number(args.start_sec ?? 0), end: Number(args.end_sec ?? probe.duration), signal,
        async verify() { await original.verify(); check() },
      })
      if (review.failure) {
        return {
          status: 'failed', retryable: false, reasonCode: 'media_review_failed', programData: review.failure,
          content: [{ type: 'text', text: JSON.stringify(review.failure) }],
        }
      }
    }
    const part: HarnessFilePart | undefined = !route || args.metadata_only || review ? undefined : {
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
      ...(slice && !missingProbe ? { slice } : {}), ...(part?.detail ? { detail } : {}), ...(review && { review }),
      ...(missingProbe ? { probeUnavailable: 'ffprobe not found. Duration, tracks and selected offsets could not be verified.' } : {}),
      ...(probe ? { durationSec: probe.duration, hasAudio: probe.hasAudio, hasVideo: Boolean(probe.video) } : {}),
      transfer: args.metadata_only ? 'metadata_only' : review ? 'selected_clip_for_review' : route === 'google' ? 'whole_original_for_native_analysis'
        : category === 'audio' || slice?.video?.contentLayers?.every(layer => layer === 'audio')
          ? 'selected_audio_mono_16khz' : 'versioned_local_reference',
    }
    const text = JSON.stringify(receipt)
    await original.verify()
    signal.throwIfAborted()
    return { status: 'completed', content: [{ type: 'text', text }, ...(part ? [part] : [])], programData: JSON.parse(text) as JsonObject, displayJson: text }
  } finally {
    await original.handle.close()
  }
}

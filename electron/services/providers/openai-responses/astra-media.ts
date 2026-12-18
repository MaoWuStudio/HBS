// SPDX-License-Identifier: MPL-2.0
import type {
  ResponseInputItem, ResponseVideoFrameOptions, ResponseVideoMediaInput, ResponseVideoMetadataInput,
  ResponseVideoReadCallInput, ResponseVideoReadCallOutputInput,
} from 'openai/resources/responses/responses'
import type { VideoInterval } from '@shared/providers/openaiAstra'

export type VideoSource = Readonly<{
  kind: 'video'
  id: string
  metadata: ResponseVideoMetadataInput & { source_fps: number }
  intervals: readonly VideoInterval[]
  extract: (start: number, end: number, frames: ResponseVideoFrameOptions | undefined, audio: boolean, signal: AbortSignal) => Promise<ResponseVideoMediaInput>
}>
export type AstraSource = VideoSource | Readonly<{ kind: 'audio'; url: string; seconds: number }>

export function matchingIntervals(payload: unknown, keywords: readonly string[], duration: number): VideoInterval[] {
  if (!payload || typeof payload !== 'object' || !('segments' in payload) || !Array.isArray(payload.segments)) return []
  const matches: VideoInterval[] = []
  for (const segment of payload.segments) {
    if (!segment || typeof segment !== 'object') continue
    const { start, end, text } = segment
    if (typeof text !== 'string' || !keywords.some(word => word.trim() && text.toLowerCase().includes(word.trim().toLowerCase()))) continue
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < Math.min(duration, end)) {
      matches.push({ start, end: Math.min(duration, end) })
    }
  }
  return matches
}

function validFrames(frames: ResponseVideoFrameOptions, metadata: ResponseVideoMetadataInput): boolean {
  const { fps, size, crop } = frames
  const positive = (v: number) => Number.isSafeInteger(v) && v > 0
  if (!Number.isFinite(fps) || fps <= 0 || (size && (!positive(size.width) || !positive(size.height)))) return false
  if (!crop) return true
  return Number.isSafeInteger(crop.x) && Number.isSafeInteger(crop.y) && crop.x >= 0 && crop.y >= 0
    && positive(crop.width) && positive(crop.height)
    && crop.x + crop.width <= metadata.width && crop.y + crop.height <= metadata.height
}

async function fulfillRead(source: VideoSource, call: ResponseVideoReadCallInput, signal: AbortSignal): Promise<ResponseVideoReadCallOutputInput> {
  const result = (output: ResponseVideoReadCallOutputInput['output']): ResponseVideoReadCallOutputInput => ({
    type: 'video_read_call_output', call_id: call.call_id, execution: 'client', status: 'completed', output,
  })
  const { start_seconds: start, end_seconds: end, modalities, frames } = call
  if (call.video_id !== source.id || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end
    || end > source.metadata.duration_seconds || !source.intervals.some(i => start >= i.start && end <= i.end)) {
    return result('Outside the authorized candidate intervals. Select one of the listed intervals.')
  }
  if (!Array.isArray(modalities) || !modalities.length || modalities.some(m => m !== 'frames' && m !== 'audio')) {
    return result('Specify frames or audio.')
  }
  const image = modalities.includes('frames')
  const audio = modalities.includes('audio') && source.metadata.has_audio
  if (image && (!frames || !validFrames(frames, source.metadata))) return result('Invalid frame rate, crop or dimensions.')
  if (!image && !audio) return result('No audio track.')
  if (audio && end - start < 0.0125) return result('Audio requires at least 12.5 ms.')
  signal.throwIfAborted()
  try {
    const output = await source.extract(start, end, image ? frames ?? undefined : undefined, audio, signal)
    signal.throwIfAborted()
    return result(output)
  } catch {
    signal.throwIfAborted()
    return result('Could not decode the requested media. Try a shorter interval or a different sample rate.')
  }
}

export function clientVideoItem(item: { type?: string | null; execution?: unknown }): boolean {
  return (item.type === 'video_read_call' || item.type === 'video_metadata_call') && item.execution === 'client'
}

type ToolMedia = ReadonlyMap<string, AstraSource | { kind: 'unavailable'; reason: string }>

function ordinaryOutput(item?: ResponseInputItem) {
  return item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output'
}

/** Keep bytes out of durable continuations. Reconstruct authorized results in call order on each stateless replay. */
export async function projectAstraMedia(
  input: ResponseInputItem[], review: AstraSource | undefined, signal: AbortSignal,
  batches: ReadonlyMap<ResponseInputItem, number> = new Map(),
  reads: ToolMedia = new Map(),
) {
  const inlineLimit = 512 * 1024 * 1024
  let inlineBytes = 0
  let decodedAudioBytes = 0
  for (const item of input) {
    const parts = ordinaryOutput(item) ? item.output : 'content' in item ? item.content : undefined
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part.type === 'input_image' && part.image_url?.startsWith('data:')) inlineBytes += part.image_url.length
    }
  }
  const items: ResponseInputItem[] = []
  const videos = new Map<string, VideoSource>()
  let seconds = 0
  const insert = (source: AstraSource, callId?: string) => {
    const label = callId ? `media_read result for ${callId}. ` : ''
    if (source.kind === 'audio') {
      const bytes = Buffer.byteLength(source.url.slice(source.url.indexOf(',') + 1), 'base64')
      if (inlineBytes + source.url.length >= inlineLimit || decodedAudioBytes + bytes > 64 * 1024 * 1024) {
        if (!callId) throw new Error('当前请求的图片和音频超过了内联媒体上限。')
        items.push({ role: 'user', type: 'message', content: [{ type: 'input_text', text: label + 'Audio exceeds the remaining inline budget. Request a shorter interval.' }] })
        return
      }
      inlineBytes += source.url.length
      decodedAudioBytes += bytes
      items.push({ role: 'user', type: 'message', content: [
        ...(callId ? [{ type: 'input_text' as const, text: label + 'First audio track converted to mono 16 kHz WAV.' }] : []),
        { type: 'input_audio', audio_url: source.url },
      ] })
      seconds += source.seconds
    } else {
      const known = videos.has(source.id)
      videos.set(source.id, source)
      items.push({ role: 'user', type: 'message', content: [
        ...(known ? [] : [{ type: 'input_video_reference' as const, video_id: source.id, execution: 'client' as const }]),
        { type: 'input_text', text: label + (known ? `Reuse video ${source.id}. ` : '')
          + 'Authorized candidate intervals in source seconds [start, end): ' + JSON.stringify(source.intervals)
          + (callId && !source.metadata.has_audio ? ' No audio available for this reference.' : '') },
      ] })
    }
  }
  const firstCall = input.findIndex(item => review?.kind === 'video' && clientVideoItem(item)
    && 'video_id' in item && item.video_id === review.id)
  let afterUser = firstCall < 0 ? input.length : firstCall
  while (afterUser > 0) {
    const candidate = input[afterUser - 1]
    if ('role' in candidate && candidate.role === 'user') break
    afterUser--
  }

  const calls = new Set<string>()
  const pending = new Map<string, ResponseInputItem>()
  const order: string[] = []
  // Only coalesce adjacent results of the same response. Leave unrelated
  // asynchronous outputs and synthetic context at their original positions.
  const flush = () => {
    const opened: string[] = []
    const append = (id: string) => {
      const item = pending.get(id)
      if (!item) return
      items.push(item)
      pending.delete(id)
      if (item.type === 'function_call_output' && reads.has(id)) opened.push(id)
    }
    order.forEach(append)
    for (const id of pending.keys()) append(id)
    order.length = 0
    for (const id of opened) {
      const source = reads.get(id)!
      if (source.kind === 'unavailable') {
        items.push({ role: 'user', type: 'message', content: [{ type: 'input_text', text: `media_read ${id}: ${source.reason}` }] })
      } else insert(source, id)
    }
  }
  let batch: number | undefined
  for (const [index, item] of input.entries()) {
    const current = batches.get(item)
    const ordinary = ordinaryOutput(item)
    if (!ordinary && (current !== batch || (current === undefined && pending.size))) flush()
    batch = current
    if (review && index === afterUser) insert(review)
    if (ordinary) {
      if (!item.call_id) { flush(); items.push(item); continue }
      if (pending.has(item.call_id)) throw new Error('重复的工具结果。')
      pending.set(item.call_id, item)
      if (!ordinaryOutput(input[index + 1])) flush()
      continue
    }
    if (current !== undefined && (item.type === 'function_call' || item.type === 'custom_tool_call')) {
      order.push(item.call_id)
    }
    if (item.type !== 'video_read_call' && item.type !== 'video_metadata_call') {
      items.push(item)
      continue
    }
    if (item.execution !== 'client') {
      if (!review) items.push(item)
      continue
    }
    const source = item.video_id && videos.get(item.video_id)
    if (!source) continue
    if (!item.call_id || calls.has(item.call_id) || order.includes(item.call_id)) throw new Error('无效或重复的视频调用。')
    calls.add(item.call_id)
    order.push(item.call_id)
    items.push(item)
    if (item.type === 'video_metadata_call') {
      pending.set(item.call_id, { type: 'video_metadata_call_output', execution: 'client', call_id: item.call_id, output: source.metadata })
    } else {
      const result = await fulfillRead(source, item, signal)
      if (typeof result.output !== 'string') {
        const audio = result.output.audio?.audio_url
        const audioBytes = audio ? Buffer.byteLength(audio.slice(audio.indexOf(',') + 1), 'base64') : 0
        const bytes = (audio?.length ?? 0) + (result.output.frames ?? []).reduce((sum, frame) => sum + frame.image_url.length, 0)
        if (inlineBytes + bytes >= inlineLimit || decodedAudioBytes + audioBytes > 64 * 1024 * 1024) {
          pending.set(item.call_id, { ...result, output: 'Read exceeds the remaining inline media budget. Request a shorter interval or fewer frames.' })
          continue
        }
        decodedAudioBytes += audioBytes
        inlineBytes += bytes
        if (audio) seconds += item.end_seconds - item.start_seconds
      }
      pending.set(item.call_id, result)
    }
  }
  flush()
  if (review && afterUser === input.length) insert(review)
  return { input: items, seconds, videoIds: new Set(videos.keys()) }
}

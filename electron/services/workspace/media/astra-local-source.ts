// SPDX-License-Identifier: MPL-2.0
import { decodeLocalMedia as decode, probeMediaReadSource } from './media-read-source'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResponseVideoMediaInput } from 'openai/resources/responses/responses'
import type { HarnessFilePart } from '@hongbaoshu/harness-core'
import { parseHbsStoredFileContentUrl, readHbsStoredMediaRoute } from '@shared/providers/googleMultimodalFiles'
import type { AstraMedia } from '@shared/providers/openaiAstra'
import { openChatStoredFile, verifyChatStoredFile } from '../../persistence/chat-stored-file'
import { readSessionFileAttachment } from '../../persistence/database/session-file-attachments'
import { matchingIntervals, type AstraSource, type VideoSource } from '../../providers/openai-responses/astra-media'
import { MediaToolingService } from './media-tooling'

async function wav(path: string, signal: AbortSignal, start: number, end: number) {
  const duration = end - start
  const maxInlineBytes = 50 * 1024 * 1024
  // Mono 16 kHz PCM fits a full 20-minute recording in a 50 MiB inline WAV.
  if (duration > 20 * 60) {
    throw new Error('所选音频超出 Responses 内联 WAV 上限，请缩短片段。')
  }
  const bytes = await decode('ffmpeg', ['-ss', String(start), '-t', String(duration), '-i', path, '-map', '0:a:0',
    '-af', `atrim=duration=${duration}`, '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1'], signal)
  // FFmpeg cannot seek back to update pipe headers. Finalize both RIFF lengths.
  const data = bytes.indexOf('data', 12, 'ascii')
  if (data < 0 || bytes.length - data - 8 < 400 || 22 + Math.ceil(bytes.length / 3) * 4 > maxInlineBytes) {
    throw new Error('音频片段无法按 Responses 的内联格式发送。')
  }
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.writeUInt32LE(bytes.length - data - 8, data + 4)
  return bytes
}

function extractFrom(path: string): VideoSource['extract'] {
  return async (start, end, frames, audio, signal) => {
    const result: ResponseVideoMediaInput = {}
    if (frames) {
      const { fps, size, crop } = frames
      const filter = [`trim=duration=${end - start}`, 'setpts=PTS-STARTPTS',
        `fps=fps=${fps}:round=up`, ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
        ...(size ? [`scale=${size.width}:${size.height}`] : [])].join(',')
      const data = await decode('ffmpeg', ['-ss', String(start), '-t', String(end - start), '-i', path, '-map', '0:V:0', '-vf', filter, '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], signal)
      const images: NonNullable<ResponseVideoMediaInput['frames']> = []
      // Walk PNG chunks; compressed pixels can contain any byte sequence, including the IEND marker.
      for (let offset = 0; offset < data.length;) {
        const begin = offset
        offset += 8
        for (;;) {
          const size = data.readUInt32BE(offset)
          const endOfImage = data.toString('ascii', offset + 4, offset + 8) === 'IEND'
          offset += size + 12
          if (offset > data.length) throw new Error('Incomplete video frame')
          if (endOfImage) break
        }
        if (offset - begin > 50 * 1024 * 1024) throw new Error('Oversized video frame')
        const timestamp = start + images.length / fps
        if (timestamp >= end) break
        images.push({ timestamp_seconds: timestamp, image_url: 'data:image/png;base64,' + data.subarray(begin, offset).toString('base64') })
      }
      if (!images.length) throw new Error('No frames')
      result.frames = images
    }
    if (audio) {
      const bytes = await wav(path, signal, start, end)
      result.audio = { start_seconds: start, audio_url: 'data:audio/wav;base64,' + bytes.toString('base64') }
    }
    return result
  }
}

async function withScratch<T>(work: (dir: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), 'hbs-astra-'))
  try { return await work(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

export async function prepareLocalAstraSource(
  path: string, identity: string, selection: AstraMedia | { kind: 'read'; part: HarnessFilePart }, signal: AbortSignal,
): Promise<AstraSource> {
  const { duration, video, hasAudio } = await probeMediaReadSource(path, signal)
  const slice = selection.kind === 'read' ? selection.part.slice : undefined
  const window = slice?.video ?? slice?.audio
  const start = window?.startOffsetSeconds ?? 0
  const end = window?.endOffsetSeconds ?? duration
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration) {
    throw new Error('读取区间超出媒体时长。')
  }
  const layers = slice?.video?.contentLayers
  const framesOnly = layers?.length === 1 && layers[0] === 'frames'
  if (selection.kind === 'read' && (!video || (layers?.length === 1 && layers[0] === 'audio'))) {
    if (!hasAudio || layers?.includes('frames')) throw new Error('请求的媒体轨道不可用。')
    const data = await wav(path, signal, start, end)
    return { kind: 'audio', url: 'data:audio/wav;base64,' + data.toString('base64'), seconds: end - start }
  }
  if (selection.kind === 'audio') {
    if (!hasAudio || video) throw new Error('请选择纯音频附件。')
    const data = await wav(path, signal, 0, duration)
    return { kind: 'audio', url: 'data:audio/wav;base64,' + data.toString('base64'), seconds: duration }
  }
  const [numerator, denominator] = String(video?.avg_frame_rate === '0/0' ? video.r_frame_rate : video?.avg_frame_rate).split('/').map(Number)
  const fps = numerator / denominator
  if (!video || !Number.isFinite(fps) || fps <= 0 || !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height)) {
    throw new Error('无法确认视频尺寸或帧率。')
  }
  // FFmpeg autorotates before applying crop and scale. Advertise those same display coordinates.
  const matrix = Array.isArray(video.side_data_list)
    ? video.side_data_list.find((entry: unknown) => entry && typeof entry === 'object' && 'rotation' in entry) : undefined
  const rotation = Number(matrix?.rotation ?? video.tags?.rotate ?? 0)
  const swap = Math.abs(rotation % 180) === 90
  const intervals = selection.kind === 'read' ? [{ start, end }] : selection.kind === 'video' ? selection.intervals : await withScratch(async directory => {
    if (!hasAudio) throw new Error('此视频没有音轨，请手动指定候选区间。')
    const audio = join(directory, 'track.wav')
    await decode('ffmpeg', ['-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'wav', audio], signal, true)
    // Use the local tool directly. The workspace extraction service permits a cloud STT fallback.
    const transcript = await new MediaToolingService().transcribeMediaFile(audio, join(directory, 'timed.txt'), { profile: 'timed', signal })
    signal.throwIfAborted()
    if (!transcript.ok) throw new Error('本地 Whisper 不可用或转写失败。未转用云端。')
    const segments: unknown = JSON.parse(await readFile(join(directory, 'timed.json'), 'utf8'))
    return matchingIntervals(segments, selection.keywords, duration)
  })
  if (!intervals.length) throw new Error('本地转写没有匹配片段，请调整关键词或指定时间段。')
  if (intervals.some(range => range.end > duration)) throw new Error('候选时间段超出视频时长。')
  return {
    kind: 'video', id: createHash('sha256').update(JSON.stringify(framesOnly ? [identity, intervals, 'frames'] : [identity, intervals])).digest('hex'),
    metadata: { duration_seconds: duration, width: swap ? video.height : video.width, height: swap ? video.width : video.height, has_audio: hasAudio && !framesOnly, source_fps: fps },
    intervals, extract: extractFrom(path),
  }
}

/** The tool has already resolved workspace/session authority and staged immutable bytes.
 * Revalidate the Host receipt around every FFmpeg access, including stateless replay. */
export async function prepareAstraToolSource(part: HarnessFilePart, signal: AbortSignal): Promise<AstraSource> {
  const ref = part.source.type === 'url' && readHbsStoredMediaRoute(part.source.url) === 'openai' && parseHbsStoredFileContentUrl(part.source.url)
  if (!ref || part.source.type !== 'url' || !/^(audio|video)\//u.test(part.source.mediaType)
    || (part.source.sha256 !== undefined && part.source.sha256 !== ref.sha256 && 'sha256:' + part.source.sha256 !== ref.sha256)
    || (part.source.byteLength !== undefined && part.source.byteLength !== ref.byteLength)) throw new Error('音视频版本不可用。')
  const stored = await openChatStoredFile(ref)
  try {
    const source = await prepareLocalAstraSource(stored.absolutePath, ref.sha256, { kind: 'read', part }, signal)
    await stored.verify()
    verifyChatStoredFile(ref)
    if (source.kind === 'audio') return source
    return {
      ...source,
      async extract(...args) {
        verifyChatStoredFile(ref)
        const result = await source.extract(...args)
        verifyChatStoredFile(ref)
        return result
      },
    }
  } finally { await stored.handle.close() }
}

/** Resolve only the admitted attachment of this specific user turn, never a path supplied by a prompt. */
export async function withAstraAttachment<T>(
  sessionId: string, messageId: string, selection: AstraMedia, signal: AbortSignal,
  work: (source: AstraSource) => Promise<T>,
): Promise<T> {
  const file = readSessionFileAttachment(sessionId, { messageId, attachmentIndex: selection.index })
  if (file.name !== selection.name) throw new Error('本轮所选媒体附件已不可用。')
  const digest = file.storedFile?.sha256 ?? createHash('sha256').update(file.content, 'base64').digest('hex')
  const prepare = async (path: string) => work(await prepareLocalAstraSource(path, file.attachmentId + digest, selection, signal))
  if (!file.storedFile) return withScratch(async directory => {
    const path = join(directory, 'media')
    await writeFile(path, Buffer.from(file.content, 'base64'), { signal })
    return prepare(path)
  })
  const stored = await openChatStoredFile(file.storedFile)
  try {
    const result = await prepare(stored.absolutePath)
    await stored.verify()
    return result
  } finally {
    await stored.handle.close()
  }
}

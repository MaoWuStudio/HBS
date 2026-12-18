// SPDX-License-Identifier: MPL-2.0
import { parseRationalRate, RATE_30 } from '../../../contracts-store/src/contracts/time.ts'
import type { MediaFactIndex } from '../../../contracts-store/src/contracts/facts.ts'
import { commandText, localPath, record, textField, toolsFrom } from '../toolchain/process.ts'
import { decimalUs, intervalsVary, readVfrPtsMap } from './vfrPtsMap.ts'

function rate(value: unknown) {
  if (value === undefined || value === '0/0' || value === '0/1' || value === 'N/A') return undefined
  const fields = textField(value, '有理数').split('/')
  if (fields.length !== 2) throw new TypeError('帧率或时间基无效')
  return parseRationalRate({ num: Number(fields[0]), den: Number(fields[1]) })
}
function uint(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') throw new TypeError('流参数不是数字')
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('流参数无效')
  return n
}
export function parseProbeMetadata(input: unknown) {
  const data = record(input)
  const format = record(data.format)
  if (!Array.isArray(data.streams)) throw new Error('文件缺少流信息')
  const rows = data.streams.map(item => record(item))
  const video = rows.find(s => s.codec_type === 'video' && (!s.disposition || !record(s.disposition).attached_pic))
  const audio = rows.find(s => s.codec_type === 'audio')
  const streams: MediaFactIndex['streams'] = rows.map(s => {
    const timeBase = rate(s.time_base)
    if (!timeBase) throw new Error('媒体流缺少时间基')
    return {
      index: uint(s.index), codec: textField(s.codec_name, '编解码器'), kind: textField(s.codec_type, '流类型'), timeBase,
      ...(s.duration && s.duration !== 'N/A' ? { durationUs: decimalUs(s.duration) } : {}),
      ...(s.width !== undefined ? { width: uint(s.width), height: uint(s.height) } : {}),
      ...(s.channels !== undefined ? { channels: uint(s.channels), sampleRate: uint(s.sample_rate) } : {}),
    }
  })
  const rotationData = Array.isArray(video?.side_data_list) ? video.side_data_list.map(s => record(s)).find(s => s.rotation !== undefined) : undefined
  const rotationDeg = Number(rotationData?.rotation ?? (video?.tags && record(video.tags).rotate) ?? 0)
  if (!Number.isFinite(rotationDeg)) throw new Error('旋转矩阵无效')
  const avg = rate(video?.avg_frame_rate)
  const nominal = rate(video?.r_frame_rate)
  const originUs = format.start_time && format.start_time !== 'N/A' ? decimalUs(format.start_time) : 0
  const rawDurationUs = format.duration && format.duration !== 'N/A' ? decimalUs(format.duration)
    : streams.reduce((max, stream) => Math.max(max, stream.durationUs ?? 0), 0)
  const videoIndex = video ? uint(video.index) : null
  const audioIndex = audio ? uint(audio.index) : null
  const formatNames = typeof format.format_name === 'string' ? format.format_name.toLowerCase().split(',') : []
  const isStillFormat = formatNames.some(f => STILL_IMAGE_FORMATS.has(f.trim()))
  const videoCodec = typeof video?.codec_name === 'string' ? video.codec_name.toLowerCase() : ''
  const isStillImage =
    videoIndex !== null
    && audioIndex === null
    && STILL_IMAGE_CODECS.has(videoCodec)
    && (rawDurationUs === 0 || isStillFormat || rawDurationUs <= 100_000)
  const durationUs = isStillImage ? 0 : rawDurationUs
  const normalizedStreams: MediaFactIndex['streams'] = streams.map(stream => {
    if (isStillImage && stream.kind === 'video') {
      const { durationUs: _omit, ...rest } = stream
      return rest
    }
    if (stream.durationUs === undefined && stream.kind === 'audio' && durationUs > 0) {
      return { ...stream, durationUs }
    }
    return stream
  })
  return {
    streams: normalizedStreams, durationUs, originUs, rotationDeg, fpsRate: avg ?? nominal ?? RATE_30,
    isVfr: !!(avg && nominal && BigInt(avg.num) * BigInt(nominal.den) !== BigInt(nominal.num) * BigInt(avg.den)),
    width: video ? uint(video.width) : 0, height: video ? uint(video.height) : 0, videoIndex, audioIndex,
    channels: audio ? uint(audio.channels) : 0, sampleRate: audio ? uint(audio.sample_rate) : 0,
    channelLayout: audio?.channel_layout === undefined ? null : textField(audio.channel_layout, '声道布局')
  }
}
const STILL_IMAGE_CODECS = new Set(['png', 'mjpeg', 'webp', 'bmp', 'gif', 'tiff'])
const STILL_IMAGE_FORMATS = new Set(['png_pipe', 'jpeg_pipe', 'webp_pipe', 'bmp_pipe', 'tiff_pipe', 'image2'])
export async function probeMedia(toolchain: unknown, sourcePath: unknown, signal?: AbortSignal) {
  const tools = toolsFrom(toolchain)
  const output = await commandText(tools.ffprobePath, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', localPath(sourcePath)], signal)
  const metadata = parseProbeMetadata(JSON.parse(output))
  const videoStream = metadata.streams.find(s => s.index === metadata.videoIndex)
  const isStillImage =
    metadata.videoIndex !== null
    && metadata.audioIndex === null
    && metadata.durationUs === 0
    && Boolean(videoStream && STILL_IMAGE_CODECS.has(videoStream.codec.toLowerCase()))
  const frames = metadata.videoIndex === null
    ? { ptsUs: [], keyframesUs: [] }
    : isStillImage
      ? { ptsUs: [0], keyframesUs: [0] }
      : await readVfrPtsMap(tools.ffprobePath, sourcePath, metadata.videoIndex, metadata.originUs, signal)
  const tb = videoStream?.timeBase
  return { ...metadata, ...frames, isVfr: !isStillImage && (metadata.isVfr || intervalsVary(frames.ptsUs, tb ? 1_000_000 * tb.num / tb.den : 1)) }
}

// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assertObjectJsonSchema,
  validateToolArguments,
  type HarnessContentPart,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import { createExtractKeyframesParameters, MAX_KEYFRAMES } from '@shared/tools/extractKeyframes'
import { openChatStoredFile, verifyChatStoredFile } from '../../persistence/chat-stored-file'
import {
  createDecodedProviderImageSidecar,
  projectRuntimeImagePart,
  takeProviderImageSidecarRuntimePromptImage,
} from '../../providers/assets/provider-image-sidecar'
import { probeMediaReadSource } from '../../workspace/media/media-read-source'
import type { HbsHarnessToolHostOutcome } from './tool-resolver'

const VIDEO_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts'
const MAX_FFMPEG_STDERR_BYTES = 512 * 1024

// Stream the per-frame mean absolute luma difference. Only retain the
// strongest candidates, even for long sources. A cut can be local to the frame.
function scenePairs(limit: number) {
  const best: { index: number; score: number; before: number; after: number }[] = []
  let index = -1
  let before = NaN
  let after = NaN
  let count = 0
  let mean = 0
  let varianceSum = 0
  let largestOmitted = 0
  return {
    line(value: string) {
      const frame = /^frame:(\d+)\s+pts:\s*(-?\d+)\s/u.exec(value)
      if (frame) {
        index = Number(frame[1])
        before = after
        after = Number(frame[2]) / 1e6
        return
      }
      if (!value.startsWith('lavfi.scd.mafd=')) return
      const score = Number(value.slice(value.indexOf('=') + 1))
      if (!Number.isFinite(score) || index <= 0 || !Number.isFinite(before)) return
      const delta = score - mean
      count++
      mean += delta / count
      varianceSum += delta * (score - mean)
      if (score <= 0) return
      if (best.length >= limit && score <= best[limit - 1]!.score) {
        largestOmitted = Math.max(largestOmitted, score)
        return
      }
      best.push({ index, score, before, after })
      best.sort((a, b) => b.score - a.score)
      if (best.length > limit) largestOmitted = Math.max(largestOmitted, best.pop()!.score)
    },
    frames() {
      const threshold = mean + Math.sqrt(varianceSum / Math.max(count, 1))
      const selected = new Set<number>()
      const pairs: number[][] = []
      let limited = largestOmitted > 0 && largestOmitted >= threshold
      for (const change of best) {
        if (change.score < threshold) break
        const pair = [change.index - 1, change.index]
        if (new Set([...selected, ...pair]).size > limit) {
          limited = true
          continue
        }
        pair.forEach(i => selected.add(i))
        pairs.push([change.before, change.after])
      }
      return { frameCount: index + 1, limited, indices: Array.from(selected).sort((a, b) => a - b), pairs: pairs.sort((a, b) => a[0]! - b[0]!) }
    },
  }
}

function runFfmpegExtract(args: string[], signal: AbortSignal, onLine?: (value: string) => void): Promise<{ stderr: string }> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      ['-nostdin', '-hide_banner', '-v', 'info', '-protocol_whitelist', 'file', '-format_whitelist', VIDEO_FORMAT_WHITELIST, ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal },
    )
    if (onLine) createInterface({ input: child.stdout }).on('line', onLine)
    else child.stdout.resume()
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_FFMPEG_STDERR_BYTES) {
        stderr += chunk.slice(0, MAX_FFMPEG_STDERR_BYTES - stderr.length)
      }
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error('关键帧提取失败，请检查 FFmpeg 与视频文件格式。'))
      } else {
        resolve({ stderr })
      }
    })
  })
}

async function scanChanges(input: string[], signal: AbortSignal, limit: number, window?: string) {
  const candidates = scenePairs(limit)
  const filter = "scale='min(320,iw)':-2,format=yuv420p,scdet,settb=AVTB,metadata=mode=print:key=lavfi.scd.mafd:file=-"
  await runFfmpegExtract([...input, '-vf', window ? window + ',' + filter : filter, '-f', 'null', '-'], signal, candidates.line)
  return candidates.frames()
}

/** Only local timestamps. These are candidates, never evidence of semantic success. */
export async function locateRecordingChanges(file: ChatStoredFile, signal: AbortSignal) {
  const original = await openChatStoredFile(file)
  try {
    const { pairs, frameCount, limited } = await scanChanges(['-copyts', '-start_at_zero', '-i', original.absolutePath, '-map', '0:V:0'], signal, MAX_KEYFRAMES)
    await original.verify()
    signal.throwIfAborted()
    return { pairs, frameCount, limited }
  } finally {
    await original.handle.close()
  }
}

async function listSortedFrames(directory: string, ext: string): Promise<string[]> {
  const entries = await readdir(directory)
  return entries
    .filter((entry) => entry.startsWith('frame-') && entry.endsWith(`.${ext}`))
    .sort()
    .map((entry) => path.join(directory, entry))
}

export async function projectHbsHarnessExtractKeyframes(input: Readonly<{
  args: JsonObject
  path: string
  name: string
  storedFile: ChatStoredFile
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  signal: AbortSignal
}>): Promise<HbsHarnessToolHostOutcome> {
  const { args, name, path: sourcePath, storedFile, providerImageMediaTypes, signal } = input
  signal.throwIfAborted()
  const schema = createExtractKeyframesParameters()
  assertObjectJsonSchema(schema)
  const validation = validateToolArguments(schema, args)
  if (!validation.valid) throw new TypeError(JSON.stringify(validation.issues))
  if (storedFile.byteLength === 0) throw new TypeError('Empty video file.')

  if (args.source_version !== undefined && args.source_version !== storedFile.sha256) {
    throw new Error('Video changed since the previous read. Check the new source before extracting frames.')
  }

  const allowedTypes = new Set(providerImageMediaTypes ?? [])
  const outputFormat = allowedTypes.has('image/jpeg')
    ? { ext: 'jpg', mediaType: 'image/jpeg' as const, codecArgs: ['-q:v', '3'] }
    : allowedTypes.has('image/png')
      ? { ext: 'png', mediaType: 'image/png' as const, codecArgs: [] }
      : null
  if (!outputFormat) {
    throw new Error('The current model route does not accept image/jpeg or image/png keyframe output.')
  }

  const mode = args.mode === 'interval' ? 'interval' : 'scene'
  const intervalSec = typeof args.interval_sec === 'number' ? args.interval_sec : 2
  if (intervalSec <= 0) throw new Error('interval_sec must be positive.')
  const maxFrames = typeof args.max_frames === 'number' ? args.max_frames : 6
  const startSec = typeof args.start_sec === 'number' ? args.start_sec : 0
  const requestedEndSec = typeof args.end_sec === 'number' ? args.end_sec : undefined
  if (requestedEndSec !== undefined && requestedEndSec <= startSec) {
    throw new Error('end_sec must be greater than start_sec.')
  }

  const original = await openChatStoredFile(storedFile)
  const tempDir = await mkdtemp(path.join(tmpdir(), 'hbs-keyframes-'))
  try {
    const probe = await probeMediaReadSource(original.absolutePath, signal)
    if (!probe.video) throw new Error('This source has no video stream for keyframe extraction.')
    if (startSec >= probe.duration || (requestedEndSec !== undefined && requestedEndSec > probe.duration)) {
      throw new Error(`The requested interval is outside [0, ${probe.duration}) source seconds.`)
    }
    const endSec = requestedEndSec ?? probe.duration
    const windowDuration = endSec - startSec
    const timesOnly = args.times_only === true
    const inputArgs = [
      '-y', '-copyts', '-start_at_zero',
      ...(startSec > 0 ? ['-ss', String(startSec)] : []),
      ...(requestedEndSec !== undefined ? ['-t', String(windowDuration)] : []),
      '-i', original.absolutePath, '-map', '0:V:0',
    ]
    // Keep the original timeline through seeks. The two passes number decoded
    // frames in the same half-open window, including on variable-rate sources.
    const clock = '(t+1e-9)'
    const window = `select='gte(${clock},${startSec})*lt(${clock},${endSec})'`
    const interval = (step: number) => `gte(${clock},${startSec}+selected_n*${step})`
    let selector = interval(intervalSec)
    let sampling = mode
    let count = maxFrames
    if (mode === 'scene') {
      const indices = maxFrames > 1 ? (await scanChanges(inputArgs, signal, maxFrames, window)).indices : []
      if (indices.length) {
        selector = indices.map(index => `eq(n,${index})`).join('+')
        count = indices.length
      } else {
        count = Math.min(maxFrames, Math.max(2, Math.ceil(windowDuration / 2)))
        selector = interval(windowDuration / count)
        sampling = 'interval'
      }
    }
    // showinfo rounds pts_time on long recordings. Read integer microsecond
    // ticks after selection, without the duplicates introduced by fps filters.
    const filters = [window, `select='${selector}'`, 'settb=AVTB']
    if (!timesOnly) filters.push("scale='min(1280,iw)':-2")
    const { stderr } = await runFfmpegExtract([
      ...inputArgs, '-vf', [...filters, 'showinfo'].join(','),
      '-fps_mode', 'passthrough', '-frames:v', String(count),
      ...timesOnly ? ['-f', 'null', '-'] : [...outputFormat.codecArgs, path.join(tempDir, `frame-%03d.${outputFormat.ext}`)],
    ], signal)
    const timestamps = Array.from(stderr.matchAll(/\bpts:\s*(-?\d+)\s+pts_time:/gu), match => Number(match[1]) / 1e6).slice(0, count)
    const frameFiles = await listSortedFrames(tempDir, outputFormat.ext)
    if (!timestamps.length || (!timesOnly && timestamps.length !== frameFiles.length)) {
      throw new Error('No timestamped frames in this window. Check the source or widen the interval.')
    }

    await original.verify()
    verifyChatStoredFile(storedFile)

    const imageParts: HarnessContentPart[] = []
    const frames: Array<{
      index: number
      timestampSec: number
      mediaType: string
      width: number
      height: number
      byteLength: number
    }> = []

    for (const [index, framePath] of frameFiles.slice(0, maxFrames).entries()) {
      signal.throwIfAborted()
      const bytes = await readFile(framePath)
      const sidecar = await createDecodedProviderImageSidecar(bytes)
      try {
        const { width, height, byteLength } = sidecar
        const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
        if (!image) throw new Error('Extracted keyframe image is unavailable.')
        imageParts.push(projectRuntimeImagePart(image))
        frames.push({
          index: index + 1,
          timestampSec: timestamps[index]!,
          mediaType: image.mediaType,
          width,
          height,
          byteLength,
        })
      } finally {
        sidecar.dispose()
      }
    }

    const receipt = {
      path: sourcePath,
      name,
      sourceVersion: storedFile.sha256,
      byteLength: storedFile.byteLength,
      durationSec: probe.duration,
      mode: sampling,
      frameCount: timestamps.length,
      ...(timesOnly ? { timesOnly: true, frames: timestamps.map((timestampSec, i) => ({ index: i + 1, timestampSec })) } : { frames }),
    }
    const text = JSON.stringify(receipt)
    return {
      status: 'completed',
      content: [{ type: 'text', text }, ...imageParts],
      programData: JSON.parse(text) as JsonObject,
      displayJson: text,
    }
  } finally {
    await original.handle.close().catch(() => {})
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

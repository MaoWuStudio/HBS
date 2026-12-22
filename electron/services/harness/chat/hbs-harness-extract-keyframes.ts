// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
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
import { createExtractKeyframesParameters } from '@shared/tools/extractKeyframes'
import { openChatStoredFile, verifyChatStoredFile } from '../../persistence/chat-stored-file'
import {
  createDecodedProviderImageSidecar,
  projectRuntimeImagePart,
  takeProviderImageSidecarRuntimePromptImage,
} from '../../providers/assets/provider-image-sidecar'
import { probeMediaReadSource } from '../../workspace/media/media-read-source'
import type { HbsHarnessToolHostOutcome } from './hbs-harness-tool-resolver'

const VIDEO_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts'
const MAX_FFMPEG_STDERR_BYTES = 512 * 1024

function parseShowinfoTimestamps(stderr: string, baseOffsetSec: number): number[] {
  const timestamps: number[] = []
  const pattern = /\bpts_time:\s*(-?\d+(?:\.\d+)?)/gu
  for (const match of stderr.matchAll(pattern)) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed) && parsed >= 0) {
      timestamps.push(Math.round((baseOffsetSec + parsed) * 1000) / 1000)
    }
  }
  return timestamps
}

function runFfmpegExtract(args: string[], signal: AbortSignal): Promise<{ stderr: string }> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      ['-nostdin', '-hide_banner', '-v', 'info', '-protocol_whitelist', 'file', '-format_whitelist', VIDEO_FORMAT_WHITELIST, ...args],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], signal },
    )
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

async function listSortedFrames(directory: string, ext: string): Promise<string[]> {
  const entries = await readdir(directory)
  return entries
    .filter((entry) => entry.startsWith('frame-') && entry.endsWith(`.${ext}`))
    .sort()
    .map((entry) => path.join(directory, entry))
}

async function clearExtractedFrames(directory: string, ext: string): Promise<void> {
  const existing = await listSortedFrames(directory, ext)
  await Promise.all(existing.map((filePath) => rm(filePath, { force: true })))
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
    const windowDuration = Math.max(0.05, endSec - startSec)
    const outputPattern = path.join(tempDir, `frame-%03d.${outputFormat.ext}`)

    const buildWindowInputArgs = (): string[] => [
      '-y',
      ...(startSec > 0 ? ['-ss', String(startSec)] : []),
      ...(requestedEndSec !== undefined ? ['-t', String(windowDuration)] : []),
      '-i',
      original.absolutePath,
      '-map',
      '0:V:0',
    ]

    let timestamps: number[] = []
    if (mode === 'scene') {
      const { stderr } = await runFfmpegExtract([
        ...buildWindowInputArgs(),
        '-vf',
        "select='eq(n,0)+gt(scene,0.25)',scale='min(1280,iw)':-2,showinfo",
        '-fps_mode',
        'vfr',
        '-frames:v',
        String(maxFrames),
        ...outputFormat.codecArgs,
        outputPattern,
      ], signal)
      timestamps = parseShowinfoTimestamps(stderr, startSec)
      const extracted = await listSortedFrames(tempDir, outputFormat.ext)
      if (extracted.length < 2 && maxFrames >= 2 && windowDuration >= 1) {
        await clearExtractedFrames(tempDir, outputFormat.ext)
        const targetCount = Math.min(maxFrames, Math.max(2, Math.ceil(windowDuration / 2)))
        const step = windowDuration / targetCount
        const fallback = await runFfmpegExtract([
          ...buildWindowInputArgs(),
          '-vf',
          `fps=1/${step.toFixed(4)},scale='min(1280,iw)':-2,showinfo`,
          '-frames:v',
          String(maxFrames),
          ...outputFormat.codecArgs,
          outputPattern,
        ], signal)
        timestamps = parseShowinfoTimestamps(fallback.stderr, startSec)
      }
    } else {
      const { stderr } = await runFfmpegExtract([
        ...buildWindowInputArgs(),
        '-vf',
        `fps=1/${intervalSec},scale='min(1280,iw)':-2,showinfo`,
        '-frames:v',
        String(maxFrames),
        ...outputFormat.codecArgs,
        outputPattern,
      ], signal)
      timestamps = parseShowinfoTimestamps(stderr, startSec)
    }

    let frameFiles = await listSortedFrames(tempDir, outputFormat.ext)
    if (frameFiles.length === 0) {
      const firstFrame = await runFfmpegExtract([
        ...buildWindowInputArgs(),
        '-vf',
        "scale='min(1280,iw)':-2,showinfo",
        '-frames:v',
        '1',
        ...outputFormat.codecArgs,
        outputPattern,
      ], signal)
      timestamps = parseShowinfoTimestamps(firstFrame.stderr, startSec)
      frameFiles = await listSortedFrames(tempDir, outputFormat.ext)
    }
    if (frameFiles.length === 0) {
      throw new Error('No keyframes could be decoded from this video.')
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
          timestampSec: timestamps[index] ?? Math.round((startSec + index * intervalSec) * 1000) / 1000,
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
      mode,
      frameCount: frames.length,
      frames,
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

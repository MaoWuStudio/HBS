// SPDX-License-Identifier: MPL-2.0
import { readGenerationRecord } from '@shared/contracts/generationParameters'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ToolExecutionContext, ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import { validateGeneratedGlb } from '@shared/workspace/scenePreview'
import type { GeneratedModalityFile } from '../../extensions/extension-modality-provider'
import { validateKnownMediaBytes } from '../../extensions/extension-plugin-service-bridge'
import { issueMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { hostReadableFileRevision } from '../../sandbox/filesystem/host-authorized-file-mutation'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { deliverArtifact } from '../workspace-files/deliver-artifact'
import { decodeGeneratedAudio, wavInfo } from '../audio-generation/wav'
import { VideoGenerationError } from './video-lifecycle'
import type { VideoJob } from './video-journal'
import type { VideoResponse } from './video-request'

export interface VideoMedia extends GeneratedModalityFile {
  usage?: VideoResponse['usage']
  durationSec?: number | undefined
  sampleRate?: number
  channels?: number
  width?: number
  height?: number
  revisedPrompt?: string
}

type Staged = NonNullable<VideoJob['staged']>

export async function digestFile(filename: string, signal: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

export async function receiveGeneratedFile<T>(
  { response, durationSec, usage, audioFormat }: VideoResponse, signal: AbortSignal, consume: (file: VideoMedia) => Promise<T>,
  kind: 'video' | 'model3d' | 'audio',
  stage?: (staged: Staged, duration: number | undefined, usage: VideoResponse['usage']) => void,
) {
  const audio = kind === 'audio'
  const scene = kind === 'model3d'
  if (!response.body) throw new Error(audio ? '音频响应为空。' : scene ? '3D 模型响应为空。' : '视频响应为空。')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-' + kind + '-'))
  let retain = false
  try {
    const filename = path.join(dir, audio ? 'audio.wav' : scene ? 'model.glb' : 'video')
    const encoded = audio && audioFormat && audioFormat !== 'wav' ? path.join(dir, 'encoded') : undefined
    const hash = createHash('sha256')
    const stream = Readable.from(response.body as unknown as AsyncIterable<Uint8Array>)
    if (!encoded) stream.on('data', chunk => hash.update(chunk))
    await pipeline(stream, createWriteStream(encoded ?? filename, { flags: 'wx', mode: 0o600 }), { signal })
    if (encoded && audioFormat) {
      await decodeGeneratedAudio(encoded, filename, audioFormat, signal)
      await fs.unlink(encoded)
    }
    const handle = await fs.open(filename, 'r')
    const prefix = Buffer.alloc(16)
    let byteLength: number
    try {
      await handle.read(prefix, 0, prefix.length, 0)
      byteLength = (await handle.stat()).size
    } finally { await handle.close() }
    const mimeType = audio ? 'audio/wav' : scene ? 'model/gltf-binary' : prefix.subarray(0, 4).toString('hex') === '1a45dfa3' ? 'video/webm' : 'video/mp4'
    if (scene) {
      const bytes = await fs.readFile(filename, { signal })
      try { validateGeneratedGlb(bytes) }
      catch { throw new VideoGenerationError('model3d_invalid_result', '3D 模型格式错误或引用了外部资源。') }
    } else if (!audio) {
      try { validateKnownMediaBytes(prefix, mimeType) }
      catch { throw new VideoGenerationError('video_invalid_result', '视频格式与返回的文件内容不符。') }
    }
    const wav = audio ? await fs.readFile(filename, { signal }) : undefined
    const audioInfo = wav && wavInfo(wav)
    if (encoded && wav) hash.update(wav)
    if (audioInfo) durationSec = audioInfo.durationSec
    if (stage) {
      stage({ folder: path.basename(dir), mime: mimeType, digest: hash.digest('hex') }, durationSec, usage)
      retain = true
    }
    const result = await consume({ path: filename, mimeType, byteLength, durationSec, ...audioInfo, ...(scene && usage && { usage }) })
    retain = false
    return result
  } finally {
    if (!retain) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function reopenStagedMedia(staged: Staged, signal: AbortSignal): Promise<VideoMedia> {
  const dir = path.join(os.tmpdir(), staged.folder)
  const scene = staged.mime === 'model/gltf-binary'
  const filename = path.join(dir, staged.mime === 'audio/wav' ? 'audio.wav' : scene ? 'model.glb' : 'video')
  const stat = await fs.lstat(filename)
  if (!(await fs.lstat(dir)).isDirectory() || !stat.isFile() || stat.nlink !== 1
      || await digestFile(filename, signal) !== staged.digest) throw new Error('video_stage_changed')
  if (scene) validateGeneratedGlb(await fs.readFile(filename, { signal }))
  return { path: filename, mimeType: staged.mime, byteLength: stat.size,
    ...(staged.mime === 'audio/wav' && wavInfo(await fs.readFile(filename, { signal }))) }
}

export async function releaseStagedMedia(file: VideoMedia) {
  await fs.unlink(file.path).then(() => fs.rmdir(path.dirname(file.path))).catch(() => {})
}

type Destination = {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  authority: WorkspaceFilesystemAuthorityPort
}

function existingVideoTarget({ context, target, authority }: Destination) {
  try {
    return authority.captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] })
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return null
  }
}

export function targetRevision(input: Destination) {
  const identity = existingVideoTarget(input)
  return identity ? hostReadableFileRevision(identity) : undefined
}

export async function placeGeneratedFile(file: VideoMedia, dest: Destination, job: VideoJob, signal: AbortSignal, onTargetStart?: () => void) {
  const { context, authority, target } = dest
  const previous = existingVideoTarget(dest)
  const changed = (previous ? hostReadableFileRevision(previous) : undefined) !== job.originalRevision
  // An interrupted write can land on disk before its commit receipt. Only adopt byte-identical output.
  const landed = changed && previous && job.staged && await digestFile(target.absolutePath, signal) === job.staged.digest
  if (changed && !landed) throw new VideoGenerationError((job.kind ?? 'video') + '_output_changed',
    job.kind === 'audio' ? '音频保存位置已变更，未覆盖文件。' : job.kind ? '3D 模型保存位置已变更，未覆盖文件。' : '视频保存位置已变更，未覆盖文件。')
  const directory = path.dirname(file.path)
  const src = issueMainWorkspaceToolExecutionContext({ sessionId: job.sessionId, workspaceId: 'generated:' + job.id,
    rootPath: directory, accessMode: 'read-only', actor: 'system', persistence: 'runtime', revalidateRegistration: () => !signal.aborted })
  try {
    const copy = async (filename: string, output: ResolvedToolExecutionPath, expected: typeof previous) => {
      const source = authority.resolvePathWithinToolExecutionContext(src, filename, 'read')
      const identity = authority.captureHostReadableFileIdentity({ context: src, target: source })
      if (job.kind && job.staged && await digestFile(source.absolutePath, signal) !== job.staged.digest) {
        throw new Error(job.kind + '_stage_changed')
      }
      signal.throwIfAborted()
      onTargetStart?.()
      await authority.copyHostAuthorizedFileAsync({ context, sourceContext: src, source, target: output,
        expectedSourceIdentity: identity, expectedTargetIdentity: expected })
    }
    if (!landed) await copy(file.path, target, previous)
    let posterPath: string | undefined
    if (file.poster) {
      const output = authority.resolvePathWithinToolExecutionContext(context, path.join(path.dirname(target.relativePath), job.id + path.extname(file.poster.path)), 'write')
      await copy(file.poster.path, output, null)
      posterPath = output.relativePath
    }
    const result = deliverArtifact({ context, authority, args: {
      path: target.relativePath, name: job.title, durationSec: file.durationSec ?? job.durationSec, posterPath,
    }, signal })
    const mimeType = job.kind === 'model3d' ? 'model/gltf-binary' : file.mimeType
    const generation = job.generation && readGenerationRecord({ ...job.generation, result: {
      mimeType, sampleRate: file.sampleRate, channels: file.channels, billableMs: job.usage?.durationMs, width: file.width, height: file.height, durationSec: file.durationSec ?? job.durationSec,
    } })
    return { ...result, artifact: { ...result.artifact, mimeType, ...(generation && { generation }) } }
  } finally { releaseMainWorkspaceToolExecutionContext(src) }
}

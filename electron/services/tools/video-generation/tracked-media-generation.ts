// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { videoInputKind, videoInputMime } from './video-inputs'
import type { ChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { validateKnownMediaBytes } from '../../extensions/extension-plugin-service-bridge'
import { getDb, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import { resolveProviderHostFetch } from '../../providers/protocol/host-fetch'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import {
  issueManagedGeneratedImageWriteLease, shouldRouteDefaultGeneratedImageToManagedStore, tryIssueManagedGeneratedImageReadLease,
} from '../image-generation/managed-generated-images-authority'
import { digestFile } from './video-storage'
import { runVideoJob, type VideoInvocationOptions } from './video-execution'
import { videoOperationId, type VideoJob } from './video-journal'
import { targetRevision, type VideoMedia } from './video-storage'
import { VideoGenerationError, type VideoLifecycle } from './video-lifecycle'
import type { VideoResponse } from './video-request'

export interface GenerationHooks {
  lifecycle: VideoLifecycle
  request?: Args
  generationContext?: VideoInvocationOptions['generationContext']
  stage?: ((file: NonNullable<VideoJob['staged']>, duration: number | undefined, usage: VideoResponse['usage']) => void) | undefined
}
type Args = Readonly<Record<string, unknown>>
interface Generation {
  kind: 'video' | 'model3d' | 'audio'
  output: unknown
  inputs: Args
  resolve(config: AppConfig, args: Args, files: string[]): {
    channelId?: string | undefined; model?: string | undefined; reason?: string | undefined
  }
  generate(args: Args, files: Record<string, string>, signal: AbortSignal, consume: (file: VideoMedia) => Promise<ChatArtifactDeliveryResult>,
    config: AppConfig, fetchImpl: typeof fetch, beforeSubmit: (() => void) | undefined, hooks: GenerationHooks): Promise<ChatArtifactDeliveryResult>
}

/** Use a separate read lease for managed media, never the output directory's write authority. */
async function snapshotReference(
  role: string, filename: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort,
  sessionId: string, config: AppConfig, signal: AbortSignal,
) {
  const mime = videoInputMime(role, filename)
  const kind = videoInputKind(role)
  const capture = (readContext: ToolExecutionContext, source: ResolvedToolExecutionPath) => ({
    context: readContext, source, identity: authority.captureHostReadableFileIdentity({ context: readContext, target: source }),
  })
  let lease: ReturnType<typeof tryIssueManagedGeneratedImageReadLease> = null
  try {
    let pinned
    try {
      pinned = capture(context, authority.resolvePathWithinToolExecutionContext(context, filename, 'read'))
    } catch (error) {
      // Only fall back for a missing relative file or an absolute managed path outside this workspace.
      // A denied read, changed identity or malformed file must never select a different namesake.
      const eligible = path.isAbsolute(filename)
        ? error instanceof Error && error.message === 'workspace_path_outside_registered_root'
        : (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      if (!eligible || kind === 'audio') throw error
      lease = tryIssueManagedGeneratedImageReadLease({
        requestedPath: filename, sessionId, config, mediaDirectory: kind === 'video' ? 'generated-videos' : 'generated-images',
      })
      if (!lease) throw error
      pinned = capture(lease.context, lease.target)
      if (pinned.identity.linkCount !== '1') throw new Error('自管参考素材存在其他硬链接。')
    }
    const { context: readContext, source, identity } = pinned
    validateKnownMediaBytes(authority.readHostReadableFile({
      context: readContext, target: source, expectedIdentity: identity, maxBytes: 64, prefix: true,
    }), mime)
    return await authority.createHostReadableFileSnapshot({
      context: readContext, source, expectedSourceIdentity: identity, fileExtension: path.extname(filename),
      maxBytes: Number(identity.byteLength), signal,
    })
  } finally {
    lease?.release()
  }
}

/** Resolve and pin the original destination and input files before creating a paid job. */
export async function generateTrackedMedia(
  spec: Generation, args: Args, sessionId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort,
  signal: AbortSignal, readOnly: boolean, options: VideoInvocationOptions,
) {
  signal.throwIfAborted()
  const { kind, output } = spec
  const audio = kind === 'audio'
  const scene = kind === 'model3d'
  options.progress?.({ kind: audio ? 'audio_generation' : scene ? 'model3d_generation' : 'video_generation', phase: 'preparing' })
  const stored = loadConfig()
  const field = audio ? 'audioGenerationSettings' : scene ? 'model3dGenerationSettings' : 'videoGenerationSettings'
  const config = options.generationSettings && stored[field]?.execution !== 'off'
    ? { ...stored, [field]: options.generationSettings } : stored
  if (output !== undefined && (readOnly || typeof output !== 'string' || !output.trim())) {
    throw new VideoGenerationError(kind + '_invalid_output', audio ? '音频保存位置不可写。' : scene ? '3D 模型保存位置不可写。' : '视频保存位置不可写。')
  }
  const explicit = typeof output === 'string'
  const managed = !explicit && shouldRouteDefaultGeneratedImageToManagedStore({ readOnlySandbox: readOnly, executionContext: context })
  const { invocation } = options
  const instance = invocation && getSessionSecurityInstanceId(sessionId)
  if (invocation && !instance) throw new VideoGenerationError(kind + '_session_unavailable', '会话已变更，请重新打开。')
  const id = invocation && instance
    ? videoOperationId(sessionId, instance, invocation.turnId, invocation.callId, invocation.modelTurn, kind === 'video' ? undefined : kind)
    : randomUUID()
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/gu, '-')
  const mediaDirectory = audio ? 'generated-audio' : scene ? 'generated-3d' : 'generated-videos'
  const relativeOutputPath = explicit ? output.trim() : mediaDirectory + '/' + stamp + '-' + id.slice(0, 12) + (audio ? '.wav' : scene ? '.glb' : '.mp4')
  const lease = managed ? issueManagedGeneratedImageWriteLease({ mediaDirectory, relativeOutputPath, sessionId, config }) : null
  const destination = lease?.context ?? context
  const snapshots = []
  const files: Record<string, string> = {}
  try {
    const target = lease?.target ?? authority.resolvePathWithinToolExecutionContext(destination, relativeOutputPath, 'write')
    const originalRevision = targetRevision({ authority, context: destination, target })
    for (const [key, filename] of Object.entries(spec.inputs)) {
      if (filename === undefined) continue
      if (typeof filename !== 'string') throw new Error('无效的参考图。')
      const snapshot = await snapshotReference(key, filename, context, authority, sessionId, config, signal)
      snapshots.push(snapshot)
      files[key] = snapshot.absolutePath
    }
    const route = spec.resolve(config, args, Object.keys(files))
    if (route.reason || !route.channelId) throw new VideoGenerationError(kind + '_unavailable', audio ? '请检查音频生成渠道和模型。' : scene
      ? route.reason === 'unsupported_input' ? '当前 3D 渠道不支持所选素材。' : '请检查 3D 生成渠道和模型。'
      : route.reason === 'unsupported_input' ? '当前视频渠道不支持所选素材。' : '请检查视频生成渠道和模型。')
    const transfer = Object.keys(files).length ? options.imageTransfer?.() : undefined
    const describe = async (fresh: boolean) => Promise.all(Object.entries(files).map(async ([key, pinned]) => {
      const name = String(spec.inputs[key])
      const capture = fresh ? await snapshotReference(key, name, context, authority, sessionId, config, signal) : undefined
      try { return { name, digest: await digestFile(capture?.absolutePath ?? pinned, signal) } }
      finally { capture?.dispose() }
    }))
    const channelId = route.channelId
    let check: (() => void) | undefined
    const authorize = async (endpoint?: string, credentialId?: string) => {
      if (!transfer || kind === 'audio') return
      const approval = await transfer.authorize({ channelId, model: route.model ?? '', purpose: kind, endpoint, credentialId },
        await describe(false), () => describe(true))
      check = approval.check
      check()
      return check
    }
    if (channelId.startsWith('plugin:')) await authorize()
    const job: VideoJob = {
      ...(kind !== 'video' && { kind }), id, sessionId, instance: instance ?? '', turnId: invocation?.turnId ?? '',
      callId: invocation?.callId ?? '', modelTurn: invocation?.modelTurn ?? 1,
      workspaceId: destination.workspaceId ?? '', workspaceRoot: destination.workspaceRoot ?? '',
      managed, explicit, channelId: route.channelId, model: route.model, fileOnly: args.delivery === 'file_only',
      title: typeof args.title === 'string' ? args.title.trim() : undefined,
      target: target.relativePath, originalRevision, phase: 'submitting',
    }
    const db = invocation ? getDb() : undefined
    const bound = { ...args, channelId: job.channelId, model: job.model }
    const send = resolveProviderHostFetch()
    const checkedSend: typeof fetch = (url, init) => {
      if (transfer && (init?.method === 'POST' || init?.method === 'PUT')) {
        if (!check) throw new Error('image_transfer_confirmation_required')
        check()
      }
      return send(url, init)
    }
    return await runVideoJob(job, db, destination, authority, signal, managed ? { ...options, onTargetStart: undefined } : options,
      (lifecycle, stage, consume) => spec.generate(bound, files, signal, consume, config, checkedSend,
        job.channelId.startsWith('plugin:') ? () => { check?.(); lifecycle.submitting(job.channelId) } : undefined,
        { lifecycle: transfer ? { ...lifecycle, authorizeSubmission: authorize } : lifecycle, request: args, generationContext: options.generationContext, stage: db ? stage : undefined }))
  } finally {
    lease?.release()
    for (const snapshot of snapshots) snapshot.dispose()
  }
}

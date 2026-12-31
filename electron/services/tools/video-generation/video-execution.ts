// SPDX-License-Identifier: MPL-2.0
import type { GenerationContext } from '../generation-parameters'
import type Database from 'better-sqlite3'
import type { VideoGenerationToolProgress } from '@shared/tools/toolCallProgress'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import type { PersistedModalitySettings } from '../../config/modality-settings'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { agentUsageGeneration, recordAudioUsage, recordModel3dUsage } from '../../persistence/agent-usage-ledger'
import { checkVideoJobNotSubmitted, recordVideoJob, type VideoJob } from './video-journal'
import { claimVideoJob, VideoGenerationError, type VideoLifecycle } from './video-lifecycle'
import type { VideoResponse } from './video-request'
import { placeGeneratedFile, type VideoMedia } from './video-storage'

export interface VideoInvocationOptions {
  imageTransfer?: () => import('../image-generation/image-transfer').ImageTransfer
  generationContext?: GenerationContext | undefined
  generationSettings?: PersistedModalitySettings['videoGenerationSettings']
  invocation?: { callId: string; turnId: string; modelTurn: number } | undefined
  progress?: ((progress: VideoGenerationToolProgress) => void) | undefined
  onTargetStart?: (() => void) | undefined
}

let onInterrupted: (() => void) | undefined
export function observeInterruptedVideos(listener: (() => void) | undefined) {
  onInterrupted = listener
}

/** A live invocation and recovery must never own the same upstream task concurrently. */
export async function runVideoJob(
  initial: VideoJob, db: Database.Database | undefined, context: ToolExecutionContext,
  authority: WorkspaceFilesystemAuthorityPort, signal: AbortSignal, options: VideoInvocationOptions,
  execute: (
    lifecycle: VideoLifecycle,
    stage: (file: NonNullable<VideoJob['staged']>, duration: number | undefined, usage: VideoResponse['usage']) => void,
    consume: (file: VideoMedia) => Promise<ChatArtifactDeliveryResult>,
  ) => Promise<ChatArtifactDeliveryResult>,
) {
  const owner = claimVideoJob(initial.id, initial.sessionId)
  const kind = initial.kind === 'audio' ? 'audio_generation' : initial.kind === 'model3d' ? 'model3d_generation' : 'video_generation'
  let job = initial
  let persisted = initial.phase !== 'submitting'
  const save = (patch: Partial<VideoJob>) => {
    const next = { ...job, ...patch }
    if (db) recordVideoJob(db, next)
    job = next
  }
  const nativeScene = initial.kind === 'model3d' && initial.channelId === 'tencent_hunyuan'
  let recorded = false
  const observe = (status: 'completed' | 'failed' | 'cancelled' = 'completed') => {
    if (db && job.kind === 'audio' && !recorded && job.model && job.acceptedAt && job.usageGeneration !== undefined) {
      const durationMs = job.usage?.durationMs ?? (job.durationSec && Math.round(job.durationSec * 1000))
      if (durationMs !== undefined || status !== 'completed') recorded = !!recordAudioUsage(db, job.usageGeneration, {
        id: job.id, turnId: job.turnId, sessionId: job.sessionId, model: job.model, acceptedAt: job.acceptedAt,
        status, provider: job.channelId, durationMs,
      })
      return
    }
    if (!db || !nativeScene || recorded || !job.model || !job.upstream || job.acceptedAt === undefined
      || job.usageGeneration === undefined || !Number.isSafeInteger(job.usageGeneration)) return
    recorded = !!recordModel3dUsage(db, job.usageGeneration, {
      id: job.id, turnId: job.turnId, sessionId: job.sessionId, model: job.model, acceptedAt: job.acceptedAt,
      status, credits: job.usage?.credits,
    })
  }
  const lifecycle: VideoLifecycle = {
    ...(job.upstream && job.identity ? { resume: { id: job.upstream, identity: job.identity, acceptedAt: job.acceptedAt } } : {}),
    prepared(generation) {
      if (generation && !persisted) job = { ...job, generation }
    },
    submitting(identity) {
      if (persisted) throw new Error('video_resubmission_forbidden')
      job = { ...job, identity }
      // Pin the generation once, before submission. A resumed job must never
      // acquire a post-clear generation, including jobs with no original fence.
      if (job.kind === 'audio') job = { ...job, acceptedAt: Date.now() }
      if ((nativeScene || job.kind === 'audio') && db) {
        try { job = { ...job, usageGeneration: agentUsageGeneration(db) } }
        catch { /* Optional usage observation is independent of the journal. */ }
      }
      if (db) job = { ...job, ownerMessageId: recordVideoJob(db, job, true) }
      persisted = true
    },
    accepted(upstream, identity) { save({ phase: 'accepted', upstream, identity, ...(job.kind === 'model3d' && { acceptedAt: Date.now() }) }) },
    metered(usage) { save({ usage }); observe() },
    settled(phase) { save({ phase }); observe(phase === 'cancelled' ? 'cancelled' : 'failed') },
    progress(phase, percent) {
      if (phase === 'receiving') observe()
      options.progress?.({ kind, phase, percent })
    },
    cancelRequested: owner.cancelled,
  }
  try {
    if (db && !persisted) checkVideoJobNotSubmitted(db, initial)
    if (initial.phase === 'staged' || initial.usage?.credits !== undefined) observe()
    return await execute(lifecycle, (staged, durationSec, usage) => {
      save({ phase: 'staged', staged, durationSec: durationSec ?? job.durationSec, usage: usage ?? job.usage,
        ...(!job.explicit && staged.mime === 'video/webm' ? { target: job.target.replace(/\.mp4$/, '.webm') } : {}) })
      observe()
    }, async file => {
      signal.throwIfAborted()
      options.progress?.({ kind, phase: 'saving' })
      const output = !job.explicit && file.mimeType === 'video/webm' ? job.target.replace(/\.mp4$/, '.webm') : job.target
      const target = authority.resolvePathWithinToolExecutionContext(context, output, 'write')
      const receipt = await placeGeneratedFile(file, { context, authority, target }, job, signal, options.onTargetStart)
      save({ phase: 'delivered', target: output, ...(job.fileOnly ? {} : { receipt }) })
      return receipt
    })
  } catch (error) {
    if (persisted && job.kind === 'audio' && job.phase === 'submitting' && (signal.aborted || error instanceof VideoGenerationError)) {
      if (signal.aborted) lifecycle.settled('cancelled')
      else lifecycle.settled('failed')
    }
    if (persisted && (job.phase === 'accepted' || (job.phase === 'submitting' && job.kind === 'model3d'))
      && error instanceof VideoGenerationError && error.code === (job.kind ?? 'video') + '_invalid_result') {
      lifecycle.settled('failed')
    }
    if (signal.aborted || !db || !persisted || error instanceof VideoGenerationError) throw error
    if (job.phase === 'submitting') {
      throw new VideoGenerationError((job.kind ?? 'video') + '_submission_unknown', '未能确认提交结果，请先核对渠道记录，避免重复生成。')
    }
    if (job.phase === 'accepted' || job.phase === 'staged') {
      if (job.kind === 'audio') throw new VideoGenerationError('audio_recovery_pending', job.phase === 'staged'
        ? '音频已暂存，请勿重复生成。' : '音频取回中断，已保留原任务。请勿重复生成。')
      if (job.kind === 'model3d') throw new VideoGenerationError('model3d_recovery_pending', '3D 模型取回中断，已保留原任务。')
      throw new VideoGenerationError('video_recovery_pending', '已保留原视频任务，将尝试恢复。请勿重复生成。')
    }
    throw error
  } finally {
    owner.release()
    if (db && initial.phase === 'submitting' && (job.phase === 'accepted' || job.phase === 'staged')) onInterrupted?.()
  }
}

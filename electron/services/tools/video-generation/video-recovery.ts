// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import type { AppConfig } from '../../config/config-store'
import { loadConfig, registerRuntimeConfigurationListener } from '../../config/config-store'
import { getDb } from '../../persistence/database/app-database'
import { resolveProviderHostFetch } from '../../providers/protocol/host-fetch'
import { getWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { issueManagedGeneratedImageWriteLease } from '../image-generation/managed-generated-images-authority'
import { videoJobActive } from './video-lifecycle'
import { observeInterruptedVideos, runVideoJob } from './video-execution'
import { originalVideoMessages, pendingVideoJobs, recordVideoJob, type VideoJob } from './video-journal'
import { receiveGeneratedFile, releaseStagedMedia, reopenStagedMedia } from './video-storage'
import { requestComfyGeneration, requestVideo } from './video-transport'
import { resolveAudioRoute } from '../audio-generation/audio-routing'
import type { VideoRequest } from './video-request'
import { resolveVideoRoute } from './video-routing'
import { requestModel3d } from '../model3d-generation/model3d-transport'
import { hunyuanTaskExpired } from '../model3d-generation/hunyuan-3d'
import { resolveModel3dRoute } from '../model3d-generation/model3d-routing'

interface RecoveryOptions {
  db: Database.Database
  authority: WorkspaceFilesystemAuthorityPort
  config: AppConfig
  signal: AbortSignal
  fetchImpl: typeof fetch
  notify(sessionId: string): void
}

async function recover(job: VideoJob, options: RecoveryOptions) {
  const { authority, db, config, signal, fetchImpl } = options
  if (videoJobActive(job.id) || !originalVideoMessages(db, job).length || signal.aborted) return
  const { workspaceRoot, workspaceId, sessionId } = job
  const scene = job.kind === 'model3d'
  if (scene && job.channelId === 'tencent_hunyuan' && !job.staged && hunyuanTaskExpired(job.acceptedAt)) {
    recordVideoJob(db, { ...job, phase: 'expired' })
    return
  }
  const lease = job.managed
    ? issueManagedGeneratedImageWriteLease({ relativeOutputPath: job.target, sessionId, config,
      mediaDirectory: job.kind === 'audio' ? 'generated-audio' : scene ? 'generated-3d' : 'generated-videos' })
    : null
  const context = lease?.context ?? authority.resolveHostWorkspaceWriteContext({ folderPath: workspaceRoot, workspaceRoot, workspaceId, sessionId })
  if (!context) return
  try {
    if (context.workspaceRoot !== workspaceRoot || context.workspaceId !== workspaceId) return
    await runVideoJob(job, db, context, authority, signal, {
      onTargetStart: () => {
        signal.throwIfAborted()
        if (!originalVideoMessages(db, job).length) throw new Error('video_task_owner_changed')
      },
    }, async (lifecycle, stage, consume) => {
      if (job.staged) {
        let file
        try { file = await reopenStagedMedia(job.staged, signal) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !lifecycle.resume) throw error
        }
        if (file) {
          const receipt = await consume(file)
          await releaseStagedMedia(file)
          return receipt
        }
      }
      // Only query a previously accepted task. Never recreate a task, switch identities,
      // invoke a plugin or replay the conversation on startup.
      if (!lifecycle.resume || job.channelId.startsWith('plugin:')) throw new Error('video_task_not_resumable')
      const audio = job.kind === 'audio'
      const resolve = audio ? resolveAudioRoute : scene ? resolveModel3dRoute : resolveVideoRoute
      const route = resolve(config, { channelId: job.channelId, model: job.model }, [], true)
      if (route.reason || route.channelId !== job.channelId || route.model !== job.model) throw new Error('video_original_route_unavailable')
      const input: VideoRequest = { channelId: job.channelId, config, signal, files: {}, fetchImpl, lifecycle,
        params: job.model ? { model: job.model } : {} }
      // Audio sync endpoints have no query operation. Never call them on recovery.
      const result = audio ? await requestComfyGeneration(input, 'audio')
        : scene ? await requestModel3d(input) : await requestVideo(input)
      return receiveGeneratedFile(result, signal, consume, job.kind ?? 'video', stage)
    })
    if (!job.fileOnly) options.notify(sessionId)
    return true
  } finally {
    if (lease) lease.release()
    else authority.releaseContext(context)
  }
}

let desktop: Pick<RecoveryOptions, 'notify' | 'signal'> | undefined

/** Receipt ownership is determined from the original transcript, never a caller-supplied path or route. */
export async function retryModel3dDownload(sessionId: string, messageId: string, callId: string): Promise<void> {
  if (!desktop || desktop.signal.aborted) throw new Error('任务恢复尚未就绪。')
  const db = getDb()
  const matches = pendingVideoJobs(db).filter(job => job.kind === 'model3d' && job.sessionId === sessionId &&
    job.callId === callId && !job.fileOnly && originalVideoMessages(db, job).includes(messageId))
  const job = matches.length === 1 && matches[0]
  if (!job) throw new Error('未找到可取回的 3D 任务。')
  if (videoJobActive(job.id)) return
  try {
    const ok = await recover(job, { ...desktop, db, authority: getWorkspaceFilesystemAuthorityPort(),
      config: loadConfig(), fetchImpl: resolveProviderHostFetch() })
    if (!ok) throw new Error('model3d_owner_changed')
  } catch {
    throw new Error('暂时无法取回 3D 模型，请检查原渠道和保存位置。')
  }
}

/** Each operation owns its polling loop. A stalled provider does not delay other receipts. */
export async function recoverVideoJobs(options: RecoveryOptions) {
  const jobs = pendingVideoJobs(options.db)
  return Promise.allSettled(jobs.map(job => recover(job, options)))
}

export function startVideoRecovery(notify: RecoveryOptions['notify']) {
  const controller = new AbortController()
  desktop = { notify, signal: controller.signal }
  let timer: ReturnType<typeof setTimeout> | undefined
  const delays = new Map<string, number>()
  const attempts = new Map<string, number>()
  const schedule = (ms: number) => {
    if (controller.signal.aborted) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (controller.signal.aborted) return
      try {
        const db = getDb()
        const jobs = pendingVideoJobs(db).filter(job => !videoJobActive(job.id))
        if (!jobs.length) return
        const options = { db, authority: getWorkspaceFilesystemAuthorityPort(), config: loadConfig(), signal: controller.signal,
          fetchImpl: resolveProviderHostFetch(), notify }
        const now = Date.now()
        const wake = () => {
          if (delays.size) schedule(Math.max(0, Math.min(...delays.values()) - Date.now()))
        }
        for (const job of jobs) {
          if ((delays.get(job.id) ?? 0) > now) continue
          delays.delete(job.id)
          void recover(job, options).then(() => { attempts.delete(job.id) }, () => {
            const backoff = Math.min((attempts.get(job.id) ?? 1_000) * 2, 60_000)
            attempts.set(job.id, backoff)
            delays.set(job.id, Date.now() + backoff)
            wake()
          })
        }
        for (const id of delays.keys()) {
          if (!jobs.some(job => job.id === id)) { delays.delete(id); attempts.delete(id) }
        }
        wake()
      } catch { console.warn('[Video] Could not start video recovery.') }
    }, ms)
    timer.unref()
  }
  observeInterruptedVideos(() => schedule(2_000))
  const release = registerRuntimeConfigurationListener(() => { delays.clear(); schedule(0) })
  schedule(0)
  return () => {
    if (desktop?.signal === controller.signal) desktop = undefined
    release()
    observeInterruptedVideos(undefined)
    controller.abort()
    clearTimeout(timer)
  }
}

// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import { mkdtemp, open, readdir, rm, rmdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { mediaCapturePreferences } from '@shared/settings/mediaCapture'
import { loadConfig } from '../config/config-store'
import { retainSessionRecording } from '../persistence/database/session-file-attachments'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import type { ExecuteComputerUseToolInput, ExecuteComputerUseToolOutput } from './desktop-execution'
import { SessionCamera } from './session-camera'

type Result = ExecuteComputerUseToolOutput
type Dispatch = (name: 'inspect_visual', args: Record<string, unknown>, signal?: AbortSignal) => Promise<Result>
type Options = Readonly<Record<string, unknown>>
const NATIVE_CLIP_FILE_RE = /^(?:clip|clip-\d+)\.mp4$/u
const NATIVE_TEMP_FILE_RE = /^(?:video|clip(?:-\d+)?)\.mp4$/u

// Checkpoint and stop resolve the recording already owned by this turn.
// A camera is specified at creation time, not on subsequent checkpoints.
export function startsWindowRecording(args?: Options) {
  return !!args && !args.camera && (args.action === 'record_start' || args.action === 'record_clip')
}

export function invalidRecording(args: Options) {
  const { action, durationMs, maxDurationMs, quality, audio, camera } = args
  return (durationMs !== undefined && (action !== 'record_clip' || !Number.isInteger(durationMs) || Number(durationMs) < 1000 || Number(durationMs) > 60000))
    || (maxDurationMs !== undefined && ((action !== 'record_start' && action !== 'record_checkpoint') || !Number.isInteger(maxDurationMs) || Number(maxDurationMs) < 1000 || Number(maxDurationMs) > 120000))
    || (audio !== undefined && (action === 'record_checkpoint' || (audio !== 'none' && audio !== 'process' && audio !== 'system_exclude_hbs')))
    || (quality !== undefined && (action === 'record_checkpoint' || (quality !== 'low' && quality !== 'medium' && quality !== 'high')))
    || (action !== undefined && action !== 'crop' && action !== 'record_clip' && action !== 'record_start' && action !== 'record_checkpoint' && action !== 'record_stop')
    || (action === 'record_checkpoint' && (args.snapshot_id !== undefined || args.region !== undefined || args.target_ref !== undefined || camera !== undefined))
    || (camera !== undefined && (typeof camera !== 'string' || !camera || args.window_id !== undefined || args.snapshot_id !== undefined
      || args.region !== undefined || args.target_ref !== undefined || audio !== undefined && audio !== 'none'
      || (camera === 'list' ? action !== undefined : !action || action === 'crop')))
}

function failed(errorCode: string): Result {
  return { ok: false, errorCode, errorMessage: errorCode, data: { status: 'error', error_code: errorCode } }
}

type Job = {
  sessionId: string
  turnId: string
  goal?: AbortSignal
  detach?: () => void
  controller: AbortController
  camera: boolean
  windowId?: string
  settled?: boolean
  timer?: NodeJS.Timeout
  timerGen: number
  maxDurationMs: number
  segmentIndex: number
  directory?: string
  checkpoint?: (nextMaxDurationMs?: number) => Promise<Result>
  finish?: (auto: boolean) => Promise<Result>
}

export class DesktopRecording {
  private job?: Job
  readonly camera: SessionCamera
  constructor(changed: () => void) { this.camera = new SessionCamera(changed) }

  get active() { return !!this.job }
  get goal() { return this.job?.goal }
  belongsTo(sessionId: string, goal?: AbortSignal) {
    return !!goal && !goal.aborted && this.job?.goal === goal && this.job.sessionId === sessionId
  }

  async cancelCamera(sessionId: string) {
    if (this.job?.camera) await this.cancel(sessionId)
  }

  async cancel(sessionId?: string, nativeRelease?: Promise<unknown>) {
    const job = this.job
    if (!job || sessionId && job.sessionId !== sessionId) return
    this.job = undefined
    job.detach?.()
    ++job.timerGen
    clearTimeout(job.timer)
    job.controller.abort()
    if (job.camera) this.camera.release()
    if (job.directory) {
      // Detach immediately, but the native writer can still own the files.
      try { await nativeRelease } finally { await this.cleanup(job.directory) }
    }
  }

  private async cleanup(directory: string) {
    // Only the host-created directory and the bounded native output names are trusted.
    const entries = await readdir(directory).catch(() => [] as string[])
    for (const name of entries) {
      if (NATIVE_TEMP_FILE_RE.test(name)) await rm(join(directory, name), { force: true })
    }
    await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error
    })
  }

  async execute(input: ExecuteComputerUseToolInput, args: Record<string, unknown>, signal: AbortSignal, dispatch: Dispatch, onRevoke?: () => Promise<void>): Promise<Result> {
    const { sessionId, turnId } = input.identity
    const old = this.job
    const owns = old?.sessionId === sessionId
      && (old.goal ? this.belongsTo(sessionId, input.goalSignal) : old.turnId === turnId)
    if (args.action === 'record_stop') {
      if (!old?.finish || !owns || args.window_id && args.window_id !== old.windowId) return failed('recording_not_found')
      const abort = () => old.controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      try { return await old.finish(false) }
      finally { signal.removeEventListener('abort', abort); old.detach?.(); if (this.job === old) this.job = undefined }
    }
    if (args.action === 'record_checkpoint') {
      if (!old?.checkpoint || !owns || args.window_id && args.window_id !== old.windowId) return failed('recording_not_found')
      const abort = () => old.controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      try {
        const nextMax = typeof args.maxDurationMs === 'number' ? args.maxDurationMs : undefined
        const res = await old.checkpoint(nextMax)
        if (old.settled || res.data.autoFinalized === true) {
          old.detach?.()
          if (this.job === old) this.job = undefined
        }
        return res
      } finally {
        signal.removeEventListener('abort', abort)
        if (old.settled && this.job === old) { old.detach?.(); this.job = undefined }
      }
    }
    if (old && !old.settled) return failed('recording_already_active')
    old?.detach?.()
    if (args.camera === 'list') return { ok: true, data: { devices: await this.camera.list(signal) } }
    const clip = args.action === 'record_clip'
    const duration = clip ? Number(args.durationMs ?? 5000) : Number(args.maxDurationMs ?? 30000)
    const job: Job = {
      sessionId,
      turnId,
      controller: new AbortController(),
      camera: !!args.camera,
      timerGen: 0,
      maxDurationMs: duration,
      segmentIndex: 0,
    }
    this.job = job
    const goal = input.goalSignal
    if (goal && onRevoke && !clip && !job.camera && String(args.window_id).startsWith('hwnd:')) {
      job.goal = goal
      const revoke = () => {
        if (this.job !== job) return
        const stopped = job.settled ? undefined : onRevoke()
        void this.cancel(sessionId, stopped).catch(error => console.warn('[Recording] Cleanup failed', error))
      }
      job.detach = () => goal.removeEventListener('abort', revoke)
      goal.addEventListener('abort', revoke, { once: true })
    }
    const abort = () => { job.controller.abort(); if (job.camera) this.camera.release() }
    signal.addEventListener('abort', abort, { once: true })
    const life = job.controller.signal
    let pending: Promise<Result> | undefined
    let opChain: Promise<unknown> = Promise.resolve()
    const runExclusive = <T>(work: () => Promise<T>): Promise<T> => {
      const next = opChain.then(work, work)
      opChain = next.then(() => undefined, () => undefined)
      return next
    }
    const armTimer = (ms: number) => {
      clearTimeout(job.timer)
      const gen = ++job.timerGen
      job.timer = setTimeout(() => {
        if (job.timerGen === gen) void job.finish?.(true).catch(() => {})
      }, ms)
    }
    try {
      job.goal?.throwIfAborted()
      let finalize: () => Promise<Result>
      let checkpointSegment: (nextMaxDurationMs?: number) => Promise<Result>
      if (typeof args.camera === 'string') {
        const openCamera = () => this.camera.start(sessionId, String(args.camera), String(args.quality ?? 'medium'), life)
        const cam = await (input.waitForUser ? input.waitForUser(openCamera) : openCamera())
        checkpointSegment = async () => {
          const data = await cam.checkpoint(life)
          return { ok: true, data: { ...data, segmentIndex: ++job.segmentIndex, recordingActive: true, autoFinalized: false } }
        }
        finalize = async () => {
          const data = await cam.stop(life)
          return { ok: true, data: { ...data, segmentIndex: ++job.segmentIndex, recordingActive: false } }
        }
      } else {
        if (process.platform !== 'win32') return failed('desktop_recording_unavailable')
        const scope = mediaCapturePreferences(loadConfig(['mediaCapture']).mediaCapture).defaultAudioScope
        const audio = args.audio ?? (scope === 'target' ? 'process' : scope)
        const directory = job.directory = await mkdtemp(join(resolveAppStorageBaseDir(), '.recording-'))
        life.throwIfAborted()
        const root_pid = process.pid
        const child_pids = (typeof app?.getAppMetrics === 'function' ? app.getAppMetrics() : []).map(p => p.pid).filter(pid => pid !== root_pid)
        const result = await dispatch('inspect_visual', { ...args, audio, _recording: { root_pid, child_pids, directory } })
        if (!result.ok) return result
        job.windowId = typeof result.data.window_id === 'string' ? result.data.window_id : undefined
        const ingestNative = async (stopped: Result, isFinal: boolean): Promise<Result> => {
          if (!stopped.ok) return stopped
          const { status, width, height, fps, durationMs, audioCapture, hasAudio, autoFinalized, file: rawFile, segmentIndex: nativeSegment } = stopped.data
          if (status !== 'completed' || ![width, height, fps, durationMs].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
            || typeof audioCapture !== 'string' || !['captured', 'silent_stripped', 'disabled', 'unavailable'].includes(audioCapture)
            || hasAudio !== (audioCapture === 'captured')) return failed('desktop_recording_invalid')
          const fileName = typeof rawFile === 'string' ? rawFile : 'clip.mp4'
          if (!NATIVE_CLIP_FILE_RE.test(fileName)) return failed('desktop_recording_invalid')
          const path = join(directory, fileName)
          const stat = await lstat(path)
          if (!stat.isFile() || stat.nlink !== 1) return failed('desktop_recording_invalid')
          const handle = await open(path, 'r')
          try {
            const current = await handle.stat()
            const head = Buffer.alloc(8)
            await handle.read(head, 0, 8, 0)
            if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size || head.toString('ascii', 4) !== 'ftyp') return failed('desktop_recording_invalid')
            const file = await retainSessionRecording(sessionId, { descriptor: handle.fd, byteLength: current.size }, life, 'mp4')
            const ended = isFinal || autoFinalized === true
            const segmentIndex = typeof nativeSegment === 'number' && Number.isSafeInteger(nativeSegment) && nativeSegment > 0
              ? nativeSegment
              : ++job.segmentIndex
            job.segmentIndex = Math.max(job.segmentIndex, segmentIndex)
            return { ok: true, data: { ...file, status, source: 'window', recordingActive: !ended, segmentIndex, width, height, fps, durationMs, audioCapture, hasAudio, autoFinalized: autoFinalized === true } }
          } finally {
            await handle.close()
            await rm(path, { force: true }).catch(() => {})
          }
        }
        checkpointSegment = async (nextMaxDurationMs?: number) => {
          life.throwIfAborted()
          const checked = await dispatch('inspect_visual', {
            action: 'record_checkpoint',
            window_id: job.windowId,
            ...(nextMaxDurationMs !== undefined ? { maxDurationMs: nextMaxDurationMs } : {}),
          }, life)
          return await ingestNative(checked, false)
        }
        finalize = async () => {
          life.throwIfAborted()
          const stopped = clip ? result : await dispatch('inspect_visual', { action: 'record_stop', window_id: job.windowId }, life)
          return await ingestNative(stopped, true)
        }
      }
      life.throwIfAborted()
      job.finish = auto => pending ??= runExclusive(async () => {
        ++job.timerGen
        clearTimeout(job.timer)
        try {
          const result = await finalize()
          if (result.ok && auto) {
            result.data.autoFinalized = true
            result.data.recordingActive = false
          }
          return result
        } catch (error) { return failed(error instanceof Error && error.message.startsWith('camera_') ? error.message : 'recording_finalize_failed') }
        finally {
          if (job.directory) { await this.cleanup(job.directory); job.directory = undefined }
          job.settled = true
        }
      })
      job.checkpoint = (nextMaxDurationMs?: number) => runExclusive(async () => {
        if (pending) return await pending
        ++job.timerGen
        clearTimeout(job.timer)
        if (nextMaxDurationMs !== undefined) job.maxDurationMs = nextMaxDurationMs
        try {
          const result = await checkpointSegment(nextMaxDurationMs)
          if (!result.ok || result.data.autoFinalized === true || result.data.recordingActive === false) {
            if (job.directory) { await this.cleanup(job.directory); job.directory = undefined }
            job.settled = true
            return result
          }
          if (!life.aborted) armTimer(job.maxDurationMs)
          return result
        } catch (error) {
          if (job.directory) { await this.cleanup(job.directory); job.directory = undefined }
          job.settled = true
          return failed(error instanceof Error && error.message.startsWith('camera_') ? error.message : 'recording_finalize_failed')
        }
      })
      if (clip) {
        if (job.camera) await wait(duration, undefined, { signal: life })
        return await job.finish(false)
      }
      armTimer(job.maxDurationMs)
      return { ok: true, data: { status: 'recording', maxDurationMs: job.maxDurationMs } }
    } catch (error) {
      if (signal.aborted) throw error
      return failed(error instanceof Error && error.message.startsWith('camera_') ? error.message : 'recording_start_failed')
    } finally {
      signal.removeEventListener('abort', abort)
      if (this.job === job && (clip || !job.finish)) await this.cancel(sessionId)
    }
  }
}

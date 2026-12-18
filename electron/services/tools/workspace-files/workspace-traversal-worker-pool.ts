// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { WorkspaceSearchProgress } from '@shared/workspace/workspaceSearchProgress'
import { throwIfStructuredTraversalAborted } from './structured-workspace-traversal'
import type {
  WorkspaceTraversalWorkerControlMessage,
  WorkspaceTraversalWorkerJobRequest,
  WorkspaceTraversalWorkerOutboundMessage,
  WorkspaceTraversalWorkerResult,
} from './workspace-traversal-worker'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export type WorkspaceTraversalWorkerPoolJobInput = DistributiveOmit<
  Exclude<WorkspaceTraversalWorkerJobRequest, { kind: 'inspect' }>,
  'type' | 'jobId' | 'abortBuffer' | 'parallelism' | 'activeSearches'
>

type InspectionInput = Omit<Extract<WorkspaceTraversalWorkerJobRequest, { kind: 'inspect' }>, 'type' | 'jobId' | 'abortBuffer'>

interface QueuedTraversalJob {
  readonly jobId: number
  readonly input: WorkspaceTraversalWorkerPoolJobInput | InspectionInput
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: WorkspaceSearchProgress) => void
  readonly abortBuffer: SharedArrayBuffer
  readonly abortFlag: Int32Array
  cleanupAbortListener?: () => void
  settled: boolean
  readonly resolve: (result: WorkspaceTraversalWorkerResult) => void
  readonly reject: (error: Error) => void
}

interface PoolWorkerSlot {
  readonly worker: Worker
  activeJob?: QueuedTraversalJob
  idleTimer?: ReturnType<typeof setTimeout>
  retired: boolean
  cold: boolean
}

const IDLE_WORKER_TTL_MS = 30_000
const MAX_POOL_WORKERS = Math.max(1, os.availableParallelism() - 1)

let cachedEvalWorkerSource: string | undefined

function resolveWorkerLaunchSpec(): { filename: string; evalMode: boolean } {
  const compiledJsPath = path.join(__dirname, 'workspace-traversal-worker.js')
  if (fs.existsSync(compiledJsPath)) {
    return { filename: compiledJsPath, evalMode: false }
  }
  if (!cachedEvalWorkerSource) {
    const tsEntryPath = path.join(__dirname, 'workspace-traversal-worker.ts')
    const repoRoot = path.resolve(__dirname, '../../../..')
    const runtimeRequire = createRequire(path.join(repoRoot, 'package.json'))
    const esbuild = runtimeRequire('esbuild') as typeof import('esbuild')
    const built = esbuild.buildSync({
      entryPoints: [tsEntryPath],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'better-sqlite3'],
      alias: {
        '@shared': path.join(repoRoot, 'shared'),
      },
      tsconfig: path.join(repoRoot, 'tsconfig.json'),
    })
    const output = built.outputFiles?.[0]?.text
    if (!output) {
      throw new Error('workspace_traversal_worker_bundle_unavailable')
    }
    cachedEvalWorkerSource = output
  }
  return { filename: cachedEvalWorkerSource, evalMode: true }
}

function reconstructWorkerError(serialized: Readonly<{ message: string; name: string; code?: string }>): Error {
  const err = serialized.name === 'TypeError'
    ? new TypeError(serialized.message)
    : new Error(serialized.message)
  err.name = serialized.name
  if (serialized.code !== undefined) {
    ;(err as NodeJS.ErrnoException).code = serialized.code
  }
  return err
}

class WorkspaceTraversalWorkerPool {
  private readonly workers = new Set<PoolWorkerSlot>()
  private readonly queue: QueuedTraversalJob[] = []
  private readonly stopping = new Set<Promise<void>>()
  private readonly activeSearches = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  private nextJobId = 0
  private observedThreadIds = new Set<number>()
  private completedJobs = 0
  private completedDirectoryReads = 0
  private peakConcurrentWorkers = 0

  run(
    input: WorkspaceTraversalWorkerPoolJobInput | InspectionInput,
    options?: Readonly<{
      signal?: AbortSignal
      onProgress?: (progress: WorkspaceSearchProgress) => void
    }>,
    parentAbortBuffer?: SharedArrayBuffer,
  ): Promise<WorkspaceTraversalWorkerResult> {
    throwIfStructuredTraversalAborted(options?.signal)
    const jobId = ++this.nextJobId
    const abortBuffer = parentAbortBuffer ?? new SharedArrayBuffer(4)
    const abortFlag = new Int32Array(abortBuffer)

    return new Promise<WorkspaceTraversalWorkerResult>((resolve, reject) => {
      const job: QueuedTraversalJob = {
        jobId,
        input,
        signal: options?.signal,
        onProgress: options?.onProgress,
        abortBuffer,
        abortFlag,
        settled: false,
        resolve,
        reject,
      }
      if (options?.signal) {
        const onAbort = () => {
          Atomics.store(abortFlag, 0, 1)
          const queuedIndex = this.queue.indexOf(job)
          if (queuedIndex >= 0) {
            this.queue.splice(queuedIndex, 1)
            this.settleJob(job, () => {
              const abortError = new Error('structured_workspace_traversal_aborted')
              abortError.name = 'AbortError'
              reject(abortError)
            })
            return
          }
          for (const slot of this.workers) {
            if (slot.activeJob === job && !slot.retired) {
              try {
                slot.worker.postMessage({ type: 'cancel', jobId } satisfies WorkspaceTraversalWorkerControlMessage)
              } catch {
                // Worker exit/error handler will settle the active job.
              }
              break
            }
          }
        }
        if (options.signal.aborted) {
          onAbort()
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        job.cleanupAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
      }
      this.queue.push(job)
      this.pump()
    })
  }

  private settleJob(job: QueuedTraversalJob, action: () => void): void {
    if (job.settled) return
    job.settled = true
    job.cleanupAbortListener?.()
    job.cleanupAbortListener = undefined
    action()
  }

  private spawnScheduled = false

  private schedulePumpForColdSpawn(): void {
    if (this.spawnScheduled) return
    this.spawnScheduled = true
    setTimeout(() => {
      this.spawnScheduled = false
      this.pump()
    }, 0)
  }

  private pump(): void {
    let spawnedColdWorkerThisTick = false
    while (this.queue.length > 0) {
      let idleSlot: PoolWorkerSlot | undefined
      for (const slot of this.workers) {
        if (!slot.retired && !slot.activeJob) {
          idleSlot = slot
          break
        }
      }
      if (!idleSlot) {
        if (this.workers.size >= MAX_POOL_WORKERS) return
        if (spawnedColdWorkerThisTick) {
          this.schedulePumpForColdSpawn()
          return
        }
        try {
          idleSlot = this.spawnWorker()
          spawnedColdWorkerThisTick = true
        } catch (error) {
          const failedJob = this.queue.shift()
          if (failedJob) {
            const err = error instanceof Error ? error : new Error(String(error))
            this.settleJob(failedJob, () => failedJob.reject(err))
          }
          continue
        }
      }
      const nextJob = this.queue.shift()!
      if (nextJob.signal?.aborted) {
        this.settleJob(nextJob, () => {
          const abortError = new Error('structured_workspace_traversal_aborted')
          abortError.name = 'AbortError'
          nextJob.reject(abortError)
        })
        continue
      }
      if (idleSlot.idleTimer) {
        clearTimeout(idleSlot.idleTimer)
        idleSlot.idleTimer = undefined
      }
      idleSlot.activeJob = nextJob
      if (nextJob.input.kind !== 'inspect') Atomics.add(this.activeSearches, 0, 1)
      let activeCount = 0
      for (const slot of this.workers) {
        if (slot.activeJob) activeCount += 1
      }
      if (activeCount > this.peakConcurrentWorkers) {
        this.peakConcurrentWorkers = activeCount
      }
      const request = {
        ...nextJob.input,
        type: 'run' as const,
        parallelism: MAX_POOL_WORKERS,
        activeSearches: this.activeSearches.buffer,
        jobId: nextJob.jobId,
        abortBuffer: nextJob.abortBuffer,
      } as WorkspaceTraversalWorkerJobRequest
      try {
        idleSlot.worker.postMessage(request, request.kind === 'inspect' ? [request.reply] : [])
      } catch (error) {
        if (nextJob.input.kind !== 'inspect') Atomics.sub(this.activeSearches, 0, 1)
        idleSlot.activeJob = undefined
        this.retireSlot(idleSlot, error instanceof Error ? error : new Error(String(error)))
        const err = error instanceof Error ? error : new Error(String(error))
        this.settleJob(nextJob, () => nextJob.reject(err))
      }
    }
  }

  private spawnWorker(): PoolWorkerSlot {
    const spec = resolveWorkerLaunchSpec()
    const worker = spec.evalMode
      ? new Worker(spec.filename, { eval: true })
      : new Worker(spec.filename)
    worker.unref()
    const slot: PoolWorkerSlot = {
      worker,
      retired: false,
      cold: true,
    }
    this.workers.add(slot)

    worker.on('message', (message: WorkspaceTraversalWorkerOutboundMessage) => {
      if (slot.retired) return
      const active = slot.activeJob
      if (!active || active.jobId !== message.jobId) {
        if (message.type === 'inspect') message.reply.close()
        return
      }
      if (message.type === 'inspect') {
        // A reader never waits in the queue behind its own coordinator. Under
        // contention the coordinator can do the same read locally.
        const slots = [...this.workers]
        const idle = slots.some(reader => !reader.activeJob)
        // Let a newly started reader complete real work before paying for
        // another isolate. Existing warm readers remain available immediately.
        const searches = Math.max(1, Atomics.load(this.activeSearches, 0))
        const coldStartBudget = Math.ceil(MAX_POOL_WORKERS / searches)
        const canStartReader = slots.length < coldStartBudget && !slots.some(reader => reader !== slot && reader.cold)
        if (this.queue.length || (!idle && !canStartReader) || Atomics.load(active.abortFlag, 0)) {
          message.reply.postMessage(null)
          message.reply.close()
        } else {
          void this.run({
            kind: 'inspect', authority: active.input.authority, inspection: message.inspection, reply: message.reply,
          }, undefined, active.abortBuffer).catch((error: Error) => {
            message.reply.postMessage({ error: { name: error.name, message: error.message } })
            message.reply.close()
          })
        }
        return
      }
      if (message.type === 'progress') {
        active.onProgress?.(message.progress)
        return
      }
      slot.activeJob = undefined
      slot.cold = false
      if (active.input.kind !== 'inspect') Atomics.sub(this.activeSearches, 0, 1)
      this.scheduleIdleRetirement(slot)
      if (message.ok) {
        if (message.result.kind === 'inspect') this.completedDirectoryReads += 1
        else this.completedJobs += 1
        this.observedThreadIds.add(message.result.workerThreadId)
        this.settleJob(active, () => active.resolve(message.result))
      } else {
        const err = reconstructWorkerError(message.error)
        this.settleJob(active, () => active.reject(err))
      }
      this.pump()
    })

    worker.once('error', (error) => {
      this.retireSlot(slot, error instanceof Error ? error : new Error(String(error)))
      this.pump()
    })
    worker.once('messageerror', (error) => {
      this.retireSlot(slot, error instanceof Error ? error : new Error(String(error)))
      this.pump()
    })
    worker.once('exit', (code) => {
      this.retireSlot(slot, new Error(`workspace_traversal_worker_exited:${code}`))
      this.pump()
    })

    return slot
  }

  private scheduleIdleRetirement(slot: PoolWorkerSlot): void {
    if (slot.retired || slot.activeJob) return
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    slot.idleTimer = setTimeout(() => {
      if (!slot.retired && !slot.activeJob) {
        this.retireSlot(slot, new Error('workspace_traversal_worker_idle_retired'))
      }
    }, IDLE_WORKER_TTL_MS)
    slot.idleTimer.unref?.()
  }

  private retireSlot(slot: PoolWorkerSlot, reason: Error): void {
    if (slot.retired) return
    slot.retired = true
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    this.workers.delete(slot)
    const active = slot.activeJob
    slot.activeJob = undefined
    if (active) {
      if (active.input.kind !== 'inspect') {
        Atomics.sub(this.activeSearches, 0, 1)
        Atomics.store(active.abortFlag, 0, 1)
      }
      this.settleJob(active, () => active.reject(reason))
    }
    const termination = slot.worker.terminate().then(() => {}, () => {})
    this.stopping.add(termination)
    void termination.finally(() => {
      this.stopping.delete(termination)
    })
  }

  getDiagnostics() {
    return Object.freeze({
      maxPoolWorkers: MAX_POOL_WORKERS,
      liveWorkers: this.workers.size,
      peakConcurrentWorkers: this.peakConcurrentWorkers,
      completedJobs: this.completedJobs,
      completedDirectoryReads: this.completedDirectoryReads,
      observedThreadIds: Object.freeze([...this.observedThreadIds]),
    })
  }

  resetDiagnosticsForTests(): void {
    this.observedThreadIds = new Set<number>()
    this.completedJobs = 0
    this.completedDirectoryReads = 0
    this.peakConcurrentWorkers = 0
  }

  async shutdown(): Promise<void> {
    while (this.queue.length > 0) {
      const queued = this.queue.shift()!
      this.settleJob(queued, () => queued.reject(new Error('workspace_traversal_worker_pool_shutdown')))
    }
    for (const slot of [...this.workers]) {
      this.retireSlot(slot, new Error('workspace_traversal_worker_pool_shutdown'))
    }
    await Promise.all(this.stopping)
  }
}

const defaultPool = new WorkspaceTraversalWorkerPool()

export function runWorkspaceTraversalInWorkerPool(
  input: WorkspaceTraversalWorkerPoolJobInput,
  options?: Readonly<{
    signal?: AbortSignal
    onProgress?: (progress: WorkspaceSearchProgress) => void
  }>,
): Promise<WorkspaceTraversalWorkerResult> {
  return defaultPool.run(input, options)
}

export function getWorkspaceTraversalWorkerPoolDiagnostics() {
  return defaultPool.getDiagnostics()
}

export function resetWorkspaceTraversalWorkerPoolDiagnosticsForTests(): void {
  defaultPool.resetDiagnosticsForTests()
}

export function shutdownWorkspaceTraversalWorkerPool(): Promise<void> {
  return defaultPool.shutdown()
}

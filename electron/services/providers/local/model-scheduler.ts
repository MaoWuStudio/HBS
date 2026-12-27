// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ModelSchedule } from '@shared/contracts/localRuntime'
import type { ModelWorker } from './model-worker'

type Device = ModelSchedule['device']
type Process = Pick<ModelWorker, 'busy' | 'stop' | 'snapshot'>
type Slot = { worker: Process; name: string; cost: number }
type Job = Slot & { start: () => void; reject: (error: Error) => void; signal: AbortSignal; cancel: () => void }

export async function probeDevice() {
  const ordinal = process.env.CUDA_VISIBLE_DEVICES?.split(',')[0].trim() ?? '0'
  if (!/^(?:\d+|GPU-[\da-f-]+)$/iu.test(ordinal)) return
  if (process.platform === 'win32' && !process.env.SystemRoot) return
  const program = process.platform === 'win32' ? path.join(process.env.SystemRoot!, 'System32', 'nvidia-smi.exe') : '/usr/bin/nvidia-smi'
  try {
    const { stdout } = await promisify(execFile)(program, ['-i', ordinal, '--query-gpu=memory.total,memory.free,compute_cap,name', '--format=csv,noheader,nounits'], { windowsHide: true })
    const [memory, available, capability, ...names] = stdout.trim().split(',')
    const total = Number(memory), free = Number(available)
    if (total > 0 && free >= 0 && free <= total) return { total, free, name: names.join(',').trim(), compute: Number(capability) || undefined }
  } catch {
    // Without trustworthy telemetry use a single resident process.
  }
}

export function reservationError(error: unknown) {
  const code = error instanceof Error ? error.message : ''
  if (code === 'model_vram_budget') return { code, message: '模型预计显存超过预算，请在「本地模型 → 模型资源库」调整显存预算。' }
  if (code === 'model_vram_unavailable') return { code, message: '显卡当前可用显存不足，请释放其他应用占用的显存后重试。' }
}

const headroom = 1024

/** The pump serializes admission, never inference. Reservations start before Python loads CUDA. */
export class ModelScheduler {
  private readonly slots = new Map<Process, Slot>()
  private readonly active = new Set<Process>()
  private readonly queue: Job[] = []
  private pumping = false
  private dirty = false
  private releases = 0
  private limit = 0
  private initialFree = 0

  constructor(private readonly measure: () => Promise<Device> = probeDevice) {}

  get busy() { return this.active.size > 0 || this.queue.length > 0 || this.pumping }
  setBudget(value: number) {
    this.limit = value
    this.pump()
  }

  private residents() {
    for (const worker of this.slots.keys()) if (!this.active.has(worker) && !worker.busy) this.slots.delete(worker)
    return Array.from(this.slots.values())
  }

  async snapshot(): Promise<ModelSchedule> {
    const device = await this.measure()
    const slots = this.residents()
    return {
      budgetMiB: this.limit, device, busy: this.busy, active: this.active.size, queued: this.queue.length,
      reservedMiB: slots.reduce((sum, item) => sum + item.cost, 0), releases: this.releases,
      loaded: slots.map(item => item.name), waiting: this.queue.map(item => item.name),
    }
  }

  async releaseIdle() {
    for (const { worker } of this.residents()) {
      if (!this.active.has(worker)) await this.evict(worker)
    }
  }

  private async evict(worker: Process) {
    this.slots.delete(worker)
    this.releases++
    await worker.stop()
  }

  cancel(worker: Process) {
    for (const job of [...this.queue]) if (job.worker === worker) job.cancel()
  }

  run<T>(slot: Slot, signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const job: Job = { ...slot, signal, reject,
        cancel: () => {
          if (!this.queue.includes(job)) return
          this.remove(job)
          reject(new Error('model_worker_cancelled'))
          this.pump()
        },
        start: () => {
          this.active.add(slot.worker)
          this.slots.set(slot.worker, slot)
          void (async () => {
            try { resolve(await execute()) }
            catch (error) { reject(error) }
            finally {
              this.active.delete(slot.worker)
              // Map order tracks the last completed use, not the time of admission.
              this.slots.delete(slot.worker)
              if (slot.worker.busy) this.slots.set(slot.worker, slot)
              this.pump()
            }
          })()
        },
      }
      signal.addEventListener('abort', job.cancel, { once: true })
      this.queue.push(job)
      this.pump()
    })
  }

  private remove(job: Job) {
    job.signal.removeEventListener('abort', job.cancel)
    this.queue.splice(this.queue.indexOf(job), 1)
  }

  private pump() {
    if (this.pumping) { this.dirty = true; return }
    if (!this.queue.length) return
    this.pumping = true
    void this.admit().finally(() => {
      this.pumping = false
      if (this.dirty) { this.dirty = false; this.pump() }
    })
  }

  private async admit() {
    while (this.queue.length) {
      // Independent workers can pass a duplicate request waiting on the same stdio stream.
      const job = this.queue.find(item => !this.active.has(item.worker))
      if (!job) return
      try {
        const device = await this.measure()
        if (!this.queue.includes(job)) continue
        const slots = this.residents()
        const others = slots.filter(item => item.worker !== job.worker)
        const total = others.reduce((sum, item) => sum + item.cost, job.cost)
        const automatic = device ? Math.max(0, device.total - headroom) : 0
        // Two cold processes can see the same free bytes until they both touch CUDA.
        // Reserve against the free space before this group launched, including external usage.
        if (!slots.length) this.initialFree = device?.free ?? 0
        const budget = Math.min(automatic, this.limit || automatic, Math.max(0, this.initialFree - headroom))
        const warm = job.worker.snapshot.owned
        const fits = device && total <= budget && (warm || job.cost <= device.free - headroom)
        if (this.limit && job.cost > this.limit) throw new Error('model_vram_budget')
        if (!fits) {
          const idle = others.find(item => !this.active.has(item.worker))
          if (idle) { await this.evict(idle.worker); continue }
          if (this.active.size) return
          // On smaller devices an estimate alone must not disable previously usable models.
          if (device && !warm && device.free < Math.min(job.cost, automatic)) throw new Error('model_vram_unavailable')
        }
        this.remove(job)
        job.start()
      } catch (error) {
        if (this.queue.includes(job)) {
          this.remove(job)
          job.reject(error instanceof Error ? error : new Error('model_worker_failed'))
        }
      }
    }
  }
}

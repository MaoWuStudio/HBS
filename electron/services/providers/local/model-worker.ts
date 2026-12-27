// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { inferenceEnvironment } from './inference-sandbox'
import { packageEnvironment, type PackagePaths } from './model-package-install'

interface Worker {
  child: ChildProcessByStdio<Writable, Readable, Readable>
  done: Promise<void>
  guardMarker?: boolean
  reject?: (reason: Error) => void
}

/** One model per process. Requests are JSON lines, replies are length-prefixed bytes.
 * No socket or renderer-selected command is involved. */
export class ModelWorker {
  private current?: Worker
  private timer?: ReturnType<typeof setTimeout>
  private stopping?: Promise<void>
  private active = false
  private epoch = 0
  private deadline?: number
  private idleMs = 0
  get busy() { return this.active || !!this.current || !!this.stopping }
  get snapshot() {
    return { owned: !!this.current, activeRequests: Number(this.active), releaseAt: this.deadline }
  }

  private clearIdle() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.deadline = undefined
  }

  private schedule() {
    this.clearIdle()
    const worker = this.current
    if (!worker || this.active) return
    this.deadline = Date.now() + this.idleMs
    this.timer = setTimeout(() => {
      if (!this.active && this.current === worker) void this.stop()
    }, this.idleMs)
    this.timer.unref?.()
  }

  setIdle(minutes: number) {
    if (this.idleMs !== minutes * 60000) {
      this.idleMs = minutes * 60000
      this.schedule()
    }
  }

  private launch(paths: PackagePaths, weights: string) {
    const { executable, args } = paths.command(paths, weights, 'stdio')
    const child = spawn(executable, args,
      { cwd: paths.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: paths.restricted ? inferenceEnvironment() : packageEnvironment(paths) })
    const worker: Worker = { child, done: new Promise<void>(resolve => child.once('close', () => resolve())) }
    let reason = 'model_worker_failed'
    let diagnostics = ''
    worker.guardMarker = paths.restricted && process.platform === 'linux'
    child.stderr?.on('data', chunk => {
      // Only surface the exception type and frame, never a traceback, prompt, path or environment.
      if (!paths.restricted) return
      diagnostics = (diagnostics + String(chunk)).slice(-4096)
      const match = /^HBS_ENGINE_ERROR (\w+) ([\w.]+) (\d+)\s*$/mu.exec(diagnostics)
      if (match && paths.script.endsWith('plugin_worker.py')) reason = 'model_engine_' + match.slice(1).join('_').replaceAll('.', '_')
    })
    const failed = () => worker.reject?.(new Error(reason))
    child.on('error', failed)
    child.stdin.on('error', failed)
    child.stdout.on('error', failed)
    void worker.done.then(() => {
      if (this.current === worker) {
        this.current = undefined
        this.clearIdle()
      }
      failed()
    })
    this.current = worker
    return worker
  }

  async request(paths: PackagePaths, weights: string, input: object, signal: AbortSignal) {
    if (this.active) throw new Error('local_generation_busy')
    this.active = true
    this.clearIdle()
    const epoch = this.epoch
    try {
      await this.stopping
      signal.throwIfAborted()
      if (epoch !== this.epoch) throw new Error('model_worker_cancelled')
      const worker = this.current ?? this.launch(paths, weights)
      const data = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        const chunks: Buffer[] = []
        let received = 0
        let size: number | undefined
        const abort = () => fail(new Error('model_worker_cancelled'))
        const detach = () => {
          worker.child.stdout.off('data', receive)
          signal.removeEventListener('abort', abort)
          delete worker.reject
        }
        const fail = (error: Error) => { detach(); reject(error) }
        const receive = (part: Buffer) => {
          if (worker.guardMarker) {
            if (part[0] !== 0x1e) return fail(new Error('model_sandbox_unavailable'))
            worker.guardMarker = false
            part = part.subarray(1)
          }
          chunks.push(part)
          received += part.length
          if (received < 4) return
          size ??= Buffer.concat(chunks, 4).readUInt32LE()
          if (!size || received > size + 4) return fail(new Error('model_worker_response_invalid'))
          if (received === size + 4) {
            detach()
            resolve(Uint8Array.from(Buffer.concat(chunks, received).subarray(4)))
          }
        }
        worker.reject = fail
        signal.addEventListener('abort', abort, { once: true })
        worker.child.stdout.on('data', receive)
        worker.child.stdin.write(JSON.stringify(input) + '\n', error => { if (error) fail(new Error('model_worker_failed')) })
      })
      return data
    } catch (error) {
      void this.stop(true)
      throw error
    } finally {
      this.active = false
      this.schedule()
    }
  }

  stop(force = false) {
    this.epoch++
    this.clearIdle()
    if (this.stopping) return this.stopping
    const worker = this.current
    if (!worker) return Promise.resolve()
    this.current = undefined
    worker.reject?.(new Error('model_worker_cancelled'))
    worker.child.stdin.end()
    if (force || this.active) worker.child.kill()
    this.stopping = worker.done.finally(() => { this.stopping = undefined })
    return this.stopping
  }
}

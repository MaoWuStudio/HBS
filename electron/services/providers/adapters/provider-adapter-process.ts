// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { utilityProcess, type UtilityProcess } from 'electron'
import { pureTransformHooks, type ProgrammaticHostMessage, type PureTransformHook } from '../../tools/programmatic/programmatic-protocol'

/** A request-scoped utility process. Cancellation can terminate even a synchronous guest loop. */
export class ProviderAdapterProcess {
  private readonly child: UtilityProcess
  private readonly ready: Promise<void>
  private readonly pending = new Map<number, { resolve(json: string | null): void; reject(error: unknown): void }>()
  private sequence = 0
  private hooks?: Set<PureTransformHook>
  private closed = false
  private readonly terminate: (reason: unknown) => void
  private readonly detachAbort: () => void

  constructor(source: string, private readonly signal?: AbortSignal) {
    signal?.throwIfAborted()
    this.child = utilityProcess.fork(path.join(__dirname, 'programmatic-worker.js'), [], { serviceName: 'HBS protocol adapter', env: {}, stdio: 'ignore' })
    let resolveReady!: () => void, rejectReady!: (reason: unknown) => void
    this.ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    let killRequested = false, killed = false, exited = false
    const killIfRunning = () => {
      if (!killed && !exited && killRequested && this.child.pid !== undefined) {
        killed = true
        this.child.kill()
      }
    }
    const abort = () => this.terminate(signal?.reason)
    this.detachAbort = () => signal?.removeEventListener('abort', abort)
    const settle = (reason: unknown) => {
      this.closed = true
      this.detachAbort()
      rejectReady(reason)
      for (const call of this.pending.values()) call.reject(reason)
      this.pending.clear()
    }
    this.terminate = reason => { settle(reason); killRequested = true; killIfRunning() }
    this.child.on('spawn', killIfRunning)
    this.child.once('exit', code => {
      exited = true
      settle(new Error('Protocol transform process exited (' + code + ').'))
    })
    this.child.on('message', (value: unknown) => {
      if (!value || typeof value !== 'object' || !('type' in value)) { this.terminate(new Error('Invalid protocol worker message.')); return }
      if (value.type === 'pure_transform_closed' && this.closed) return
      if (this.closed) return
      if (value.type === 'ready') this.post({ type: 'open_pure_transform', code: source })
      else if (value.type === 'pure_transform_ready' && 'hooks' in value && Array.isArray(value.hooks)
        && value.hooks.every(hook => pureTransformHooks.includes(hook))) { this.hooks = new Set(value.hooks); resolveReady() }
      else if (value.type === 'pure_transform_failed' && 'message' in value && typeof value.message === 'string') this.terminate(new Error(value.message))
      else if (value.type === 'pure_transform_result' && 'id' in value && typeof value.id === 'number'
        && 'outputJson' in value && (value.outputJson === null || typeof value.outputJson === 'string') && this.pending.has(value.id)) {
        this.pending.get(value.id)!.resolve(value.outputJson)
        this.pending.delete(value.id)
      } else this.terminate(new Error('Unexpected protocol worker message.'))
    })
    signal?.addEventListener('abort', abort, { once: true })
  }

  private post(message: ProgrammaticHostMessage) {
    try { this.child.postMessage(message) } catch (error) { this.terminate(error) }
  }

  async invoke(hook: PureTransformHook, input: unknown): Promise<unknown> {
    await this.ready
    this.signal?.throwIfAborted()
    if (this.closed) throw new Error('Protocol transform closed.')
    if (!this.hasHook(hook)) return undefined
    const inputJson = JSON.stringify(input), id = ++this.sequence
    const json = await new Promise<string | null>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.post({ type: 'run_pure_transform', id, hook, inputJson })
    })
    return json === null ? undefined : JSON.parse(json)
  }

  hasHook(hook: PureTransformHook): boolean {
    return this.hooks?.has(hook) ?? true
  }

  dispose() {
    if (this.closed) return
    if (!this.hooks || this.pending.size) this.terminate(new Error('Protocol transform closed.'))
    else {
      this.closed = true
      // Turn finalization aborts its controller after disposing the idle guest. Let the VM finish releasing its handles.
      this.detachAbort()
      this.post({ type: 'close_pure_transform' })
    }
  }
}

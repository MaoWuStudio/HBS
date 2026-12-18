// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import type { BergamotWorkerRequest } from './bergamot-translation-worker'

type Reply = (value: unknown) => void
type Translation = Omit<Extract<BergamotWorkerRequest, { type: 'translate' }>, 'id'>
type Load = { type: 'load'; models: Translation['models'] }
interface Transport {
  send(request: BergamotWorkerRequest | (Load & { id: number }) | { type: 'cancel'; id: number; requestId: number }): void
  close(): void
}
type Open = (reply: Reply, failed: (error: Error) => void) => Transport

export const nativeTransport = (filename: string): Open => (reply, failed) => {
  const child = spawn(filename, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.on('error', failed)
  child.stdin.on('error', failed)
  child.on('exit', code => failed(new Error(`Bergamot exited (${code})`)))
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    try { reply(JSON.parse(line)) } catch (error) { failed(error as Error) }
  })
  return { send: request => { child.stdin.write(JSON.stringify(request) + '\n') }, close: () => { child.kill() } }
}
export const wasmTransport = (filename: string, workerData: object): Open => (reply, failed) => {
  const worker = new Worker(filename, { workerData })
  worker.on('message', reply)
  worker.on('error', failed)
  worker.on('messageerror', failed)
  worker.on('exit', code => failed(new Error(`Bergamot worker exited (${code})`)))
  worker.unref()
  return { send: request => worker.postMessage(request), close: () => { void worker.terminate() } }
}

/** One native process or one WASM lane, with independently cancellable callers. */
export class BergamotProcess {
  private transport?: Transport
  private pending = new Map<number, { resolve(value: readonly string[]): void; reject(error: Error): void }>()
  private idle?: ReturnType<typeof setTimeout>
  private sequence = 0
  constructor(private open: Open, private native: boolean, private idleMs: number) {}
  get busy() { return this.pending.size }
  get alive() { return Boolean(this.transport) }

  private scheduleIdle() {
    clearTimeout(this.idle)
    if (this.transport && !this.busy) {
      this.idle = setTimeout(() => this.close(), this.idleMs)
      this.idle.unref()
    }
  }
  close(reason = new Error('browser_translation_local_engine_closed')) {
    const transport = this.transport
    this.transport = undefined
    clearTimeout(this.idle)
    for (const task of this.pending.values()) task.reject(reason)
    this.pending.clear()
    transport?.close()
  }
  evict(modelIds: readonly string[]) {
    this.transport?.send({ id: ++this.sequence, type: 'evict', modelIds })
  }
  async request(request: Translation | Load, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!this.transport) {
      const transport = this.open(value => {
        if (this.transport !== transport) return
        if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'number') {
          this.close(new Error('Invalid Bergamot reply'))
          return
        }
        const task = this.pending.get(value.id)
        if (!task) return
        this.pending.delete(value.id)
        if ('ok' in value && value.ok === true && 'texts' in value && Array.isArray(value.texts) && value.texts.every(t => typeof t === 'string')) task.resolve(value.texts)
        else task.reject(new Error('error' in value ? String(value.error) : 'Invalid Bergamot result'))
        this.scheduleIdle()
      }, reason => { if (this.transport === transport) this.close(reason) })
      this.transport = transport
    }
    clearTimeout(this.idle)
    const id = ++this.sequence
    return new Promise<readonly string[]>((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id)
        reject(signal.reason)
        if (this.native) this.transport?.send({ type: 'cancel', id: ++this.sequence, requestId: id })
        else if (!this.busy) this.close()
        this.scheduleIdle()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.pending.set(id, {
        resolve: texts => {
          signal.removeEventListener('abort', abort)
          if (texts.length === (request.type === 'translate' ? request.items.length : 0)) resolve(texts)
          else reject(new Error('browser_translation_mapping_invalid'))
        },
        reject: error => { signal.removeEventListener('abort', abort); reject(error) },
      })
      try { this.transport!.send({ ...request, id }) } catch (error) { this.close(error as Error) }
    })
  }
}

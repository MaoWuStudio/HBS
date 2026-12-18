// SPDX-License-Identifier: MPL-2.0
import type { LocalDownload, LocalModelOptions, LocalRuntimeModel } from '@shared/contracts/localRuntime'
import { resolveProviderHostFetch, restrictLoopbackFetch } from '../protocol/host-fetch'
import { ollamaRoot } from './runtime-options'

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function modelKey(name: string) {
  return name.trim().replace(/:latest$/iu, '')
}

export function ollamaErrorCode(error: unknown, fallback = 'ollama_response_invalid') {
  return error instanceof Error && /^ollama_[a-z0-9_]+$/u.test(error.message) ? error.message : fallback
}

function isRemote(row: Record<string, unknown>, name: string) {
  return Boolean(text(row.remote_host) || text(row.remote_model)
    || [name, text(row.model)].some(id => /[-:]cloud$/iu.test(modelKey(id))))
}

function models(data: Record<string, unknown>): LocalRuntimeModel[] {
  if (!Array.isArray(data.models)) throw new Error('ollama_response_invalid')
  const rows: LocalRuntimeModel[] = []
  for (const item of data.models) {
    if (!record(item)) continue
    const name = text(item.name) || text(item.model)
    if (!name) continue
    const quantization = record(item.details) && text(item.details.quantization_level)
    rows.push({
      name,
      ...(isRemote(item, name) && { cloud: true }),
      ...(count(item.size) && { size: item.size }),
      ...(text(item.digest) && { digest: text(item.digest) }),
      ...(quantization && { quantization }),
      ...(count(item.size_vram) && { sizeVram: item.size_vram }),
      ...(count(item.context_length) && { contextLength: item.context_length }),
      ...(text(item.expires_at) && { expiresAt: text(item.expires_at) }),
    })
  }
  return rows
}

export function joinInventory(files: LocalRuntimeModel[], running?: LocalRuntimeModel[]) {
  const loaded = new Map(running?.map(row => [modelKey(row.name), row]))
  const combined = files.map(model => {
    const key = modelKey(model.name)
    const active = loaded.get(key)
    loaded.delete(key)
    if (!running || model.cloud) return model
    if (!active) return { ...model, loaded: false }
    return { ...active, ...model, loaded: true }
  })
  // Ollama can still have a running model after its on-disk registration changed.
  for (const model of loaded.values()) combined.push({ ...model, loaded: true })
  return combined
}

export class DesktopOllamaApi {
  readonly root: string
  constructor(root: string) { this.root = ollamaRoot(root) }

  private async request(path: string, signal: AbortSignal, body?: object) {
    signal.throwIfAborted()
    const send = restrictLoopbackFetch(this.root, resolveProviderHostFetch())
    const response = await send(this.root + '/api/' + path, {
      signal, credentials: 'omit', cache: 'no-store',
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }).catch(() => {
      signal.throwIfAborted()
      throw new Error('ollama_server_unavailable')
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('ollama_http_' + response.status)
    }
    return response
  }

  private async json(path: string, signal: AbortSignal, body?: object) {
    const response = await this.request(path, signal, body)
    const data: unknown = await response.json().catch(() => null)
    signal.throwIfAborted()
    if (!record(data) || data.error) throw new Error('ollama_response_invalid')
    return data
  }

  async version(signal: AbortSignal) {
    const version = text((await this.json('version', signal)).version)
    if (!version) throw new Error('ollama_response_invalid')
    return version
  }

  async files(signal: AbortSignal) { return models(await this.json('tags', signal)) }
  async running(signal: AbortSignal) { return models(await this.json('ps', signal)) }

  async isCloud(model: string, signal: AbortSignal) {
    if (isRemote({}, model)) return true
    const entry = (await this.files(signal)).find(row => modelKey(row.name) === modelKey(model))
    if (entry) return entry.cloud === true
    // A model alias may resolve even when the tag does not match the listing verbatim.
    const data = await this.json('show', signal, { model }).catch((error: unknown) => {
      if (ollamaErrorCode(error) === 'ollama_http_404') throw new Error('ollama_model_missing')
      throw error
    })
    if (isRemote(data, model)) return true
    if (!record(data.details) && !record(data.model_info)) throw new Error('ollama_model_missing')
    return false
  }

  async memory(model: string, options: LocalModelOptions | undefined, release: boolean, signal: AbortSignal) {
    // An explicit load is not a generation with keep_alive: 0 (that would immediately unload).
    const keepAlive = release ? 0 : options?.keepAlive || undefined
    const result = await this.json('generate', signal, {
      model, stream: false,
      ...(keepAlive !== undefined && { keep_alive: keepAlive }),
      ...(!release && options?.numCtx && { options: { num_ctx: options.numCtx } }),
    })
    if (result.done !== true) throw new Error(release ? 'ollama_release_failed' : 'ollama_load_failed')
  }

  async pull(progress: LocalDownload, signal: AbortSignal) {
    const response = await this.request('pull', signal, { model: progress.model, stream: true })
    if (!response.body) throw new Error('ollama_pull_failed')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const cancel = () => { void reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    // Each digest has independent counters. A repeated frame must never count the layer twice.
    const layers = new Map<string, { completed: number; total: number }>()
    const consume = (line: string) => {
      if (!line.trim()) return false
      const row: unknown = JSON.parse(line)
      if (!record(row) || row.error || !text(row.status)) throw new Error('ollama_pull_failed')
      if (row.status === 'success') return true
      if (count(row.total) && row.total > 0) {
        layers.set(text(row.digest), { completed: count(row.completed) ? row.completed : 0, total: row.total })
        progress.completed = 0
        progress.total = 0
        for (const item of layers.values()) {
          progress.completed += item.completed
          progress.total += item.total
        }
      }
      return false
    }
    let pending = ''
    try {
      for (;;) {
        signal.throwIfAborted()
        const { value, done } = await reader.read()
        signal.throwIfAborted()
        const lines = (pending + decoder.decode(value, { stream: !done })).split('\n')
        pending = done ? '' : lines.pop() ?? ''
        if (lines.some(consume)) return
        if (done) throw new Error('ollama_pull_failed')
      }
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
  }
}

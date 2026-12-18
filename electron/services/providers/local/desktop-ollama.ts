// SPDX-License-Identifier: MPL-2.0
import type {
  LocalDownload, LocalModelOptions, LocalRuntimeModel, LocalRuntimeRequest, LocalRuntimeSettings, LocalRuntimeSnapshot,
} from '@shared/contracts/localRuntime'
import { DesktopOllamaApi, joinInventory, modelKey, ollamaErrorCode } from './desktop-ollama-api'
import { DesktopOllamaProcess } from './desktop-ollama-process'
import { localOptionsFor, ollamaRoot } from './runtime-options'

type OnDownloaded = (name: string) => void | Promise<void>
interface DownloadJob { progress: LocalDownload; controller: AbortController }

function withoutRuntime(models: LocalRuntimeModel[]) {
  return models.map(({ loaded: _loaded, expiresAt: _expires, sizeVram: _vram, contextLength: _context, ...row }) => row)
}

/** A caller can stop waiting without cancelling the startup shared by other windows or turns. */
async function waitForReady(work: Promise<void>, signal?: AbortSignal) {
  if (!signal) return work
  signal.throwIfAborted()
  let abort: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([work, interrupted]) }
  finally { signal.removeEventListener('abort', abort!) }
}

class EndpointRuntime {
  readonly api: DesktopOllamaApi
  readonly server: DesktopOllamaProcess
  readonly lifetime = new AbortController()
  private readonly downloads = new Map<string, DownloadJob>()
  private readonly memoryOperations = new Set<string>()
  private readonly preloaded = new Set<string>()
  private connecting?: Promise<void>
  private connected = false
  private inventory: LocalRuntimeSnapshot = { status: 'unknown', owned: false, models: [] }
  private revision = 0

  constructor(root: string) {
    this.api = new DesktopOllamaApi(root)
    this.server = new DesktopOllamaProcess(this.api, () => this.disconnected('stopped'))
  }

  private get downloading() {
    return [...this.downloads.values()].some(job => job.progress.status === 'downloading')
  }
  get busy() { return this.server.busy || !!this.connecting || this.downloading || this.memoryOperations.size > 0 }

  snapshot(): LocalRuntimeSnapshot {
    return structuredClone({
      ...this.inventory, owned: this.server.owned,
      downloads: [...this.downloads.values()].map(job => job.progress),
    })
  }

  private disconnected(status: 'offline' | 'stopped', error?: string) {
    this.revision++
    this.connected = false
    this.preloaded.clear()
    this.inventory = { status, owned: false, models: withoutRuntime(this.inventory.models), ...(error && { error }) }
  }

  private async inspect(settings: LocalRuntimeSettings) {
    const revision = ++this.revision
    const { signal } = this.lifetime
    let version: string
    try { version = await this.api.version(signal) }
    catch (error) {
      if (this.revision !== revision || signal.aborted) return
      const code = ollamaErrorCode(error)
      const stopped = code === 'ollama_server_unavailable' && settings.startup !== 'connect' && !this.server.owned
      this.disconnected(stopped ? 'stopped' : 'offline', stopped ? undefined : code)
      return
    }
    const [tags, ps] = await Promise.allSettled([this.api.files(signal), this.api.running(signal)])
    if (this.revision !== revision || signal.aborted) return
    const files = tags.status === 'fulfilled' ? tags.value : withoutRuntime(this.inventory.models)
    const running = ps.status === 'fulfilled' ? ps.value : undefined
    const failure = tags.status === 'rejected' ? tags : ps.status === 'rejected' ? ps : undefined
    this.inventory = {
      status: 'online', owned: this.server.owned, version, models: joinInventory(files, running),
      ...(failure && { error: ollamaErrorCode(failure.reason) }),
    }
    return this.inventory
  }

  private async memory(name: string, options: LocalModelOptions | undefined, release: boolean) {
    const key = modelKey(name)
    if (this.memoryOperations.has(key)) throw new Error('ollama_busy')
    this.memoryOperations.add(key)
    const { signal } = this.lifetime
    try {
      if (await this.api.isCloud(name, signal)) throw new Error('ollama_cloud_model')
      await this.api.memory(name, options, release, signal)
    } finally {
      this.memoryOperations.delete(key)
    }
  }

  /** Preload once per connection, never as a side effect of a read, detect or release. */
  private async connect(settings: LocalRuntimeSettings) {
    const state = await this.inspect(settings)
    if (!state || state.error) return
    this.connected = true
    const desired = state.models.filter(row => {
      const options = localOptionsFor(settings, row.name)
      return !row.cloud && options?.preload && options.keepAlive !== 0
    })
    const keys = new Set(desired.map(row => modelKey(row.name)))
    for (const key of this.preloaded) if (!keys.has(key)) this.preloaded.delete(key)
    let changed = false
    let failure: string | undefined
    for (const row of desired) {
      const key = modelKey(row.name)
      if (this.preloaded.has(key) || this.memoryOperations.has(key)) continue
      this.preloaded.add(key)
      if (row.loaded) continue
      try {
        await this.memory(row.name, localOptionsFor(settings, row.name), false)
        changed = true
      } catch (error) {
        this.preloaded.delete(key)
        failure = ollamaErrorCode(error, 'ollama_load_failed')
      }
    }
    if (changed) await this.inspect(settings)
    if (failure && this.inventory.status === 'online') this.inventory.error = failure
  }

  private async refresh(settings: LocalRuntimeSettings) {
    if (!this.connecting) {
      this.connecting = this.connect(settings).finally(() => { this.connecting = undefined })
    }
    return this.connecting
  }

  async ready(settings: LocalRuntimeSettings, allowStart: boolean) {
    const owned = this.server.owned
    await this.server.ready(settings, allowStart, this.lifetime.signal)
    if (this.connecting) return this.connecting
    if (!owned && this.server.owned) {
      this.connected = false
      this.preloaded.clear()
    }
    if (!this.connected && Object.values(settings.models ?? {}).some(row => row.preload)) {
      await this.refresh(settings)
    }
  }

  private async download(job: DownloadJob, settings: LocalRuntimeSettings, done?: OnDownloaded) {
    const { progress, controller: { signal } } = job
    try {
      await this.api.pull(progress, signal)
      signal.throwIfAborted()
      await this.inspect(settings)
      signal.throwIfAborted()
      if (done) {
        try {
          // A concurrent refresh can supersede this inspection. Do not write an unconfirmed
          // alias to the selection list or let the callback guess the canonical tag.
          const matches = (item: LocalRuntimeModel) => modelKey(item.name) === modelKey(progress.model)
          const model = this.inventory.models.find(matches) ?? (await this.api.files(signal)).find(matches)
          if (!model) throw new Error('ollama_model_missing')
          signal.throwIfAborted()
          await done(model.name)
        }
        catch { progress.error = 'ollama_model_not_added' }
      }
      if (!signal.aborted) progress.status = 'completed'
    } catch (error) {
      if (signal.aborted) return
      progress.status = 'failed'
      progress.error = ollamaErrorCode(error, 'ollama_pull_failed')
    }
  }

  async execute(settings: LocalRuntimeSettings, request: LocalRuntimeRequest, done?: OnDownloaded) {
    switch (request.action) {
      case 'read': break
      case 'detect': await this.inspect(settings); break
      case 'refresh': await this.refresh(settings); break
      case 'start':
        if (settings.startup === 'connect') throw new Error('ollama_server_not_owned')
        await this.server.ready(settings, true, this.lifetime.signal)
        await this.refresh(settings)
        break
      case 'stop':
        if (this.downloading || this.memoryOperations.size || this.connecting) throw new Error('ollama_busy')
        await this.server.stop()
        break
      case 'load':
      case 'release': {
        const release = request.action === 'release'
        await this.memory(request.model, localOptionsFor(settings, request.model), release)
        const current = await this.inspect(settings)
        const row = current?.models.find(model => modelKey(model.name) === modelKey(request.model))
        if (current && !current.error && Boolean(row?.loaded) === release) {
          throw new Error(release ? 'ollama_release_failed' : 'ollama_load_failed')
        }
        break
      }
      case 'pull': {
        const key = modelKey(request.model)
        if (this.downloads.get(key)?.progress.status === 'downloading') break
        const job: DownloadJob = { progress: { model: request.model, status: 'downloading' }, controller: new AbortController() }
        this.downloads.set(key, job)
        void this.download(job, settings, done)
        break
      }
      case 'cancel': {
        const job = this.downloads.get(modelKey(request.model))
        if (job?.progress.status === 'downloading') {
          job.progress.status = 'cancelled'
          job.controller.abort()
        }
        break
      }
      default: throw new Error('ollama_action_invalid')
    }
    return this.snapshot()
  }

  dispose() {
    this.lifetime.abort()
    for (const job of this.downloads.values()) job.controller.abort()
    if (this.server.owned) void this.server.stop().catch(() => {})
  }
}

class DesktopOllama {
  private readonly endpoints = new Map<string, EndpointRuntime>()

  private endpoint(root: string, settings?: LocalRuntimeSettings) {
    if (settings && settings.engine !== 'ollama') throw new Error('ollama_local_endpoint_required')
    const key = ollamaRoot(root)
    let runtime = this.endpoints.get(key)
    if (!runtime) {
      runtime = new EndpointRuntime(key)
      this.endpoints.set(key, runtime)
    }
    return runtime
  }

  owns(root: string) { return !!this.endpoints.get(ollamaRoot(root))?.server.owned }
  busy(root: string) { return !!this.endpoints.get(ollamaRoot(root))?.busy }

  async isCloudModel(root: string, model: string, signal?: AbortSignal) {
    const runtime = this.endpoint(root)
    return runtime.api.isCloud(model, signal ? AbortSignal.any([runtime.lifetime.signal, signal]) : runtime.lifetime.signal)
  }

  async execute(root: string, settings: LocalRuntimeSettings, request: LocalRuntimeRequest, onDownloaded?: OnDownloaded) {
    return this.endpoint(root, settings).execute(settings, request, onDownloaded)
  }

  async startup(root: string, settings: LocalRuntimeSettings) {
    await this.endpoint(root, settings).ready(settings, settings.startup === 'app')
  }

  async ensureReady(root: string, settings: LocalRuntimeSettings, signal?: AbortSignal) {
    signal?.throwIfAborted()
    await waitForReady(this.endpoint(root, settings).ready(settings, settings.startup === 'on-demand'), signal)
  }

  dispose() {
    for (const runtime of this.endpoints.values()) runtime.dispose()
    this.endpoints.clear()
  }
}

export const desktopOllama = new DesktopOllama()

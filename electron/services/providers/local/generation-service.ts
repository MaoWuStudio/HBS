// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'node:child_process'
import { constants, promises as fs } from 'node:fs'
import { createConnection } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { LocalRuntimeSettings, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import { loadConfig } from '../../config/config-store'
import { materializeHbsTargetShellEnvironment } from '../../sandbox/shell-environment-policy'
import { disposeManagedModels, managedModel, managedModelBusy } from './managed-models'
import { generationProgram, localEndpoint } from './runtime-options'

// A transport probe needs neither an inference request nor a /models implementation.
// Keep localhost on loopback even if a custom resolver returns another address.
function listeningAt(host: string, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ECONNREFUSED' || code === 'EAFNOSUPPORT' || code === 'ENETUNREACH') resolve(false)
      else reject(new Error('local_generation_probe_failed'))
    })
  })
}

async function listening(endpoint: string) {
  const url = new URL(endpoint)
  const port = Number(url.port || (url.protocol === 'http:' ? 80 : 443))
  if (url.hostname === 'localhost') return await listeningAt('127.0.0.1', port) || listeningAt('::1', port)
  return listeningAt(url.hostname === '[::1]' ? '::1' : url.hostname, port)
}

function binding(provider: string, endpoint: string, allowDisabled = false) {
  const channel = loadConfig().providers[provider]
  if (!channel || channel.authType === 'oauth' || channel.protocolAdapterId || !allowDisabled && channel.modelPolicy?.disabled
    || channel.localRuntime?.engine !== 'generation' || localEndpoint(channel.baseUrl) !== endpoint) {
    throw new Error('local_endpoint_changed')
  }
  return channel.localRuntime
}

async function executable(file: string | undefined) {
  try {
    const real = generationProgram(await fs.realpath(generationProgram(file)))
    if ((await fs.stat(real)).isFile()) {
      await fs.access(real, constants.X_OK)
      return real
    }
  } catch { /* Report a stable desktop error without exposing native process diagnostics. */ }
  throw new Error('local_generation_program_invalid')
}

interface OwnedProcess {
  child: ChildProcess
  exited: Promise<void>
}

class GenerationService {
  private handle?: OwnedProcess
  private launching?: Promise<void>
  private stopping?: Promise<void>
  private closed = false
  private failed = false
  constructor(readonly provider: string, readonly endpoint: string) {}

  get busy() { return !!(this.handle || this.launching || this.stopping) }

  async snapshot(settings: LocalRuntimeSettings): Promise<LocalRuntimeSnapshot> {
    const online = !this.stopping && await listening(this.endpoint)
    return {
      owned: !!this.handle,
      status: online ? 'online' : this.handle ? 'unknown' : settings.startup === 'connect' ? 'offline' : 'stopped',
      ...(!online && this.failed && { error: 'local_generation_start_failed' }),
      models: Object.keys(settings.generationModels ?? {}).map(name => ({ name })),
    }
  }

  private async launch(settings: LocalRuntimeSettings) {
    if (await listening(this.endpoint)) return
    if (this.handle || this.closed) return
    const file = await executable(settings.executable)
    const current = binding(this.provider, this.endpoint)
    if (this.closed || current.executable !== settings.executable || current.startup !== settings.startup) {
      throw new Error('local_endpoint_changed')
    }
    const env = materializeHbsTargetShellEnvironment({
      policy: { inherit: 'all', exclude: ['HBS_*', 'ELECTRON_*', 'NODE_OPTIONS'] }, sourceEnvironment: process.env,
    })
    if (env.status !== 'materialized') throw new Error('local_generation_start_failed')
    this.failed = false
    const child = spawn(file, [], { cwd: path.dirname(file), env: env.environment, shell: false, stdio: 'ignore', windowsHide: true })
    const exited = new Promise<void>(resolve => {
      const done = () => {
        if (this.handle?.child === child) {
          this.handle = undefined
          this.failed = !this.stopping && !this.closed
        }
        resolve()
      }
      child.once('exit', done)
      child.on('error', () => { if (child.pid === undefined) done() })
    })
    this.handle = { child, exited }
  }

  // Do not hold the settings dialog or a shared launch hostage to an individual tool call.
  // A manually started child can still be stopped while waiting for it to open its port.
  async start(settings: LocalRuntimeSettings) {
    if (settings.startup === 'connect') throw new Error('local_generation_not_owned')
    if (this.stopping || this.closed) throw new Error('local_generation_busy')
    if (!this.launching) this.launching = this.launch(settings).finally(() => { this.launching = undefined })
    await this.launching
  }

  async ready(settings: LocalRuntimeSettings, signal: AbortSignal, onStarting?: () => void) {
    signal.throwIfAborted()
    const previous = this.handle
    if (settings.startup === 'on-demand') await this.start(settings)
    else if (this.launching) await this.launching
    else if (!this.handle) return // Connection-only and manual modes never implicitly launch.
    // A successful probe on a warm process must not flash a startup indicator.
    let notified = false
    const starting = () => {
      if (!notified && !signal.aborted) onStarting?.()
      notified = true
    }
    if (this.handle && this.handle !== previous) starting()
    while (!this.closed && !this.stopping) {
      signal.throwIfAborted()
      if (await listening(this.endpoint)) return
      if (!this.handle) break
      starting()
      await sleep(150, undefined, { signal })
    }
    throw new Error('local_generation_start_failed')
  }

  async stop() {
    if (this.stopping) return this.stopping
    const handle = this.handle
    if (!handle) throw new Error('local_generation_not_owned')
    this.stopping = handle.exited.finally(() => { this.stopping = undefined })
    if (!handle.child.kill()) {
      this.stopping = undefined
      throw new Error('local_generation_stop_failed')
    }
    return this.stopping
  }

  dispose() {
    this.closed = true
    if (this.handle) void this.stop().catch(() => {})
  }
}

const runtimes = new Map<string, GenerationService>()

function runtime(provider: string, endpoint: string) {
  const prior = runtimes.get(provider)
  if (prior?.endpoint === endpoint) return prior
  if (prior?.busy) throw new Error('local_generation_busy')
  const next = new GenerationService(provider, endpoint)
  runtimes.set(provider, next)
  return next
}

export function generationBusy(provider: string) { return managedModelBusy(provider) || runtimes.get(provider)?.busy === true }

export async function controlGenerationService(provider: string, baseUrl: string, action: 'start' | 'stop' | 'refresh' | 'read') {
  const endpoint = localEndpoint(baseUrl)
  const settings = binding(provider, endpoint, action === 'stop')
  const service = runtime(provider, endpoint)
  if (action === 'start') await service.start(settings)
  if (action === 'stop') await service.stop()
  const snapshot = await service.snapshot(settings)
  binding(provider, endpoint, action === 'stop')
  return snapshot
}

export async function ensureGenerationService(provider: string, signal: AbortSignal, expectedBaseUrl: unknown,
  onStarting?: () => void) {
  const endpoint = localEndpoint(expectedBaseUrl ?? loadConfig().providers[provider]?.baseUrl)
  const settings = binding(provider, endpoint)
  await runtime(provider, endpoint).ready(settings, signal, onStarting)
  signal.throwIfAborted()
  binding(provider, endpoint)
}

export async function requestManagedGeneration(provider: string, expectedBaseUrl: unknown, expected: LocalRuntimeSettings,
  input: object, signal: AbortSignal) {
  const settings = binding(provider, localEndpoint(expectedBaseUrl))
  const packageId = expected.managedPackage
  if (!packageId || settings.managedPackage !== packageId || settings.packageSource !== expected.packageSource
    || settings.startup !== 'on-demand' || settings.generationProtocol !== expected.generationProtocol) throw new Error('local_endpoint_changed')
  const runtime = managedModel(packageId, settings)
  if (!('model' in input) || input.model !== runtime.recipe.model || !settings.generationModels?.[runtime.recipe.model]?.enabled) {
    throw new Error('local_endpoint_changed')
  }
  return runtime.request(provider, settings, input, signal, () => {
    const current = binding(provider, localEndpoint(expectedBaseUrl))
    if (current.managedPackage !== packageId || current.packageSource !== settings.packageSource
      || !current.generationModels?.[runtime.recipe.model]?.enabled) throw new Error('local_endpoint_changed')
  })
}

export function disposeGenerationServices() {
  disposeManagedModels()
  for (const service of runtimes.values()) service.dispose()
  runtimes.clear()
}

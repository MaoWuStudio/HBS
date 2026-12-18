// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'node:child_process'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import { materializeHbsTargetShellEnvironment } from '../../sandbox/shell-environment-policy'
import { type DesktopOllamaApi, ollamaErrorCode } from './desktop-ollama-api'

const windows = process.platform === 'win32'
const executable = windows ? 'ollama.exe' : 'ollama'
const absoluteLocalPath = (file: string) => windows ? /^[a-z]:[\\/]/iu.test(file) : path.isAbsolute(file)
const namedOllama = (file: string) => (windows ? path.basename(file).toLowerCase() : path.basename(file)) === executable

async function resolveOllamaExecutable(preferred?: string) {
  if (preferred && (!absoluteLocalPath(preferred) || !namedOllama(preferred))) throw new Error('ollama_executable_invalid')
  const defaults = windows ? (process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama')] : [])
    : process.platform === 'darwin' ? ['/Applications/Ollama.app/Contents/Resources', '/usr/local/bin', '/opt/homebrew/bin']
      : ['/usr/local/bin', '/usr/bin']
  const directories = [...(process.env.PATH ?? '').split(path.delimiter), ...defaults]
  const paths = preferred ? [preferred] : directories.filter(absoluteLocalPath).map(dir => path.join(dir, executable))
  for (const file of paths) {
    try {
      const real = await fs.realpath(file)
      if (!absoluteLocalPath(real) || !namedOllama(real) || !(await fs.stat(real)).isFile()) continue
      await fs.access(real, constants.X_OK)
      return real
    } catch { /* Keep checking installation paths without invoking a shell or searching the workspace. */ }
  }
  throw new Error(preferred ? 'ollama_executable_invalid' : 'ollama_executable_not_found')
}

function serverEnvironment(url: URL, directory?: string) {
  if (url.protocol !== 'http:') throw new Error('ollama_local_endpoint_required')
  if (directory && !absoluteLocalPath(directory)) throw new Error('ollama_model_directory_invalid')
  // Preserve GPU, installation and proxy settings but do not pass host credentials to the service.
  const resolved = materializeHbsTargetShellEnvironment({
    policy: { inherit: 'all', exclude: ['HBS_*', 'ELECTRON_*', 'NODE_OPTIONS', 'OLLAMA_HOST', ...(directory ? ['OLLAMA_MODELS'] : [])] },
    sourceEnvironment: process.env,
  })
  if (resolved.status !== 'materialized') throw new Error('ollama_start_failed')
  return {
    ...resolved.environment,
    OLLAMA_HOST: url.hostname + ':' + (url.port || '80'),
    ...(directory && { OLLAMA_MODELS: directory }),
  }
}

interface ServiceHandle {
  child: ChildProcess
  untilExit: AbortController
  exited: Promise<void>
}

/** Trusted desktop service only. The agent tool keeps its existing per-session command authority. */
export class DesktopOllamaProcess {
  private handle?: ServiceHandle
  private starting?: Promise<void>
  private stopping?: Promise<void>

  constructor(private readonly api: DesktopOllamaApi, private readonly onExit: () => void) {}

  get owned() { return !!this.handle }
  get busy() { return !!(this.starting || this.stopping) }

  async ready(settings: LocalRuntimeSettings, allowStart: boolean, signal: AbortSignal) {
    if (this.stopping) throw new Error('ollama_busy')
    if (this.starting) return this.starting
    if (!allowStart) return
    this.starting = this.launch(settings, signal).finally(() => { this.starting = undefined })
    return this.starting
  }

  private async launch(settings: LocalRuntimeSettings, signal: AbortSignal) {
    try {
      await this.api.version(signal)
      return // Never adopt an already running daemon, regardless of configured launch policy.
    } catch (error) {
      if (ollamaErrorCode(error) !== 'ollama_server_unavailable' || this.handle) throw error
    }
    const env = serverEnvironment(new URL(this.api.root), settings.modelDirectory)
    const file = await resolveOllamaExecutable(settings.executable)
    signal.throwIfAborted()
    const child = spawn(file, ['serve'], { cwd: path.dirname(file), shell: false, stdio: 'ignore', windowsHide: true, env })
    const untilExit = new AbortController()
    const exited = new Promise<void>(resolve => {
      const done = () => {
        if (this.handle?.child !== child) return
        this.handle = undefined
        untilExit.abort(new Error('ollama_start_failed'))
        this.onExit()
        resolve()
      }
      child.once('exit', done)
      child.on('error', () => { if (child.pid === undefined) done() })
    })
    this.handle = { child, exited, untilExit }
    const startup = AbortSignal.any([signal, untilExit.signal])
    while (this.handle?.child === child) {
      try {
        await this.api.version(startup)
        startup.throwIfAborted()
        return
      } catch (error) {
        startup.throwIfAborted()
        if (ollamaErrorCode(error) !== 'ollama_server_unavailable') throw error
        await sleep(150, undefined, { signal: startup }).catch(() => startup.throwIfAborted())
      }
    }
    throw new Error('ollama_start_failed')
  }

  async stop() {
    if (this.stopping) return this.stopping
    const handle = this.handle
    if (!handle) throw new Error('ollama_server_not_owned')
    // Never discover or kill by PID, port, or executable name.
    if (!handle.child.kill()) throw new Error('ollama_stop_failed')
    this.stopping = handle.exited.finally(() => { this.stopping = undefined })
    return this.stopping
  }
}

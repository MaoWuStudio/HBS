// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { randomBytes, randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { type Readable, Writable } from 'stream'

import {
  createRuntimeCommandBrokerClient,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  type RuntimeCommandBrokerAttachment,
  type RuntimeCommandBrokerClient,
  type RuntimeCommandBrokerTerminalFact,
} from '../runtime-command/runtime-command-broker-client'
import type { HostMcpEntryArtifactIdentity } from './mcp-process-definition-authority'

const MCP_BROKER_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
const MCP_BROKER_STDIN_CHUNK_BYTES = 16 * 1024
const MCP_TREE_TERMINATION_TIMEOUT_MS = 3_000
const MCP_TREE_TERMINATION_FALLBACK_TIMEOUT_MS = 1_500

export interface McpStdioProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly pid?: number
  readonly killed: boolean
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly on: EventEmitter['on']
  readonly once: EventEmitter['once']
  readonly off: EventEmitter['off']
  kill(signal?: number | NodeJS.Signals): boolean
}

export interface HostMcpContainedProcessLaunchInput {
  executablePath: string
  argv: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  /** Exact Main-materialized PATH already bound into env + definition digest. */
  controlledPath?: string
  /** Per-server target-start budget; broker bootstrap has its own fixed admission budget. */
  startupTimeoutMs: number
  /** Main-bound interpreter inputs; native pins these independently of command authority. */
  entryArtifactIdentities: readonly HostMcpEntryArtifactIdentity[]
  signal?: AbortSignal
}

export interface HostMcpProcessContainmentDependencies {
  platform?: NodeJS.Platform
  brokerClient?: RuntimeCommandBrokerClient
  spawnProcess?: typeof spawn
}

interface McpProcessTreeContainment {
  requestTermination(): void
  terminateAndWait(timeoutMs?: number): Promise<void>
}

const processTreeContainments = new WeakMap<object, McpProcessTreeContainment>()

function asError(value: unknown) {
  return value instanceof Error ? value : new Error(String(value))
}

function typedContainmentUnavailable() {
  return new Error('mcp_process_tree_containment_unavailable')
}

function terminalFactConfirmed(fact: RuntimeCommandBrokerTerminalFact) {
  return fact.finalStateKnown === true
    && fact.targetProcessSpawnState !== 'unknown'
    && (!('type' in fact) || fact.type === 'terminal')
}

function terminalExitCode(fact: RuntimeCommandBrokerTerminalFact) {
  return typeof fact.exitCode === 'number' ? fact.exitCode : null
}

function terminalSignal(fact: RuntimeCommandBrokerTerminalFact): NodeJS.Signals | null {
  return typeof fact.signal === 'string' ? fact.signal as NodeJS.Signals : null
}

async function waitForBrokerTargetStart(
  attachment: RuntimeCommandBrokerAttachment,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  if (attachment.targetProcessSpawnState === 'started') return
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stopSpawn()
      stopTerminal()
      stopError()
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const stopSpawn = attachment.on('spawn_observed', () => finish())
    const stopTerminal = attachment.on('terminal', () => finish(typedContainmentUnavailable()))
    const stopError = attachment.on('error', () => finish(typedContainmentUnavailable()))
    const onAbort = () => finish(new Error('MCP request aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(typedContainmentUnavailable()), timeoutMs)
    timer.unref?.()
    if (signal?.aborted) onAbort()
  })
}

async function awaitMcpLaunchAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) throw new Error('MCP request aborted')
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (result: { value: T } | { error: unknown }) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if ('error' in result) reject(result.error)
      else resolve(result.value)
    }
    const onAbort = () => finish({ error: new Error('MCP request aborted') })
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => finish({ value }),
      (error: unknown) => finish({ error }),
    )
  })
}

function resolveBrokerBootstrapDeadlineAtMs(brokerStartedAtMs: number) {
  return brokerStartedAtMs + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS
}

export const __mcpProcessContainmentTestHooks = Object.freeze({
  resolveBrokerBootstrapDeadlineAtMs,
  waitForBrokerTargetStart,
})

class BrokerMcpStdin extends Writable {
  constructor(private readonly attachment: RuntimeCommandBrokerAttachment) {
    super()
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    const bytes = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding)
    void this.writeChunks(bytes).then(
      () => callback(),
      (error: unknown) => callback(asError(error)),
    )
  }

  override _final(callback: (error?: Error | null) => void) {
    void this.attachment.closeStdin().then(() => callback(), error => callback(asError(error)))
  }

  private async writeChunks(bytes: Buffer) {
    for (let offset = 0; offset < bytes.length; offset += MCP_BROKER_STDIN_CHUNK_BYTES) {
      await this.attachment.writeStdin(bytes.subarray(
        offset,
        Math.min(bytes.length, offset + MCP_BROKER_STDIN_CHUNK_BYTES),
      ))
    }
  }
}

class WindowsBrokerMcpProcess extends EventEmitter implements McpStdioProcess, McpProcessTreeContainment {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  private terminalFact?: RuntimeCommandBrokerTerminalFact
  private readonly terminalPromise: Promise<RuntimeCommandBrokerTerminalFact>
  private resolveTerminal!: (fact: RuntimeCommandBrokerTerminalFact) => void
  private terminationPromise?: Promise<void>

  constructor(private readonly attachment: RuntimeCommandBrokerAttachment) {
    super()
    this.on('error', () => undefined)
    this.stdin = new BrokerMcpStdin(attachment)
    this.stdout = attachment.stdout
    this.stderr = attachment.stderr
    this.terminalPromise = new Promise((resolve) => {
      this.resolveTerminal = resolve
    })
    this.stdin.on('error', (error) => {
      if (this.terminalFact || this.terminationPromise) return
      this.emit('error', asError(error))
    })
    attachment.on('error', (error) => this.emit('error', asError(error)))
    attachment.on('terminal', (value) => this.observeTerminal(value as RuntimeCommandBrokerTerminalFact))
  }

  kill(): boolean {
    this.killed = true
    this.requestTermination()
    return true
  }

  requestTermination() {
    void this.terminateAndWait().catch((error: unknown) => {
      this.emit('error', asError(error))
    })
  }

  terminateAndWait(timeoutMs = MCP_TREE_TERMINATION_TIMEOUT_MS): Promise<void> {
    if (!this.terminationPromise) {
      this.terminationPromise = this.performTermination(timeoutMs)
    }
    return this.terminationPromise
  }

  private observeTerminal(fact: RuntimeCommandBrokerTerminalFact) {
    if (this.terminalFact) return
    this.terminalFact = fact
    this.exitCode = terminalExitCode(fact)
    this.signalCode = terminalSignal(fact)
    this.resolveTerminal(fact)
    queueMicrotask(() => {
      this.emit('exit', this.exitCode, this.signalCode)
      this.emit('close', this.exitCode, this.signalCode)
    })
  }

  private async performTermination(timeoutMs: number) {
    if (!this.terminalFact) {
      try {
        await this.attachment.terminate({
          reasonCode: 'mcp_one_shot_completed',
          force: true,
        })
      } catch {
        // Losing the foreground-owner lifeline is a broker-owned Job
        // termination trigger. It remains valid even after the root process
        // has already exited because the broker retains the Job handle.
        this.attachment.shutdownOwner()
      }
    }

    let fact = this.terminalFact ?? await waitForPromise(
      this.terminalPromise,
      timeoutMs,
    )
    if (!fact) {
      this.attachment.shutdownOwner()
      fact = this.terminalFact ?? await waitForPromise(
        this.terminalPromise,
        MCP_TREE_TERMINATION_FALLBACK_TIMEOUT_MS,
      )
    }
    if (!fact || !terminalFactConfirmed(fact)) {
      throw new Error('mcp_process_tree_termination_unconfirmed')
    }
    // Terminal receipt is known; release the broker channel and its pinned handles too.
    this.attachment.shutdownOwner()
  }
}

class PosixProcessGroupContainment implements McpProcessTreeContainment {
  private terminationPromise?: Promise<void>

  constructor(
    private readonly proc: ChildProcessWithoutNullStreams,
    private readonly processGroupId: number,
  ) {}

  requestTermination() {
    void this.terminateAndWait().catch(() => undefined)
  }

  terminateAndWait(timeoutMs = MCP_TREE_TERMINATION_TIMEOUT_MS): Promise<void> {
    if (!this.terminationPromise) this.terminationPromise = this.performTermination(timeoutMs)
    return this.terminationPromise
  }

  private async performTermination(timeoutMs: number) {
    signalProcessGroup(this.processGroupId, 'SIGTERM')
    const gracefulDeadline = Date.now() + Math.min(250, timeoutMs)
    while (Date.now() < gracefulDeadline && processGroupAlive(this.processGroupId)) {
      await delay(10)
    }
    if (processGroupAlive(this.processGroupId)) signalProcessGroup(this.processGroupId, 'SIGKILL')
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && processGroupAlive(this.processGroupId)) {
      await delay(10)
    }
    if (processGroupAlive(this.processGroupId)) {
      throw new Error('mcp_process_tree_termination_unconfirmed')
    }
    if (!this.proc.killed) {
      try { this.proc.kill() } catch { /* the process group is already gone */ }
    }
  }
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals) {
  try { process.kill(-processGroupId, signal) } catch { /* already terminated */ }
}

function processGroupAlive(processGroupId: number) {
  try {
    process.kill(-processGroupId, 0)
    return true
  } catch {
    return false
  }
}

function delay(timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
}

async function waitForPromise<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return await new Promise<T | undefined>((resolve) => {
    let settled = false
    const finish = (value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(), Math.max(1, timeoutMs))
    timer.unref?.()
    void promise.then((value) => finish(value), () => finish())
  })
}

async function launchWindowsBrokerProcess(
  input: HostMcpContainedProcessLaunchInput,
  brokerClient: RuntimeCommandBrokerClient,
): Promise<McpStdioProcess> {
  let attachment: RuntimeCommandBrokerAttachment | undefined
  try {
    if (input.signal?.aborted) throw new Error('MCP request aborted')
    const brokerStartedAtMs = Date.now()
    const startPromise = brokerClient.start({
      lifetime: 'host_owned',
      commandId: `runtime-command-mcp-${randomUUID()}`,
      executionId: `runtime-execution-${randomUUID()}`,
      leaseToken: randomBytes(32).toString('base64'),
      leaseEpoch: 1,
      executablePath: input.executablePath,
      targetExecutablePath: input.executablePath,
      argv: input.argv,
      cwd: input.cwd,
      env: { ...input.env },
      // MCP is a bidirectional stream. Command runners otherwise default to closed stdin.
      terminalSession: { type: 'pipes', stdinOpen: true },
      foregroundTimeoutMs: 0,
      backgroundLeaseMs: 0,
      hardSafetyTimeoutMs: 0,
      // This deadline governs only broker bootstrap/admission. The target
      // process receives the full per-server startup budget independently
      // below, and MCP initialize receives a fresh budget in the lifecycle.
      deadlineAtMs: resolveBrokerBootstrapDeadlineAtMs(brokerStartedAtMs),
      maxOutputBytes: MCP_BROKER_MAX_OUTPUT_BYTES,
    })
    if (input.signal) {
      const signal = input.signal
      void startPromise.then((lateAttachment) => {
        if (signal.aborted && attachment !== lateAttachment) lateAttachment.shutdownOwner()
      }, () => undefined)
    }
    attachment = await awaitMcpLaunchAbortable(startPromise, input.signal)
    await waitForBrokerTargetStart(attachment, input.startupTimeoutMs, input.signal)
    const proc = new WindowsBrokerMcpProcess(attachment)
    processTreeContainments.set(proc, proc)
    return proc
  } catch {
    attachment?.shutdownOwner()
    brokerClient.shutdownOwner()
    throw typedContainmentUnavailable()
  }
}

function launchPosixProcessGroup(
  input: HostMcpContainedProcessLaunchInput,
  spawnProcess: typeof spawn,
): McpStdioProcess {
  if (input.signal?.aborted) throw new Error('MCP request aborted')
  const proc = spawnProcess(input.executablePath, [...input.argv], {
    cwd: input.cwd,
    env: { ...input.env },
    shell: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams
  if (typeof proc.pid !== 'number' || proc.pid <= 0) {
    try { proc.kill() } catch { /* no process identity was established */ }
    throw typedContainmentUnavailable()
  }
  processTreeContainments.set(proc, new PosixProcessGroupContainment(proc, proc.pid))
  return proc
}

/**
 * Launches one MCP stdio process under a Host-owned process-tree lifetime.
 * Windows never falls back to a raw child_process spawn: the verified Runtime
 * Command Broker owns a kill-on-close Job and fails closed when unavailable.
 */
export async function launchHostMcpContainedProcess(
  input: HostMcpContainedProcessLaunchInput,
  dependencies: HostMcpProcessContainmentDependencies = {},
): Promise<McpStdioProcess> {
  const platform = dependencies.platform ?? process.platform
  if (platform === 'win32') {
    return await launchWindowsBrokerProcess(
      input,
      dependencies.brokerClient ?? createRuntimeCommandBrokerClient(),
    )
  }
  return launchPosixProcessGroup(input, dependencies.spawnProcess ?? spawn)
}

export function requestHostMcpProcessTreeTermination(proc: McpStdioProcess) {
  const containment = processTreeContainments.get(proc)
  if (!containment) return false
  containment.requestTermination()
  return true
}

export async function terminateHostMcpProcessTreeAndWait(
  proc: McpStdioProcess,
  timeoutMs = MCP_TREE_TERMINATION_TIMEOUT_MS,
) {
  const containment = processTreeContainments.get(proc)
  if (!containment) throw typedContainmentUnavailable()
  await containment.terminateAndWait(timeoutMs)
}

export function hasHostMcpProcessTreeContainment(proc: McpStdioProcess) {
  return processTreeContainments.has(proc)
}

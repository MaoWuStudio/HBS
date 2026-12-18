// SPDX-License-Identifier: MPL-2.0
import type { Readable } from 'node:stream'

import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import type { RuntimeCommandBackgroundedReceipt } from '@shared/commands/runtimeCommandExecutionIdentity'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import { RuntimeCommandTerminalTextSanitizer } from '@shared/commands/runtimeCommandTerminalText'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
  mergeRuntimeOutputDecodingSummaries,
} from './runtime-locale-guard-port'
import type {
  RuntimeOutputDecodingSummary,
} from '@shared/runtime/runtimeLocaleGuard'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import type { RuntimeCommandTerminalSession } from './runtime-command-terminal-session'

export type SandboxCommandTerminationReason =
  | 'timeout'
  | 'aborted'
  | 'cancelled'
  | 'output_limit'
  | 'host_shutdown'

export interface SandboxCommandTerminal {
  exitCode: number | null
  signal?: string | null
  /** Authenticated native terminal truth; omitted only by alternate/test launchers. */
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  targetProcessFinalStateKnown?: boolean
  reasonCode?: string
  factErrorCode?: string
}

export interface SandboxCommandProcessHandle {
  /** Native Job identity; required by the Provider-neutral Windows launcher. */
  readonly commandId?: string
  readonly executionId?: string
  readonly pid?: number
  readonly stdout?: Readable | null
  readonly stderr?: Readable | null
  /** The process owner can observe exit before output delivery completes. */
  readonly terminalObserved?: boolean
  readonly completion: Promise<Readonly<SandboxCommandTerminal>>
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminalSession?: RuntimeCommandTerminalSession
  /** Native-authenticated target-start foreground deadline. */
  readonly foregroundDeadlineAtMs?: number
  /** Native-authenticated immutable Host safety deadline. */
  readonly hardSafetyDeadlineAtMs?: number
  /** Current native-authenticated background ownership lease deadline. */
  readonly backgroundLeaseDeadlineAtMs?: number
  /**
   * Some native launchers enforce their own deadline. They must say so
   * explicitly; extending only the JavaScript timer would otherwise claim a
   * lease that the native owner never accepted.
   */
  readonly timeoutAuthority?: 'supervisor' | 'backend'
  killTree(reason: SandboxCommandTerminationReason): Promise<void>
  extendTimeout?(deadlineAtMs: number): Promise<void>
  /**
   * Appends the Host-owned durable lifecycle fact that authorizes one broker
   * foreground-to-background handoff. An unsigned task manifest is never an
   * acceptable substitute for this receipt.
   */
  prepareBackgroundHandoffReceipt?(): Promise<RuntimeCommandBackgroundedReceipt>
  handoff?(receipt: RuntimeCommandBackgroundedReceipt): Promise<void>
  /** Renews only the native background ownership lease; it cannot move a hard deadline. */
  renewBackgroundLease?(): Promise<void>
  writeStdin?(data: string | Uint8Array): Promise<void>
  closeStdin?(): Promise<void>
  resizeTerminal?(input: Readonly<{ columns: number; rows: number }>): Promise<void>
}

export interface SandboxCommandLauncher {
  launch(
    input: Readonly<ShellCommandInput>,
    context?: Readonly<{ taskId?: string }>,
  ): Promise<SandboxCommandProcessHandle>
}

export interface SandboxCommandSupervisorOptions {
  readonly launcher: SandboxCommandLauncher
  /** @deprecated Output is drained continuously and bounded only in retained memory/file views. */
  readonly maxOutputBytes?: number
  readonly maxMemoryBytes?: number
}

export interface SandboxCommandRunOptions {
  readonly signal?: AbortSignal
  /** Host-generated TaskOutput id; never Provider/model input. */
  readonly taskId?: string
  /** Returning a promise applies backpressure to both output streams. */
  readonly onOutput?: (event: Readonly<SandboxCommandOutputEvent>) => void | Promise<void>
  /**
   * The task manager owns model/foreground timers for ShellCommand lifecycle
   * transitions. Other supervisor callers retain the historical input timeout.
   */
  readonly lifecycleAuthority?: 'supervisor' | 'task_manager'
}

export interface SandboxCommandOutputEvent {
  readonly stream: 'stdout' | 'stderr'
  readonly offset: number
  readonly endOffset: number
  readonly bytes: Buffer
}

export interface SandboxCommandExecution {
  readonly commandId?: string
  readonly executionId?: string
  readonly pid?: number
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminalSession?: RuntimeCommandTerminalSession
  readonly foregroundDeadlineAtMs?: number
  readonly hardSafetyDeadlineAtMs?: number
  readonly backgroundLeaseDeadlineAtMs?: number
  readonly timeoutAuthority?: 'supervisor' | 'backend'
  readonly completion: Promise<Readonly<SandboxCommandResult>>
  status(): 'running' | 'draining' | 'completed' | 'killed' | 'orphaned_unconfirmed'
  timeoutMs(): number | undefined
  extendTimeout(input?: Readonly<{
    additionalTimeoutMs?: number
    timeoutMs?: number
  }>): Promise<number>
  prepareBackgroundHandoffReceipt(): Promise<RuntimeCommandBackgroundedReceipt>
  handoff(receipt: RuntimeCommandBackgroundedReceipt): Promise<void>
  renewBackgroundLease(): Promise<void>
  cancel(reason?: SandboxCommandTerminationReason): Promise<void>
  writeStdin(data: string | Uint8Array): Promise<void>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
}

export interface SandboxCommandResult {
  readonly status: 'completed' | 'killed' | 'orphaned_unconfirmed'
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly combinedOutput: string
  /** Exact raw stdout/stderr bytes observed before any text decoding. */
  readonly producedOutputBytes: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly combinedOutputTruncated: boolean
  readonly outputTruncated: boolean
  readonly outputEncoding: RuntimeOutputDecodingSummary
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly targetProcessFinalStateKnown: boolean
  readonly reasonCode?: string
  readonly factErrorCode?: string
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminationReason?: SandboxCommandTerminationReason
}

const DEFAULT_MAX_MEMORY_BYTES = 256 * 1024
const DEFAULT_TIMEOUT_EXTENSION_MS = 60_000

interface TailBlock {
  bytes: Buffer
  next?: TailBlock
}

class BoundedByteTail {
  private first?: TailBlock
  private last?: TailBlock
  private length = 0
  truncated = false

  constructor(private readonly limit: number) {}

  append(bytes: Buffer) {
    if (bytes.length === 0) return
    if (bytes.length >= this.limit) {
      this.truncated ||= this.length + bytes.length > this.limit
      this.length = this.limit
      this.first = this.last = this.limit === 0 ? undefined : {
        bytes: bytes.length === this.limit ? bytes : Buffer.from(bytes.subarray(-this.limit)),
      }
      return
    }
    const block: TailBlock = { bytes }
    if (this.last) this.last.next = block
    else this.first = block
    this.last = block
    this.length += bytes.length
    while (this.length > this.limit && this.first) {
      this.truncated = true
      const drop = Math.min(this.length - this.limit, this.first.bytes.length)
      this.length -= drop
      if (drop === this.first.bytes.length) this.first = this.first.next
      else this.first.bytes = this.first.bytes.subarray(drop)
    }
  }

  toString() {
    const chunks: Buffer[] = []
    for (let block = this.first; block; block = block.next) chunks.push(block.bytes)
    return Buffer.concat(chunks, this.length).toString('utf8')
  }
}

function positiveInteger(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('sandbox_command_supervisor_invalid_limit')
  }
  return Math.floor(value)
}

function outputBytes(chunk: unknown) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk)
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  return Buffer.from(String(chunk ?? ''))
}

function backendTerminationReason(
  signal: string | null | undefined,
): SandboxCommandTerminationReason | undefined {
  switch (signal) {
    case 'timeout':
    case 'aborted':
    case 'cancelled':
    case 'output_limit':
    case 'host_shutdown':
      return signal
    default:
      return undefined
  }
}

function normalizeSandboxCommandTargetProcessState(
  terminal: Readonly<SandboxCommandTerminal>,
): Readonly<{
  spawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
}> {
  const spawnState = terminal.targetProcessSpawnState
  const finalStateKnown = terminal.targetProcessFinalStateKnown
  if (spawnState === undefined && finalStateKnown === undefined) {
    return Object.freeze({ spawnState: 'started', finalStateKnown: true })
  }
  if (
    (spawnState === 'not_started' && finalStateKnown === true)
    || (spawnState === 'unknown' && finalStateKnown === false)
    || (spawnState === 'started' && typeof finalStateKnown === 'boolean')
  ) return Object.freeze({ spawnState, finalStateKnown })
  return Object.freeze({ spawnState: 'unknown', finalStateKnown: false })
}

/**
 * Supervises a process handle that was already created by a Sandbox launcher.
 * This module intentionally has no child_process import and no unrestricted
 * fallback: launch failure is surfaced to the caller.
 */
export class SandboxCommandSupervisor {
  private readonly launcher: SandboxCommandLauncher
  private readonly maxMemoryBytes: number

  constructor(options: Readonly<SandboxCommandSupervisorOptions>) {
    this.launcher = options.launcher
    this.maxMemoryBytes = positiveInteger(options.maxMemoryBytes, DEFAULT_MAX_MEMORY_BYTES)
  }

  async run(
    input: Readonly<ShellCommandInput>,
    options: Readonly<SandboxCommandRunOptions> = {},
  ): Promise<Readonly<SandboxCommandResult>> {
    const execution = await this.start(input, options)
    return await execution.completion
  }

  async start(
    input: Readonly<ShellCommandInput>,
    options: Readonly<SandboxCommandRunOptions> = {},
  ): Promise<SandboxCommandExecution> {
    if (options.signal?.aborted) throw new Error('sandbox_command_aborted_before_launch')

    const handle = await this.launcher.launch(input, options.taskId ? { taskId: options.taskId } : undefined)
    const stdoutTail = new BoundedByteTail(this.maxMemoryBytes)
    const stderrTail = new BoundedByteTail(this.maxMemoryBytes)
    const combinedTail = new BoundedByteTail(this.maxMemoryBytes)
    const localeGuard = createRuntimeProcessLocaleGuard({
      platform: process.platform,
      shellKind: 'unknown',
      applyUtf8EnvironmentOverrides: false,
    }).snapshot
    const stdoutDecoder = createRuntimeOutputDecoder(localeGuard)
    const stderrDecoder = createRuntimeOutputDecoder(localeGuard)
    const stdoutTerminalTextSanitizer = new RuntimeCommandTerminalTextSanitizer()
    const stderrTerminalTextSanitizer = new RuntimeCommandTerminalTextSanitizer()
    let producedOutputBytes = 0
    let terminationReason: SandboxCommandTerminationReason | undefined
    let terminationPromise: Promise<void> | undefined
    let backgroundReceiptPromise: Promise<RuntimeCommandBackgroundedReceipt> | undefined
    let handoffPromise: Promise<void> | undefined
    let status: ReturnType<SandboxCommandExecution['status']> = 'running'
    const currentStatus = () => status === 'running' && handle.terminalObserved ? 'draining' : status
    const startedAtMs = Date.now()

    const requestTermination = (reason: SandboxCommandTerminationReason) => {
      if (currentStatus() !== 'running') return Promise.resolve()
      if (!terminationReason) terminationReason = reason
      if (!terminationPromise) {
        terminationPromise = Promise.resolve(handle.killTree(terminationReason))
      }
      return terminationPromise
    }

    let pendingOutput = Promise.resolve()
    let outputFailure: unknown
    const capture = (
      stream: SandboxCommandOutputEvent['stream'],
      target: BoundedByteTail,
      chunk: unknown,
    ) => {
      const bytes = outputBytes(chunk)
      const offset = producedOutputBytes
      producedOutputBytes += bytes.length
      const decoder = stream === 'stdout' ? stdoutDecoder : stderrDecoder
      const terminalTextSanitizer = stream === 'stdout'
        ? stdoutTerminalTextSanitizer
        : stderrTerminalTextSanitizer
      const projectedBytes = Buffer.from(
        terminalTextSanitizer.append(decoder.decode(bytes)),
        'utf8',
      )
      target.append(projectedBytes)
      combinedTail.append(projectedBytes)
      const delivery = options.onOutput?.(Object.freeze({
        stream,
        offset,
        endOffset: producedOutputBytes,
        bytes: Buffer.from(bytes),
      }))
      if (delivery instanceof Promise) {
        handle.stdout?.pause()
        handle.stderr?.pause()
        pendingOutput = delivery.catch((error: unknown) => {
          outputFailure = error
        }).then(() => {
          handle.stdout?.resume()
          handle.stderr?.resume()
        })
      }
    }
    const onStdout = (chunk: unknown) => capture('stdout', stdoutTail, chunk)
    const onStderr = (chunk: unknown) => capture('stderr', stderrTail, chunk)
    handle.stdout?.on('data', onStdout)
    handle.stderr?.on('data', onStderr)

    const onAbort = () => {
      void requestTermination('aborted').catch(() => undefined)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()

    let timeoutMs = input.timeout
    let timeout: ReturnType<typeof setTimeout> | undefined
    const scheduleTimeout = () => {
      if (timeout) clearTimeout(timeout)
      timeout = undefined
      if (
        options.lifecycleAuthority === 'task_manager'
        || !timeoutMs
        || timeoutMs <= 0
        || currentStatus() !== 'running'
      ) return
      const remainingMs = Math.max(1, startedAtMs + timeoutMs - Date.now())
      timeout = setTimeout(() => {
        void requestTermination('timeout').catch(() => undefined)
      }, remainingMs)
      timeout.unref?.()
    }
    scheduleTimeout()

    const completion = (async (): Promise<Readonly<SandboxCommandResult>> => {
      try {
        const terminal = await handle.completion
        status = 'draining'
        // Terminal truth may arrive while output is paused for disk I/O. Drain
        // every delivered chunk before detaching listeners, including chunks
        // that resume() releases after the launcher has already settled.
        let drained: Promise<void>
        do {
          drained = pendingOutput
          await drained
          await new Promise<void>((resolve) => setImmediate(resolve))
        } while (drained !== pendingOutput)
        if (outputFailure) throw outputFailure
        // Backend terminal evidence also settles a rejected or overtaken kill request.
        if (terminationPromise && handle.timeoutAuthority !== 'backend') await terminationPromise
        const stdoutRemainder = Buffer.from(
          stdoutTerminalTextSanitizer.append(stdoutDecoder.flush()),
          'utf8',
        )
        const stderrRemainder = Buffer.from(
          stderrTerminalTextSanitizer.append(stderrDecoder.flush()),
          'utf8',
        )
        if (stdoutRemainder.length > 0) {
          stdoutTail.append(stdoutRemainder)
          combinedTail.append(stdoutRemainder)
        }
        if (stderrRemainder.length > 0) {
          stderrTail.append(stderrRemainder)
          combinedTail.append(stderrRemainder)
        }
        // A native backend that owns the deadline can settle first and report
        // the semantic terminal cause in its receipt. Preserve that cause
        // instead of projecting the backend's conventional exit code as an
        // ordinary command failure. Never infer from OS signals such as
        // SIGKILL; only the closed Host-owned semantic vocabulary is accepted.
        if (handle.timeoutAuthority === 'backend') {
          terminationReason = backendTerminationReason(terminal.signal)
        }
        const targetProcess = normalizeSandboxCommandTargetProcessState(terminal)
        const targetProcessFinalStateKnown = targetProcess.finalStateKnown
        const targetProcessSpawnState = targetProcess.spawnState
        status = !targetProcessFinalStateKnown
          ? 'orphaned_unconfirmed'
          : terminationReason ? 'killed' : 'completed'
        return Object.freeze({
          status,
          exitCode: terminal.exitCode,
          signal: terminal.signal ?? null,
          stdout: stdoutTail.toString(),
          stderr: stderrTail.toString(),
          combinedOutput: combinedTail.toString(),
          producedOutputBytes,
          stdoutTruncated: stdoutTail.truncated,
          stderrTruncated: stderrTail.truncated,
          combinedOutputTruncated: combinedTail.truncated,
          outputTruncated: stdoutTail.truncated
            || stderrTail.truncated
            || combinedTail.truncated,
          outputEncoding: mergeRuntimeOutputDecodingSummaries(
            stdoutDecoder.summary(),
            stderrDecoder.summary(),
          ),
          targetProcessSpawnState,
          targetProcessFinalStateKnown,
          ...(terminal.reasonCode ? { reasonCode: terminal.reasonCode } : {}),
          ...(terminal.factErrorCode ? { factErrorCode: terminal.factErrorCode } : {}),
          ...(handle.sandboxEvidence ? { sandboxEvidence: handle.sandboxEvidence } : {}),
          ...(targetProcessFinalStateKnown && terminationReason ? { terminationReason } : {}),
        })
      } catch (error) {
        status = 'orphaned_unconfirmed'
        throw error
      } finally {
        if (timeout) clearTimeout(timeout)
        options.signal?.removeEventListener('abort', onAbort)
        handle.stdout?.removeListener('data', onStdout)
        handle.stderr?.removeListener('data', onStderr)
      }
    })()

    return Object.freeze({
      ...(handle.commandId ? { commandId: handle.commandId } : {}),
      ...(handle.executionId ? { executionId: handle.executionId } : {}),
      pid: handle.pid,
      ...(handle.sandboxEvidence ? { sandboxEvidence: handle.sandboxEvidence } : {}),
      ...(handle.terminalSession ? { terminalSession: handle.terminalSession } : {}),
      get foregroundDeadlineAtMs() {
        return handle.foregroundDeadlineAtMs
      },
      get hardSafetyDeadlineAtMs() {
        return handle.hardSafetyDeadlineAtMs
      },
      get backgroundLeaseDeadlineAtMs() {
        return handle.backgroundLeaseDeadlineAtMs
      },
      timeoutAuthority: handle.timeoutAuthority,
      completion,
      status: currentStatus,
      timeoutMs: () => timeoutMs,
      extendTimeout: async (
        extension: Readonly<{
          additionalTimeoutMs?: number
          timeoutMs?: number
        }> = {},
      ) => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        const elapsedMs = Math.max(0, Date.now() - startedAtMs)
        const explicitTimeoutMs = normalizeTimeoutExtensionValue(extension.timeoutMs)
        const additionalTimeoutMs = normalizeTimeoutExtensionValue(extension.additionalTimeoutMs)
          ?? DEFAULT_TIMEOUT_EXTENSION_MS
        const currentTimeoutMs = timeoutMs ?? Math.max(1, elapsedMs)
        const requestedTimeoutMs = explicitTimeoutMs === undefined
          ? Math.min(RUNTIME_COMMAND_MAX_TIMEOUT_MS, currentTimeoutMs + additionalTimeoutMs)
          : Math.max(explicitTimeoutMs, elapsedMs + 1_000)
        const nextTimeoutMs = Math.min(
          RUNTIME_COMMAND_MAX_TIMEOUT_MS,
          Math.max(currentTimeoutMs, requestedTimeoutMs),
        )
        if (nextTimeoutMs <= currentTimeoutMs) return currentTimeoutMs
        if (handle.timeoutAuthority === 'backend') {
          if (!handle.extendTimeout) {
            throw new Error('sandbox_command_timeout_extension_unavailable')
          }
          await handle.extendTimeout(startedAtMs + nextTimeoutMs)
          if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        }
        timeoutMs = nextTimeoutMs
        scheduleTimeout()
        return nextTimeoutMs
      },
      prepareBackgroundHandoffReceipt: async () => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.prepareBackgroundHandoffReceipt) {
          throw new Error('sandbox_command_background_receipt_unavailable')
        }
        if (!backgroundReceiptPromise) {
          try {
            // Invoke synchronously in this turn. Deferring even one microtask
            // lets a fast terminal observation settle the fact before the
            // durable background authority is appended.
            backgroundReceiptPromise = Promise.resolve(
              handle.prepareBackgroundHandoffReceipt(),
            )
          } catch (error) {
            backgroundReceiptPromise = Promise.reject(error)
          }
        }
        return await backgroundReceiptPromise
      },
      handoff: async (receipt: RuntimeCommandBackgroundedReceipt) => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.handoff) throw new Error('sandbox_command_handoff_unavailable')
        handoffPromise ??= handle.handoff(receipt)
        await handoffPromise
      },
      renewBackgroundLease: async () => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.renewBackgroundLease) {
          throw new Error('sandbox_command_background_lease_renewal_unavailable')
        }
        await handle.renewBackgroundLease()
      },
      cancel: async (reason: SandboxCommandTerminationReason = 'cancelled') => {
        if (currentStatus() !== 'running') return
        await requestTermination(reason)
      },
      writeStdin: async (data: string | Uint8Array) => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.writeStdin) throw new Error('sandbox_command_stdin_unavailable')
        await handle.writeStdin(data)
      },
      closeStdin: async () => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.closeStdin) throw new Error('sandbox_command_stdin_unavailable')
        await handle.closeStdin()
      },
      resizeTerminal: async (size: Readonly<{ columns: number; rows: number }>) => {
        if (currentStatus() !== 'running') throw new Error('sandbox_command_not_running')
        if (!handle.resizeTerminal) throw new Error('sandbox_command_terminal_resize_unavailable')
        await handle.resizeTerminal(size)
      },
    })
  }
}

function normalizeTimeoutExtensionValue(value: number | undefined) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('sandbox_command_timeout_extension_invalid')
  }
  return Math.min(RUNTIME_COMMAND_MAX_TIMEOUT_MS, value)
}

export function createSandboxCommandSupervisor(
  options: Readonly<SandboxCommandSupervisorOptions>,
) {
  return new SandboxCommandSupervisor(options)
}

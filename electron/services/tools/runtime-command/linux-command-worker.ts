// SPDX-License-Identifier: MPL-2.0
// One POSIX command owner. This process never loads a model or an agent runtime.
import process from 'node:process'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import { resolveShellCommandEffectiveForegroundTimeoutMs, normalizeShellCommandLifecycleBinding } from '@shared/commands/shellCommandLifecycle'
import { normalizeRuntimeCommandTerminalSession } from './runtime-command-terminal-session'

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
let child: ChildProcessWithoutNullStreams | undefined
interface LinuxPty {
  pid: number
  write(data: string | Buffer): void
  resize(columns: number, rows: number): void
  pause(): void
  resume(): void
  onData(listener: (data: unknown) => void): unknown
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown
}
let pty: LinuxPty | undefined
let commandId: string | undefined
let terminal = false
let terminationReason: string | undefined
let hardDeadline = 0
let leaseDeadline: number | undefined
let hardTimer: ReturnType<typeof setTimeout> | undefined
let leaseTimer: ReturnType<typeof setTimeout> | undefined
let drainTimer: ReturnType<typeof setTimeout> | undefined
let backgroundReceipt: string | undefined
let rootExit: { code: number | null; signal: string | null } | undefined

function send(value: Record<string, unknown>) {
  if (process.connected) process.send?.(value)
}

function kill(reason: string) {
  if (rootExit || terminal || (child && (child.exitCode !== null || child.signalCode !== null))) return
  const pid = child?.pid ?? pty?.pid
  if (pid) {
    try {
      process.kill(-pid, 'SIGKILL')
      terminationReason ??= reason
    } catch (error) {
      if (!record(error) || error.code !== 'ESRCH') throw error
    }
  }
}

function renewLease(deadline: unknown) {
  if (!backgroundReceipt || !Number.isSafeInteger(deadline) || Number(deadline) <= Date.now()) throw new Error('linux_command_lease_invalid')
  leaseDeadline = Math.min(hardDeadline, Number(deadline))
  clearTimeout(leaseTimer)
  leaseTimer = setTimeout(() => kill('host_shutdown'), Math.max(1, leaseDeadline - Date.now()))
}

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/

function readSafeErrorCode(error: unknown): string | undefined {
  if (!record(error) || typeof error.code !== 'string') return undefined
  return SAFE_ERROR_CODE_RE.test(error.code) ? error.code : undefined
}

function finish(
  code: number | null,
  signal: string | null,
  started: boolean,
  failure?: { reasonCode?: string; osErrorCode?: string },
) {
  if (terminal) return
  terminal = true
  clearTimeout(hardTimer); clearTimeout(leaseTimer); clearTimeout(drainTimer)
  child?.stdout.unpipe(process.stdout); child?.stderr.unpipe(process.stderr)
  child?.stdout.destroy(); child?.stderr.destroy()
  const outcome = {
    type: 'terminal',
    commandId,
    exitCode: code,
    signal: terminationReason ?? signal,
    targetProcessSpawnState: started ? 'started' : 'not_started',
    targetProcessFinalStateKnown: true,
    ...(failure?.reasonCode ? { reasonCode: failure.reasonCode } : {}),
    ...(failure?.osErrorCode ? { osErrorCode: failure.osErrorCode } : {}),
  }
  if (!rootExit) send(outcome)
  Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write('', () => resolve()))))
    .then(() => {
      if (!process.connected) process.exit(0)
      process.once('disconnect', () => process.exit(0))
      process.disconnect()
    })
}

process.on('disconnect', () => {
  if (!terminal) {
    try { kill('host_shutdown') } finally { process.exit(1) }
  }
})
process.on('SIGTERM', () => { kill('host_shutdown') })
process.on('SIGINT', () => { kill('cancelled') })
process.on('message', (message: unknown) => {
  if (!record(message) || typeof message.type !== 'string') { kill('host_shutdown'); return }
  if (message.type === 'start') {
    if (typeof message.commandId === 'string' && !commandId) {
      commandId = message.commandId
    }
    if (child || pty || !commandId || (process.platform !== 'linux' && process.platform !== 'darwin')) {
      finish(null, 'spawn_failed', false, { reasonCode: 'linux_command_bootstrap_invalid' })
      return
    }
    const lifecycle = normalizeShellCommandLifecycleBinding(message.lifecycle)
    let terminalSession: ReturnType<typeof normalizeRuntimeCommandTerminalSession>
    try {
      terminalSession = normalizeRuntimeCommandTerminalSession(message.terminalSession)
    } catch {
      finish(null, 'spawn_failed', false, { reasonCode: 'linux_command_bootstrap_invalid' })
      return
    }
    const guarded = message.guarded === true
    if (!lifecycle || typeof message.executable !== 'string'
      || (message.guarded !== undefined && typeof message.guarded !== 'boolean')
      || (guarded && (process.platform !== 'linux' || message.executable !== '/usr/bin/bwrap'))
      || !message.executable.startsWith('/') || typeof message.cwd !== 'string' || !message.cwd.startsWith('/')
      || !Array.isArray(message.argv) || !message.argv.every(value => typeof value === 'string')
      || !record(message.environment) || !Object.values(message.environment).every(value => typeof value === 'string')
      || terminalSession.type === 'conpty') {
      finish(null, 'spawn_failed', false, { reasonCode: 'linux_command_bootstrap_invalid' })
      return
    }
    const targetStarted = (pid: number) => {
      const startedAt = Date.now()
      hardDeadline = startedAt + lifecycle.hardSafetyTimeoutMs
      hardTimer = setTimeout(() => kill('timeout'), lifecycle.hardSafetyTimeoutMs)
      send({ type: 'started', commandId, pid, startedAt,
        foregroundDeadlineAtMs: startedAt + resolveShellCommandEffectiveForegroundTimeoutMs(lifecycle), hardSafetyDeadlineAtMs: hardDeadline })
    }
    // A successfully spawned bwrap process is not evidence of a target launch.
    // The trusted guard emits one byte only after namespace and path validation.
    let pendingGuard = guarded
    const forward = (chunk: string | Buffer, pid: number) => {
      if (!pendingGuard) return process.stdout.write(chunk)
      const bytes = Buffer.from(chunk)
      if (bytes[0] !== 0x1e) {
        kill('host_shutdown')
        return true
      }
      pendingGuard = false
      targetStarted(pid)
      return bytes.length === 1 || process.stdout.write(bytes.subarray(1))
    }
    const guardedExit = (code: number | null, signal: string | null) => {
      if (pendingGuard) finish(null, 'spawn_failed', false, { reasonCode: 'linux_command_sandbox_setup_failed' })
      else finish(code, signal, true)
    }
    if (terminalSession.type === 'posix-pty') {
      let module: unknown
      try {
        module = createRequire(__filename)('node-pty')
      } catch (error) {
        finish(null, 'spawn_failed', false, {
          reasonCode: 'linux_pty_runtime_unavailable',
          osErrorCode: readSafeErrorCode(error),
        })
        return
      }
      if (!record(module) || typeof module.spawn !== 'function') {
        finish(null, 'spawn_failed', false, { reasonCode: 'linux_pty_runtime_unavailable' })
        return
      }
      let candidate: unknown
      try {
        candidate = module.spawn(message.executable, message.argv, { cwd: message.cwd,
          env: message.environment, cols: terminalSession.columns, rows: terminalSession.rows, encoding: null, name: 'xterm-256color' })
      } catch (error) {
        finish(null, 'spawn_failed', false, {
          reasonCode: 'linux_pty_spawn_failed',
          osErrorCode: readSafeErrorCode(error),
        })
        return
      }
      if (!record(candidate) || !Number.isSafeInteger(candidate.pid)
        || !['write', 'resize', 'pause', 'resume', 'onData', 'onExit'].every(key => typeof candidate[key] === 'function')) {
        finish(null, 'spawn_failed', false, { reasonCode: 'linux_pty_runtime_invalid' })
        return
      }
      pty = candidate as unknown as LinuxPty
      pty.onData(data => {
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) return
        if (!forward(data, pty!.pid)) { pty!.pause(); process.stdout.once('drain', () => pty!.resume()) }
      })
      pty.onExit(event => guardedExit(event.exitCode,
        event.signal ? Object.entries(constants.signals).find(([, value]) => value === event.signal)?.[0] ?? String(event.signal) : null))
      if (!guarded) targetStarted(pty.pid)
      return
    }
    try {
      child = spawn(message.executable, message.argv, { cwd: message.cwd,
        env: message.environment as Record<string, string>, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      finish(null, 'spawn_failed', false, {
        reasonCode: 'linux_command_spawn_failed',
        osErrorCode: readSafeErrorCode(error),
      })
      return
    }
    // Writable reports pipe closure both to the write callback and via 'error'.
    // A target closing stdin does not establish process exit.
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => finish(null, 'spawn_failed', false, {
      reasonCode: 'linux_command_spawn_failed',
      osErrorCode: readSafeErrorCode(error),
    }))
    if (guarded) {
      child.stdout.on('data', (data: Buffer) => {
        if (!forward(data, child!.pid!)) { child!.stdout.pause(); process.stdout.once('drain', () => child?.stdout.resume()) }
      })
    } else child.stdout.pipe(process.stdout)
    child.stderr.pipe(process.stderr)
    child.once('spawn', () => {
      if (!guarded) targetStarted(child!.pid!)
      if (!terminalSession.stdinOpen) child!.stdin.end()
    })
    if (guarded) {
      // bwrap owns a private PID namespace. Wait for its streams so a short
      // command cannot race the guard byte and become a false setup failure.
      child.once('close', guardedExit)
      return
    }
    child.once('exit', (code, signal) => {
      rootExit = { code, signal }
      clearTimeout(hardTimer)
      clearTimeout(leaseTimer)
      send({ type: 'terminal', commandId, exitCode: code, signal: signal === 'SIGKILL' ? terminationReason ?? signal : signal })
      // Match the native broker's root-exit drain, allowing daemon descendants
      // to survive a normal root exit without retaining its output pipe forever.
      drainTimer = setTimeout(() => finish(code, signal, true), 2_000)
    })
    child.once('close', (code, signal) => finish(rootExit?.code ?? code, rootExit?.signal ?? signal, child?.pid !== undefined))
    return
  }
  const id = message.id
  if (!Number.isSafeInteger(id) || message.commandId !== commandId || (!child && !pty) || terminal || rootExit) return
  try {
    switch (message.type) {
      case 'kill':
        if (!['timeout', 'aborted', 'cancelled', 'output_limit', 'host_shutdown'].includes(String(message.reason))) throw new Error('linux_command_reason_invalid')
        kill(String(message.reason)); break
      case 'stdin':
        if (typeof message.data !== 'string') throw new Error('linux_command_stdin_invalid')
        if (pty) pty.write(Buffer.from(message.data, 'base64'))
        else {
          if (!child || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('linux_command_stdin_closed')
          child.stdin.write(Buffer.from(message.data, 'base64'), error => {
            send({ type: 'ack', id, ...(error ? { error: 'linux_command_stdin_write_failed' } : {}) })
          })
          return
        }
        break
      case 'close_stdin': if (pty) pty.write('\x04'); else child?.stdin.end(); break
      case 'resize':
        if (!pty || !Number.isSafeInteger(message.columns) || !Number.isSafeInteger(message.rows)
          || Number(message.columns) < 1 || Number(message.rows) < 1 || Number(message.columns) > 32767 || Number(message.rows) > 32767) throw new Error('linux_command_terminal_resize_invalid')
        pty.resize(Number(message.columns), Number(message.rows)); break
      case 'handoff': {
        const receipt = message.receipt
        if (!record(receipt) || receipt.commandId !== commandId || typeof receipt.eventId !== 'string'
          || !Number.isSafeInteger(receipt.sequence) || !Number.isSafeInteger(receipt.aggregateVersion)
          || typeof receipt.payloadSha256 !== 'string') throw new Error('linux_command_handoff_invalid')
        const encoded = JSON.stringify(receipt)
        if (backgroundReceipt && backgroundReceipt !== encoded) throw new Error('linux_command_handoff_diverged')
        backgroundReceipt = encoded
        renewLease(message.deadline)
        break
      }
      case 'renew': {
        renewLease(message.deadline)
        break
      }
      default: throw new Error('linux_command_control_invalid')
    }
    send({ type: 'ack', id, deadline: leaseDeadline })
  } catch (error) { send({ type: 'ack', id, error: error instanceof Error ? error.message : 'linux_command_control_failed' }) }
})
send({ type: 'ready' })

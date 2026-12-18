// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import type { IPty } from 'node-pty'
import { terminalPlatform } from '../host/platform-composition'
import { buildRuntimeCommandBrokerEnvironment } from '../tools/runtime-command/runtime-command-broker-environment'
import { createRuntimeCommandBrokerClient, RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS } from '../tools/runtime-command/runtime-command-broker-client'
import type { RuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client-contract'
import { normalizeRuntimeCommandTerminalSession } from '../tools/runtime-command/runtime-command-terminal-session'

interface Size { columns: number; rows: number }
interface UserShellLaunch extends Size {
  id: string
  executablePath: string
  argv: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

interface TerminalExit {
  finalStateKnown: boolean
  targetProcessSpawnState: string
  exitCode: number | null
}

export interface UserTerminalAttachment {
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly observation: 'alive' | 'unknown' | 'terminated_confirmed'
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly terminalFact?: TerminalExit
  on(event: 'spawn_observed' | 'terminal' | 'error' | 'owner_loss', listener: (value: unknown) => void): () => void
  writeStdin(input: string): Promise<unknown>
  resizeTerminal(size: Size): Promise<void>
  terminate(input: { reasonCode: string; force: boolean }): Promise<unknown>
}

export interface UserTerminalProcess {
  encodeReply(data: string): string
  start(input: UserShellLaunch): Promise<UserTerminalAttachment>
  shutdownOwner(): void
}

export interface UserTerminalDependencies {
  createClient?: () => RuntimeCommandBrokerClient
}

function userEnvironment({ env, executablePath, cwd }: UserShellLaunch) {
  return buildRuntimeCommandBrokerEnvironment({
    targetAccess: 'explicit-full-access', sourceEnv: env, executablePath, workspaceRoot: cwd,
  })
}

// Only for interactive shells explicitly opened by a user. Agent commands
// must go through authorization and their own (potentially restricted) launcher.
export function createUserTerminalProcess({ createClient }: UserTerminalDependencies = {}): UserTerminalProcess {
  if (createClient || terminalPlatform.pty === 'conpty') {
    const client = createClient?.() ?? createRuntimeCommandBrokerClient()
    return {
      // ConPTY can consume OSC on the VT input path. Only protocol replies
      // need Win32 input encoding; preserve the user's own input unchanged.
      encodeReply: data => data.startsWith('\x1b]')
        ? [...data].map(char => '\x1b[0;0;' + char.charCodeAt(0) + ';1;0;1_').join('') : data,
      start(input) {
        const { id, executablePath, argv, cwd, columns, rows } = input
        return client.start({
          lifetime: 'host_owned', commandId: `runtime-command-user-terminal-${id}`, executionId: `runtime-execution-${id}`,
          leaseToken: randomBytes(32).toString('base64'), leaseEpoch: 1,
          executablePath, targetExecutablePath: executablePath, argv, cwd, env: userEnvironment(input),
          foregroundTimeoutMs: 0, backgroundLeaseMs: 0, hardSafetyTimeoutMs: 0,
          deadlineAtMs: Date.now() + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS, maxOutputBytes: Number.MAX_SAFE_INTEGER,
          sandboxLaunch: { type: 'host_process_containment', schemaVersion: 1 }, terminalSession: { type: 'conpty', columns, rows },
        })
      },
      shutdownOwner: () => client.shutdownOwner(),
    }
  }
  if (terminalPlatform.pty !== 'posix-pty') throw new Error('terminal_platform_unsupported')
  return createPosixTerminal()
}

function createPosixTerminal(): UserTerminalProcess {
  let live: IPty | undefined
  let closed = false
  const stop = () => {
    closed = true
    live?.kill('SIGKILL')
  }
  return {
    encodeReply: data => data,
    shutdownOwner: stop,
    async start(input) {
      const { executablePath, argv, cwd, columns, rows } = input
      if (closed || live) throw new Error('terminal_owner_closed')
      normalizeRuntimeCommandTerminalSession({ type: 'posix-pty', columns, rows })
      // Keep the native add-on out of the Windows Main bundle. Raw bytes are
      // needed for multibyte characters split across VT log pages.
      const { spawn } = createRequire(__filename)('node-pty') as typeof import('node-pty')
      const pty = spawn(executablePath, [...argv], {
        cwd, env: { ...userEnvironment(input) }, cols: columns, rows, name: 'xterm-256color', encoding: null,
      })
      live = pty
      const events = new EventEmitter()
      // A PTY has a single merged byte stream.
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      stderr.end()
      let terminalFact: TerminalExit | undefined
      pty.onData(data => {
        if (!stdout.write(data)) {
          pty.pause()
          stdout.once('drain', () => live?.resume())
        }
      })
      pty.onExit(({ exitCode, signal }) => {
        live = undefined
        terminalFact = { finalStateKnown: true, targetProcessSpawnState: 'started', exitCode: signal ? null : exitCode }
        stdout.end()
        events.emit('terminal', terminalFact)
      })
      return {
        stdout, stderr,
        get terminalFact() { return terminalFact },
        get observation() { return terminalFact ? 'terminated_confirmed' as const : 'alive' as const },
        targetProcessSpawnState: 'started',
        on(event, listener) {
          events.on(event, listener)
          return () => { events.off(event, listener) }
        },
        async writeStdin(data) {
          if (!live || closed) throw new Error('terminal_not_running')
          live.write(data)
        },
        async resizeTerminal({ columns, rows }) {
          if (!live || closed) throw new Error('terminal_not_running')
          normalizeRuntimeCommandTerminalSession({ type: 'posix-pty', columns, rows })
          live.resize(columns, rows)
        },
        async terminate() { stop() },
      }
    },
  }
}

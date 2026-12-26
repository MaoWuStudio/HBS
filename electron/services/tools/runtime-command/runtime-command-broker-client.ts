// SPDX-License-Identifier: MPL-2.0
import {
  runtimeCommandCommittedHandoffTerminalVersions,
  type RuntimeCommandBackgroundedReceipt,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { EventEmitter } from 'events'
import { existsSync, type Stats } from 'fs'
import { lstat, mkdir, open, realpath } from 'fs/promises'
import net from 'net'
import path from 'path'
import { Duplex, PassThrough, type Readable, type Writable } from 'stream'
import { clearTimeout as cancelTimeout, setTimeout as scheduleTimeout } from 'timers'
import { isDeepStrictEqual } from 'util'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from './runtime-command-authorization-deadline'
import {
  RuntimeCommandBrokerClientError,
  type RuntimeCommandBrokerAttachment,
  type RuntimeCommandBrokerAttachmentEvent,
  type RuntimeCommandBrokerClient,
  type RuntimeCommandBrokerClientDependencies,
  type RuntimeCommandBrokerClientErrorCode,
  type RuntimeCommandBrokerControlAcceptedEnvelope,
  type RuntimeCommandBrokerHandoffAcceptedEnvelope,
  type RuntimeCommandBrokerOwnerLossEvent,
  type RuntimeCommandBrokerPathResolver,
  type RuntimeCommandBrokerReceiptFileSystem,
  type RuntimeCommandBrokerSpawnObservedEvent,
  type RuntimeCommandBrokerStatusEnvelope,
  type RuntimeCommandBrokerStdinAcceptedEnvelope,
  type RuntimeCommandBrokerTerminalFact,
  type RuntimeCommandBrokerWorkerHandle,
  type RuntimeCommandBrokerWorkerSpawnOptions
} from './runtime-command-broker-client-contract'
import {
  closeWritable,
  isPreAuthenticationBrokerFact,
  materializeRuntimeCommandSandboxLaunch,
  normalizeReconnectInput,
  normalizeStartInput,
  projectBrokerObservation,
} from './runtime-command-broker-client-validation'
import { buildRuntimeCommandBrokerWorkerEnvironment } from './runtime-command-broker-environment'
import {
  BROKER_BOOTSTRAP_MAX_BYTES,
  BROKER_CONTROL_MAX_BYTES,
  RUNTIME_COMMAND_BROKER_BOOTSTRAP_PROTOCOL_VERSION,
  createRuntimeCommandBrokerHandoffControl,
  decodeRuntimeCommandBrokerFrame,
  encodeRuntimeCommandBrokerFrame,
  runtimeCommandSandboxEvidenceTerminalSession,
  validateRuntimeCommandBrokerEnvelope,
  validateRuntimeCommandBrokerTerminalReceipt,
  type RuntimeCommandBrokerEnvelope,
  type RuntimeCommandBrokerObservation,
  type RuntimeCommandBrokerOwnershipState,
  type RuntimeCommandBrokerTerminalPayload,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'
import {
  captureRuntimeCommandFilesystemReparsePointIdentity,
  revalidateRuntimeCommandFilesystemIdentity,
  revalidateRuntimeCommandFilesystemIdentityMetadata,
  sameRuntimeCommandFilesystemIdentity
} from './runtime-command-filesystem-identity'
import {
  verifyRuntimeCommandBrokerWorker,
  type RuntimeCommandBrokerWorkerAuthority,
} from './runtime-command-native-bundle-authority'
import {
  DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
  normalizeRuntimeCommandTerminalSession,
  runtimeCommandTerminalSessionStdinOpen,
  sameRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'
import {
  prepareWindowsCommandSandboxProtectedRunner
} from './windows-command-sandbox-protected-runner'

export { verifyRuntimeCommandBrokerWorker } from './runtime-command-native-bundle-authority'
export type {
  RuntimeCommandBrokerFileIdentity,
  RuntimeCommandBrokerWorkerAuthority,
  RuntimeCommandBrokerWorkerVerificationOptions
} from './runtime-command-native-bundle-authority'

export {
  RUNTIME_COMMAND_BROKER_CLIENT_ERROR_CODES,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  RuntimeCommandBrokerClientError
} from './runtime-command-broker-client-contract'
export type {
  RuntimeCommandBrokerAttachment,
  RuntimeCommandBrokerAttachmentEvent,
  RuntimeCommandBrokerClient,
  RuntimeCommandBrokerClientDependencies,
  RuntimeCommandBrokerClientErrorCode,
  RuntimeCommandBrokerOwnerLossEvent,
  RuntimeCommandBrokerPathResolver,
  RuntimeCommandBrokerReceiptFileHandle,
  RuntimeCommandBrokerReceiptFileSystem,
  RuntimeCommandBrokerReconnectInput,
  RuntimeCommandBrokerReconnectResult,
  RuntimeCommandBrokerReconnectSnapshot,
  RuntimeCommandBrokerSpawnObservedEvent,
  RuntimeCommandBrokerStartInput,
  RuntimeCommandBrokerTerminalFact,
  RuntimeCommandBrokerWorkerHandle,
  RuntimeCommandBrokerWorkerSpawnOptions,
  RuntimeCommandOfflineProxySettingsLaunch,
  RuntimeCommandSandboxLaunch,
  RuntimeCommandSandboxPolicyRootAccess,
  RuntimeCommandSandboxPolicyRootAuthority
} from './runtime-command-broker-client-contract'


const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const COMMAND_ID = /^runtime-command-[A-Za-z0-9._:-]{1,112}$/
const SAFE_REASON = /^[a-z0-9_.-]{1,128}$/
const SAFE_ENDPOINT_REF = /^[a-z0-9][a-z0-9:_-]{2,95}sha256:[a-f0-9]{64}$/
const PIPE_PREFIX = '\\\\.\\pipe\\hbs-runtime-command-broker-'
const MAX_STDIN_BYTES = 16 * 1024
const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000

const DEFAULT_RUNTIME_COMMAND_BROKER_RECEIPT_FILE_SYSTEM: RuntimeCommandBrokerReceiptFileSystem = {
  lstat,
  realpath,
  open: async (candidate) => open(candidate, 'r'),
}

export function createRuntimeCommandBrokerClient(
  overrides: Partial<RuntimeCommandBrokerClientDependencies> = {},
): RuntimeCommandBrokerClient {
  const dependencies: RuntimeCommandBrokerClientDependencies = {
    workerSpawner: overrides.workerSpawner ?? defaultWorkerSpawner,
    connector: overrides.connector ?? connectNamedPipe,
    now: overrides.now ?? (() => Date.now()),
    uptimeNow: overrides.uptimeNow ?? readRuntimeCommandSystemUptimeMs,
    paths: overrides.paths ?? defaultPathResolver(),
    receiptReader: overrides.receiptReader ?? readBoundedRuntimeCommandBrokerReceipt,
    protectedRunnerPreparer: overrides.protectedRunnerPreparer
      ?? overrides.paths?.prepareProtectedRunner
      ?? prepareWindowsCommandSandboxProtectedRunner,
    sandboxPolicyRootAuthorityRevalidator: overrides.sandboxPolicyRootAuthorityRevalidator
      ?? ((authority) => (authority.expectedKind === 'file'
        ? revalidateRuntimeCommandFilesystemIdentity({
            absolutePath: authority.canonicalPath,
            kind: 'file',
            expected: authority.expectedIdentity,
            platform: 'win32',
          })
        : authority.expectedKind === 'reparse_point'
          ? sameRuntimeCommandFilesystemIdentity(
              captureRuntimeCommandFilesystemReparsePointIdentity({
                absolutePath: authority.canonicalPath,
                platform: 'win32',
              }),
              authority.expectedIdentity,
            )
          : revalidateRuntimeCommandFilesystemIdentityMetadata({
              absolutePath: authority.canonicalPath,
              kind: authority.expectedKind === 'directory' ? 'directory' : 'file',
              expected: authority.expectedIdentity,
              platform: 'win32',
            }))),
    responseTimeoutMs: normalizeResponseTimeout(overrides.responseTimeoutMs),
  }
  const ownerLifelines = new Set<Writable>()
  const receiptReadTimeoutMs = overrides.responseTimeoutMs === undefined ? undefined : dependencies.responseTimeoutMs
  const receiptReadController = new AbortController()
  const controlSockets = new Set<Duplex>()
  const sessions = new Set<RuntimeCommandBrokerSession>()

  const retainControlSocket = (socket: Duplex) => {
    controlSockets.add(socket)
    socket.once('close', () => controlSockets.delete(socket))
  }

  return {
    async start(input) {
      const normalized = normalizeStartInput(input, dependencies)
      let workerPath: string
      let workerAuthority: RuntimeCommandBrokerWorkerAuthority | void
      try {
        workerPath = validateWindowsAbsolutePath(
          dependencies.paths.resolveWorkerPath(),
          'runtime_command_broker_bootstrap_invalid',
        )
        workerAuthority = await dependencies.paths.prepareWorkerPath?.(workerPath)
      } catch {
        throw clientError(
          'runtime_command_broker_bootstrap_invalid',
          'Runtime command broker executable identity could not be verified.',
          'not_started',
        )
      }
      const pipeName = validatePipeName(
        dependencies.paths.resolvePipeName(normalized.executionId),
        normalized.executionId,
        'runtime_command_broker_bootstrap_invalid',
      )
      const receiptPath = validateWindowsAbsolutePath(
        dependencies.paths.resolveReceiptPath({
          commandId: normalized.commandId,
          executionId: normalized.executionId,
        }),
        'runtime_command_broker_bootstrap_invalid',
      )
      try {
        await dependencies.paths.prepareReceiptPath?.(receiptPath)
      } catch {
        throw clientError('runtime_command_broker_bootstrap_invalid')
      }
      const sandboxLaunch = await materializeRuntimeCommandSandboxLaunch(
        normalized.sandboxLaunch,
        workerAuthority,
        dependencies.protectedRunnerPreparer,
      )
      const bootstrapFrame = encodeRuntimeCommandBrokerFrame({
        schemaVersion: RUNTIME_COMMAND_BROKER_BOOTSTRAP_PROTOCOL_VERSION,
        ...(normalized.lifetime ? { lifetime: normalized.lifetime } : {}),
        commandId: normalized.commandId,
        executionId: normalized.executionId,
        leaseToken: normalized.leaseToken,
        leaseEpoch: normalized.leaseEpoch,
        pipeName,
        executablePath: normalized.executablePath,
        targetExecutablePath: normalized.targetExecutablePath,
        argv: [...normalized.argv],
        cwd: normalized.cwd,
        ...(normalized.authorizationExpiresAtMs === undefined
          ? {}
          : {
              authorizationExpiresAtMs: normalized.authorizationExpiresAtMs,
              authorizationExpiresAtUptimeMs:
                normalized.authorizationExpiresAtUptimeMs,
            }),
        ...(normalized.sandboxPolicyRootAuthorities === undefined
          ? {}
          : { sandboxPolicyRootAuthorities: normalized.sandboxPolicyRootAuthorities }),
        sandboxLaunch,
        terminalSession: normalized.terminalSession,
        env: normalized.env,
        deadlineAtMs: normalized.deadlineAtMs,
        foregroundTimeoutMs: normalized.foregroundTimeoutMs,
        backgroundLeaseMs: normalized.backgroundLeaseMs,
        hardSafetyTimeoutMs: normalized.hardSafetyTimeoutMs,
        maxOutputBytes: normalized.maxOutputBytes,
        receiptPath,
      }, BROKER_BOOTSTRAP_MAX_BYTES)
      const workerEnvironment = buildRuntimeCommandBrokerWorkerEnvironment(process.env, process.platform, sandboxLaunch.type)

      try {
        await dependencies.paths.revalidateWorkerPath?.(workerPath, workerAuthority)
      } catch {
        throw clientError(
          'runtime_command_broker_bootstrap_invalid',
          'Runtime command broker executable identity changed before spawn.',
          'not_started',
        )
      }

      let sandboxPolicyRootsCurrent = true
      try {
        sandboxPolicyRootsCurrent = normalized.sandboxPolicyRootAuthorities?.every(
          (authority) => dependencies.sandboxPolicyRootAuthorityRevalidator(authority),
        ) ?? true
      } catch {
        sandboxPolicyRootsCurrent = false
      }
      if (!sandboxPolicyRootsCurrent) {
        throw clientError(
          'runtime_command_broker_bootstrap_invalid',
          'Approved sandbox policy root identity changed before worker spawn.',
          'not_started',
        )
      }
      const preSpawnNow = dependencies.now()
      if (!Number.isSafeInteger(preSpawnNow) || preSpawnNow <= 0) {
        throw clientError('runtime_command_broker_bootstrap_invalid')
      }
      if (
        normalized.authorizationExpiresAtMs !== undefined
        && !isRuntimeCommandAuthorizationDeadlineCurrent({
          wallClockExpiresAtMs: normalized.authorizationExpiresAtMs,
          uptimeExpiresAtMs: normalized.authorizationExpiresAtUptimeMs,
          wallClockNowMs: preSpawnNow,
          uptimeNowMs: dependencies.uptimeNow(),
        })
      ) {
        throw clientError(
          'hbs_command_authorization_expired',
          'hbs_command_authorization_expired',
          'not_started',
        )
      }
      let worker: RuntimeCommandBrokerWorkerHandle | undefined
      try {
        worker = dependencies.workerSpawner(workerPath, [], {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'ignore', 'pipe'],
          env: workerEnvironment,
        })
        if (!worker?.stdin || typeof worker.stdin.write !== 'function' || typeof worker.stdin.end !== 'function') {
          throw new Error('runtime command broker worker stdin is unavailable')
        }
        worker.stdin.write(bootstrapFrame)
        ownerLifelines.add(worker.stdin)
        observeSafeWorkerDiagnostics(worker.stderr)
      } catch (error) {
        closeWritable(worker?.stdin)
        if (worker) ownerLifelines.delete(worker.stdin)
        throw clientError(
          'runtime_command_broker_worker_spawn_failed',
          `Runtime command broker worker could not start: ${safeErrorName(error)}.`,
          'not_started',
        )
      }

      let socket: Duplex
      try {
        socket = await raceWorkerStartup(worker, dependencies.connector(pipeName))
      } catch (error) {
        closeWritable(worker.stdin)
        ownerLifelines.delete(worker.stdin)
        const terminal = await readTerminalReceiptUntil({
          retryWindowMs: Math.min(dependencies.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS, 1_250),
          readTimeoutMs: receiptReadTimeoutMs,
          signal: receiptReadController.signal,
          read: () => readExactStartupTerminalReceipt({
            receiptPath,
            commandId: normalized.commandId,
            executionId: normalized.executionId,
            leaseToken: normalized.leaseToken,
            leaseEpoch: normalized.leaseEpoch,
            receiptReader: dependencies.receiptReader,
          }),
        })
        if (terminal) return createReceiptTerminalAttachment(terminal)
        if (
          error instanceof RuntimeCommandBrokerClientError
          && error.code === 'runtime_command_broker_worker_spawn_failed'
        ) throw error
        throw clientError(
          'runtime_command_broker_connection_failed',
          `Runtime command broker control channel could not connect: ${safeErrorName(error)}.`,
        )
      }
      retainControlSocket(socket)

      let session!: RuntimeCommandBrokerSession
      session = new RuntimeCommandBrokerSession({
        mode: 'start',
        ...(normalized.lifetime ? { lifetime: normalized.lifetime } : {}),
        commandId: normalized.commandId,
        executionId: normalized.executionId,
        leaseToken: normalized.leaseToken,
        leaseEpoch: normalized.leaseEpoch,
        terminalSession: normalized.terminalSession,
        deadlineAtMs: normalized.deadlineAtMs,
        ownerLifeline: worker.stdin,
        releaseOwnerLifeline: () => ownerLifelines.delete(worker.stdin),
        socket,
        responseTimeoutMs: dependencies.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS,
        receiptPath,
        receiptReader: dependencies.receiptReader,
        receiptReadTimeoutMs,
        releaseSession: () => sessions.delete(session),
      })
      sessions.add(session)
      try {
        await session.authenticate()
      } catch (error) {
        const observed = session.terminalReceipt()
        if (observed) return session.attachment()
        session.disposeProtocolFailure(error)
        const terminal = await readTerminalReceiptUntil({
          retryWindowMs: Math.min(dependencies.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS, 1_250),
          readTimeoutMs: receiptReadTimeoutMs,
          signal: receiptReadController.signal,
          read: () => readExactStartupTerminalReceipt({
            receiptPath,
            commandId: normalized.commandId,
            executionId: normalized.executionId,
            leaseToken: normalized.leaseToken,
            leaseEpoch: normalized.leaseEpoch,
            receiptReader: dependencies.receiptReader,
          }),
        })
        if (terminal) return createReceiptTerminalAttachment(terminal)
        if (error instanceof RuntimeCommandBrokerClientError) throw error
        throw clientError('runtime_command_broker_authentication_failed')
      }
      return session.attachment()
    },
    async reconnect(input) {
      const normalized = normalizeReconnectInput(input)
      const receiptPath = validateWindowsAbsolutePath(
        dependencies.paths.resolveReceiptPath({
          commandId: normalized.commandId,
          executionId: normalized.executionId,
        }),
        'runtime_command_broker_reconnect_invalid',
      )
      if (normalized.signal?.aborted) {
        throw clientError('runtime_command_broker_connection_failed')
      }
      // Stage 2 local-process ownership is bounded to the Host lifetime. On a
      // later Host start this API may recover only an already persisted,
      // authenticated terminal receipt. It must never open the broker pipe,
      // recreate a live control session, or infer ownership from a surviving
      // local process.
      const terminal = await readTerminalReceiptUntil({
        readTimeoutMs: receiptReadTimeoutMs,
        signal: normalized.signal ? AbortSignal.any([normalized.signal, receiptReadController.signal]) : receiptReadController.signal,
        read: () => readExactReconnectTerminalReceipt({
          receiptPath,
          ...normalized,
          receiptReader: dependencies.receiptReader,
        }),
      })
      if (normalized.signal?.aborted) {
        throw clientError('runtime_command_broker_connection_failed')
      }
      if (terminal) return { snapshot: terminal }
      throw clientError(
        'runtime_command_broker_connection_failed',
        'Runtime command recovery found no exact authenticated terminal receipt; live reattachment is forbidden.',
      )
    },
    shutdownOwner() {
      receiptReadController.abort(clientError('runtime_command_broker_control_unavailable'))
      for (const session of [...sessions]) session.shutdownClient()
      sessions.clear()
      for (const lifeline of ownerLifelines) closeWritable(lifeline)
      ownerLifelines.clear()
      for (const socket of controlSockets) socket.destroy()
      controlSockets.clear()
    },
  }
}

type EnvelopeMatcher = (envelope: RuntimeCommandBrokerEnvelope) => boolean

interface PendingEnvelope {
  readonly key: string
  readonly matchers: readonly EnvelopeMatcher[]
  readonly received: RuntimeCommandBrokerEnvelope[]
  index: number
  readonly resolve: (envelopes: readonly RuntimeCommandBrokerEnvelope[]) => void
  readonly reject: (error: RuntimeCommandBrokerClientError) => void
  readonly timer: ReturnType<typeof setTimeout>
}

class RuntimeCommandBrokerSession {
  private readonly events = new EventEmitter()
  private readonly stdoutStream = new PassThrough()
  private readonly stderrStream = new PassThrough()
  private readonly pending = new Map<string, PendingEnvelope>()
  private readonly stagedBeforeAuthentication: RuntimeCommandBrokerEnvelope[] = []
  private readonly expectedLeaseTokenHash: string
  private receiveBuffer = Buffer.alloc(0)
  private lastBrokerEventSequence = 0
  private lastWireControlVersion = 0
  private currentAppliedSequence = 0
  private currentLeaseTokenHash = ''
  private currentControlVersion = 0
  private currentLeaseEpoch: number
  private currentOwnershipState: RuntimeCommandBrokerOwnershipState
  private currentBrokerObservation: RuntimeCommandBrokerObservation = 'not_started'
  private currentObservation: 'alive' | 'unknown' | 'terminated_confirmed' = 'unknown'
  private currentTargetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  private authenticated = false
  private failed: RuntimeCommandBrokerClientError | null = null
  private terminalObserved = false
  private currentTerminalFact: RuntimeCommandBrokerTerminalFact | undefined
  private currentSpawnObservedEvent: RuntimeCommandBrokerSpawnObservedEvent | undefined
  private currentSandboxEvidence: RuntimeCommandSandboxEvidence | undefined
  private currentDeadlineAtMs: number
  private currentForegroundDeadlineAtMs: number | undefined
  private currentHardSafetyDeadlineAtMs: number | undefined
  private currentBackgroundLeaseDeadlineAtMs: number | undefined
  private readonly terminalSession: RuntimeCommandTerminalSession
  private stdinClosed: boolean
  private ownerLifelineClosed = false
  private socketLossRecoveryStarted = false
  private clientShutdown = false
  private readonly receiptReadController = new AbortController()
  private sessionReleased = false
  private outputBackpressured = false

  constructor(private readonly input: {
    lifetime?: 'host_owned'
    mode: 'start' | 'reconnect'
    commandId: string
    executionId: string
    leaseToken: string
    leaseEpoch: number
    expectedControlVersions?: readonly number[]
    terminalSession: RuntimeCommandTerminalSession
    deadlineAtMs?: number
    ownerLifeline?: Writable
    releaseOwnerLifeline?: () => void
    socket: Duplex
    responseTimeoutMs: number
    receiptReadTimeoutMs?: number
    receiptPath: string
    receiptReader: (receiptPath: string) => Promise<Buffer>
    releaseSession: () => void
  }) {
    this.expectedLeaseTokenHash = createHash('sha256')
      .update(Buffer.from(input.leaseToken, 'base64'))
      .digest('hex')
    this.currentLeaseEpoch = input.leaseEpoch
    this.currentDeadlineAtMs = input.deadlineAtMs ?? 1
    this.terminalSession = input.terminalSession
    this.stdinClosed = !runtimeCommandTerminalSessionStdinOpen(input.terminalSession)
    this.currentOwnershipState = input.mode === 'start' ? 'foreground_owned' : 'unknown'
    this.currentTargetProcessSpawnState = input.mode === 'start' ? 'not_started' : 'unknown'
    this.events.on('error', () => undefined)
    input.socket.on('data', (chunk: Buffer | string) => this.receive(chunk))
    input.socket.once('error', () => this.handleSocketLoss())
    input.socket.once('end', () => this.handleSocketLoss())
    input.socket.once('close', () => this.handleSocketLoss())
  }

  async authenticate(): Promise<RuntimeCommandBrokerStatusEnvelope> {
    const [response] = await this.sendAndWaitSequence('authentication', [
      (envelope) => envelope.type === 'status',
    ], {
      type: 'hello',
      ...this.authentication(),
    })
    if (!response || response.type !== 'status' || !this.authenticated) {
      throw clientError('runtime_command_broker_authentication_failed')
    }
    return response
  }

  terminalReceipt(): RuntimeCommandBrokerTerminalPayload | undefined {
    const fact = this.currentTerminalFact
    return fact && !('type' in fact) ? fact : undefined
  }

  attachment(): RuntimeCommandBrokerAttachment {
    const session = this
    return Object.freeze({
      commandId: this.input.commandId,
      executionId: this.input.executionId,
      stdout: this.stdoutStream,
      stderr: this.stderrStream,
      get leaseTokenHash() {
        return session.currentLeaseTokenHash
      },
      get controlVersion() {
        return session.currentControlVersion
      },
      get brokerEventSequence() {
        return session.lastBrokerEventSequence
      },
      get leaseEpoch() {
        return session.currentLeaseEpoch
      },
      get ownershipState() {
        return session.currentOwnershipState
      },
      get brokerObservation() {
        return session.currentBrokerObservation
      },
      get observation() {
        return session.currentObservation
      },
      get targetProcessSpawnState() {
        return session.currentTargetProcessSpawnState
      },
      get foregroundDeadlineAtMs() {
        return session.currentForegroundDeadlineAtMs
      },
      get hardSafetyDeadlineAtMs() {
        return session.currentHardSafetyDeadlineAtMs
      },
      get backgroundLeaseDeadlineAtMs() {
        return session.currentBackgroundLeaseDeadlineAtMs
      },
      get spawnObservedFact() {
        return session.currentSpawnObservedEvent
      },
      get terminalFact() {
        return session.currentTerminalFact
      },
      get sandboxEvidence() {
        return session.currentSandboxEvidence
      },
      terminalSession: this.terminalSession,
      on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
        session.events.on(event, listener)
        if (event === 'spawn_observed' && session.currentSpawnObservedEvent) {
          const spawnObserved = session.currentSpawnObservedEvent
          queueMicrotask(() => {
            if (session.events.listeners(event).includes(listener)) listener(spawnObserved)
          })
        }
        if (event === 'terminal' && session.currentTerminalFact) {
          const terminal = session.currentTerminalFact
          queueMicrotask(() => {
            if (session.events.listeners(event).includes(listener)) listener(terminal)
          })
        }
        return () => session.events.off(event, listener)
      },
      handoff(receipt: RuntimeCommandBackgroundedReceipt) {
        return session.handoff(receipt)
      },
      status() {
        return session.status()
      },
      writeStdin(input: string | Buffer) {
        return session.writeStdin(input)
      },
      closeStdin() {
        return session.closeStdin()
      },
      resizeTerminal(input: Readonly<{ columns: number; rows: number }>) {
        return session.resizeTerminal(input)
      },
      extendBackgroundLease(deadlineAtMs: number) {
        return session.extendBackgroundLease(deadlineAtMs)
      },
      terminate(input: { reasonCode: string; force: boolean }) {
        return session.terminate(input)
      },
      shutdownOwner() {
        session.closeOwnerLifeline()
      },
    })
  }

  async handoff(receipt: RuntimeCommandBackgroundedReceipt) {
    this.assertAvailable()
    if (this.currentOwnershipState !== 'foreground_owned') {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    let control: ReturnType<typeof createRuntimeCommandBrokerHandoffControl>
    try {
      control = createRuntimeCommandBrokerHandoffControl({
        executionId: this.input.executionId,
        leaseToken: this.input.leaseToken,
        leaseEpoch: this.currentLeaseEpoch,
        receipt,
      })
      if (receipt.commandId !== this.input.commandId) throw new Error('command mismatch')
    } catch {
      throw clientError('runtime_command_broker_handoff_receipt_invalid')
    }
    const [, committed] = await this.sendAndWaitSequence('handoff', [
      (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'handoff_pending',
      (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'handoff_commit',
    ], control)
    if (
      !committed
      || committed.type !== 'control_accepted'
      || committed.requestType !== 'handoff_commit'
      || committed.controlVersion !== 4
      || committed.ownershipState !== 'background_owned'
      || committed.state !== 'background_owned'
      || committed.observation !== 'handoff_committed'
      || committed.backgroundLeaseDeadlineAtMs === undefined
    ) throw this.protocolMismatch()
    return committed as RuntimeCommandBrokerHandoffAcceptedEnvelope
  }

  async status(): Promise<RuntimeCommandBrokerEnvelope> {
    this.assertAvailable()
    const [response] = await this.sendAndWaitSequence('status', [
      (envelope) => envelope.type === 'status',
    ], { type: 'status', ...this.authentication() })
    if (!response) throw this.protocolMismatch()
    return response
  }

  async writeStdin(input: string | Buffer): Promise<{ accepted: true } & RuntimeCommandBrokerStdinAcceptedEnvelope> {
    this.assertAvailable()
    if (this.stdinClosed) throw clientError('runtime_command_broker_control_unavailable')
    const bytes = Buffer.isBuffer(input) ? Buffer.from(input) : Buffer.from(input, 'utf8')
    if (bytes.length === 0) {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    let accepted: RuntimeCommandBrokerStdinAcceptedEnvelope | undefined
    for (let offset = 0; offset < bytes.length; offset += MAX_STDIN_BYTES) {
      const chunk = bytes.subarray(offset, Math.min(offset + MAX_STDIN_BYTES, bytes.length))
      const [response] = await this.sendAndWaitSequence('stdin', [
        (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'stdin',
      ], {
        type: 'stdin',
        ...this.authentication(),
        inputBase64: chunk.toString('base64'),
      })
      if (!response || response.type !== 'control_accepted' || response.requestType !== 'stdin') {
        throw this.protocolMismatch()
      }
      accepted = response as RuntimeCommandBrokerStdinAcceptedEnvelope
    }
    return { accepted: true, ...accepted! }
  }

  async closeStdin(): Promise<void> {
    this.assertAvailable()
    if (this.stdinClosed) return
    const [response] = await this.sendAndWaitSequence('close_stdin', [
      (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'close_stdin',
    ], {
      type: 'close_stdin',
      ...this.authentication(),
    })
    if (!response || response.type !== 'control_accepted' || response.requestType !== 'close_stdin') {
      throw this.protocolMismatch()
    }
    this.stdinClosed = true
  }

  async resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void> {
    this.assertAvailable()
    if (this.terminalSession.type !== 'conpty') {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    let terminal: RuntimeCommandTerminalSession
    try {
      terminal = normalizeRuntimeCommandTerminalSession({
        type: 'conpty',
        columns: input.columns,
        rows: input.rows,
      })
    } catch {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    if (terminal.type !== 'conpty') throw clientError('runtime_command_broker_control_unavailable')
    const [response] = await this.sendAndWaitSequence('resize_terminal', [
      (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'resize_terminal',
    ], {
      type: 'resize_terminal',
      ...this.authentication(),
      columns: terminal.columns,
      rows: terminal.rows,
    })
    if (!response || response.type !== 'control_accepted' || response.requestType !== 'resize_terminal') {
      throw this.protocolMismatch()
    }
  }

  async extendBackgroundLease(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope> {
    this.assertAvailable()
    if (
      this.currentOwnershipState !== 'background_owned'
      || this.currentTargetProcessSpawnState !== 'started'
      || !Number.isSafeInteger(deadlineAtMs)
      || deadlineAtMs <= 0
    ) {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    const [response] = await this.sendAndWaitSequence('extend_lease', [
      (envelope) => envelope.type === 'control_accepted'
        && envelope.requestType === 'extend_lease'
        && envelope.backgroundLeaseDeadlineAtMs === deadlineAtMs,
    ], {
      type: 'extend_lease',
      ...this.authentication(),
      deadlineAtMs,
    })
    if (!response) throw this.protocolMismatch()
    return response
  }

  async terminate(input: { reasonCode: string; force: boolean }): Promise<RuntimeCommandBrokerEnvelope> {
    this.assertAvailable()
    if (!SAFE_REASON.test(input.reasonCode) || typeof input.force !== 'boolean') {
      throw clientError('runtime_command_broker_control_unavailable')
    }
    const [response] = await this.sendAndWaitSequence('terminate', [
      (envelope) => envelope.type === 'control_accepted' && envelope.requestType === 'terminate',
    ], {
      type: 'terminate',
      ...this.authentication(),
      reasonCode: input.reasonCode,
      force: input.force,
    })
    if (
      !response
      || response.type !== 'control_accepted'
      || response.requestType !== 'terminate'
      || response.ownershipState !== 'termination_requested'
    ) {
      throw this.protocolMismatch()
    }
    return response
  }

  disposeProtocolFailure(error: unknown): void {
    this.fail(
      error instanceof RuntimeCommandBrokerClientError
        ? error
        : clientError('runtime_command_broker_protocol_mismatch'),
      false,
    )
  }

  shutdownClient(): void {
    if (this.clientShutdown) return
    this.clientShutdown = true
    this.receiptReadController.abort(clientError('runtime_command_broker_control_unavailable'))
    this.rejectAll(clientError('runtime_command_broker_control_unavailable'))
    this.closeOwnerLifeline()
    this.stdoutStream.end()
    this.stderrStream.end()
    this.releaseSession()
    try {
      this.input.socket.destroy()
    } catch {
      // Main-process shutdown revokes only this transient channel. It never
      // controls the target process or manufactures an unknown/terminal fact.
    }
  }

  private authentication() {
    return {
      schemaVersion: 1 as const,
      executionId: this.input.executionId,
      leaseToken: this.input.leaseToken,
      leaseEpoch: this.currentLeaseEpoch,
    }
  }

  private sendAndWaitSequence(
    key: string,
    matchers: readonly EnvelopeMatcher[],
    value: unknown,
  ): Promise<readonly RuntimeCommandBrokerEnvelope[]> {
    this.assertAvailable()
    if (matchers.length === 0 || this.pending.has(key)) {
      return Promise.reject(clientError('runtime_command_broker_control_unavailable'))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(clientError('runtime_command_broker_control_unavailable'))
      }, this.input.responseTimeoutMs)
      timer.unref?.()
      const pending: PendingEnvelope = {
        key,
        matchers: [...matchers],
        received: [],
        index: 0,
        resolve,
        reject,
        timer,
      }
      this.pending.set(key, pending)
      try {
        this.send(value)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(error)
      }
    })
  }

  private send(value: unknown): void {
    this.assertAvailable()
    try {
      this.input.socket.write(encodeRuntimeCommandBrokerFrame(value, BROKER_CONTROL_MAX_BYTES))
    } catch {
      throw clientError('runtime_command_broker_control_unavailable')
    }
  }

  private receive(chunk: Buffer | string): void {
    if (this.failed || this.terminalObserved) return
    try {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (bytes.byteLength > 0) {
        this.receiveBuffer = Buffer.concat([this.receiveBuffer, bytes])
      }
      if (this.outputBackpressured) return
      while (this.receiveBuffer.length >= 4) {
        const length = this.receiveBuffer.readUInt32BE(0)
        if (length <= 0 || length > BROKER_CONTROL_MAX_BYTES) throw this.protocolMismatch()
        if (this.receiveBuffer.length < length + 4) return
        const frame = this.receiveBuffer.subarray(0, length + 4)
        this.receiveBuffer = this.receiveBuffer.subarray(length + 4)
        this.handleEnvelope(validateRuntimeCommandBrokerEnvelope(
          decodeRuntimeCommandBrokerFrame(frame, BROKER_CONTROL_MAX_BYTES),
          this.input.lifetime,
        ))
        if (this.outputBackpressured) return
      }
    } catch (error) {
      this.fail(
        error instanceof RuntimeCommandBrokerClientError ? error : this.protocolMismatch(),
        false,
      )
    }
  }

  private handleEnvelope(envelope: RuntimeCommandBrokerEnvelope): void {
    if (this.failed || this.terminalObserved) return
    this.validateWireIdentityAndOrder(envelope)
    const waiter = this.findWaiter(envelope)

    if (envelope.type === 'protocol_error') {
      const error = clientError(
        'runtime_command_broker_control_rejected',
        `Runtime command broker rejected control: ${envelope.reasonCode}.`,
      )
      // A target may exit before acknowledging any live process control.
      // Only the authenticated terminal can establish the outcome.
      const exitControlPending = ['close_stdin', 'terminate', 'handoff', 'extend_lease', 'stdin', 'resize_terminal']
        .some(key => this.pending.has(key))
      if (this.currentTargetProcessSpawnState === 'started' && (exitControlPending || this.socketLossRecoveryStarted)) {
        if (!this.socketLossRecoveryStarted) {
          this.socketLossRecoveryStarted = true
          // The authenticated-receipt read owns the bounded recovery timeout.
          for (const pending of this.pending.values()) clearTimeout(pending.timer)
          void this.recoverSocketLoss(false, error)
        }
      } else this.fail(error, false)
      return
    }

    if (!this.authenticated) {
      if (envelope.type === 'status' && waiter?.key === 'authentication') {
        this.validateAuthenticationStatus(envelope)
        this.authenticated = true
        this.applyEnvelope(envelope)
        for (const staged of this.stagedBeforeAuthentication) this.applyEnvelope(staged)
        this.stagedBeforeAuthentication.length = 0
        this.advanceWaiter(waiter, envelope)
        return
      }
      if (isPreAuthenticationBrokerFact(envelope)) {
        this.stagedBeforeAuthentication.push(envelope)
        return
      }
      throw this.protocolMismatch()
    }

    if ((envelope.type === 'status' || envelope.type === 'control_accepted') && !waiter) {
      throw this.protocolMismatch()
    }
    this.validateAgainstCurrentState(envelope)
    this.applyEnvelope(envelope)
    if (waiter) this.advanceWaiter(waiter, envelope)
  }

  private validateWireIdentityAndOrder(envelope: RuntimeCommandBrokerEnvelope): void {
    if (
      envelope.executionId !== this.input.executionId
      || envelope.commandId !== this.input.commandId
      || envelope.leaseTokenHash !== this.expectedLeaseTokenHash
      || envelope.brokerEventSequence <= this.lastBrokerEventSequence
      || envelope.controlVersion < this.lastWireControlVersion
    ) throw this.protocolMismatch()
    const epochAllowed = envelope.type === 'control_accepted' && envelope.requestType === 'handoff_commit'
      ? envelope.leaseEpoch === this.currentLeaseEpoch + 1
      : envelope.leaseEpoch === this.currentLeaseEpoch
    if (!epochAllowed) throw this.protocolMismatch()
    this.lastBrokerEventSequence = envelope.brokerEventSequence
    this.lastWireControlVersion = envelope.controlVersion
  }

  private validateAuthenticationStatus(envelope: RuntimeCommandBrokerStatusEnvelope): void {
    const validStart = this.input.mode === 'start'
      && envelope.ownershipState === 'foreground_owned'
      && (
        (
          envelope.observation === 'not_started'
          && envelope.targetProcessSpawnState === 'not_started'
          && envelope.deadlineAtMs === this.currentDeadlineAtMs
        )
        || (envelope.observation === 'target_spawn_observed' && envelope.targetProcessSpawnState === 'started')
      )
    const validReconnect = this.input.mode === 'reconnect'
      && envelope.targetProcessSpawnState === 'started'
      && Boolean(this.input.expectedControlVersions?.includes(envelope.controlVersion))
      && (
        (
          envelope.ownershipState === 'background_owned'
          && (envelope.observation === 'handoff_committed' || envelope.observation === 'lease_extended')
        )
        || (
          envelope.ownershipState === 'termination_requested'
          && envelope.observation === 'termination_requested'
        )
      )
    if (!validStart && !validReconnect) throw this.protocolMismatch()
  }

  private validateAgainstCurrentState(envelope: RuntimeCommandBrokerEnvelope): void {
    switch (envelope.type) {
      case 'status':
        if (
          envelope.controlVersion !== this.currentControlVersion
          || envelope.ownershipState !== this.currentOwnershipState
          || envelope.observation !== this.currentBrokerObservation
          || envelope.targetProcessSpawnState !== this.currentTargetProcessSpawnState
          || envelope.deadlineAtMs !== this.currentDeadlineAtMs
          || envelope.foregroundDeadlineAtMs !== this.currentForegroundDeadlineAtMs
          || envelope.hardSafetyDeadlineAtMs !== this.currentHardSafetyDeadlineAtMs
          || envelope.backgroundLeaseDeadlineAtMs !== this.currentBackgroundLeaseDeadlineAtMs
          || this.sandboxEvidenceConflicts(envelope.sandboxEvidence)
        ) throw this.protocolMismatch()
        return
      case 'target_started':
        if (
          this.currentControlVersion !== 1
          || this.currentOwnershipState !== 'foreground_owned'
          || this.currentTargetProcessSpawnState !== 'not_started'
        ) throw this.protocolMismatch()
        return
      case 'output':
        if (
          envelope.controlVersion !== this.currentControlVersion
          || envelope.ownershipState !== this.currentOwnershipState
          || envelope.observation !== this.currentBrokerObservation
          || (this.terminalSession.type === 'conpty' && envelope.stream !== 'stdout')
        ) throw this.protocolMismatch()
        return
      case 'control_accepted':
        this.validateAcceptedControlTransition(envelope)
        return
      case 'terminal':
      case 'unknown':
        if (
          (
            envelope.controlVersion !== this.currentControlVersion + 1
            && envelope.controlVersion !== this.currentControlVersion + 2
          )
          || this.sandboxEvidenceConflicts(envelope.sandboxEvidence)
        ) throw this.protocolMismatch()
        return
      case 'protocol_error':
        if (envelope.controlVersion !== this.currentControlVersion) throw this.protocolMismatch()
    }
  }

  private validateAcceptedControlTransition(envelope: RuntimeCommandBrokerControlAcceptedEnvelope): void {
    if (
      envelope.foregroundDeadlineAtMs !== this.currentForegroundDeadlineAtMs
      || envelope.hardSafetyDeadlineAtMs !== this.currentHardSafetyDeadlineAtMs
    ) throw this.protocolMismatch()
    switch (envelope.requestType) {
      case 'stdin':
      case 'close_stdin':
      case 'resize_terminal':
        if (
          envelope.controlVersion !== this.currentControlVersion
          || envelope.ownershipState !== this.currentOwnershipState
          || envelope.observation !== this.currentBrokerObservation
          || envelope.deadlineAtMs !== this.currentDeadlineAtMs
          || envelope.backgroundLeaseDeadlineAtMs !== this.currentBackgroundLeaseDeadlineAtMs
        ) throw this.protocolMismatch()
        return
      case 'extend_lease':
        if (
          envelope.controlVersion !== this.currentControlVersion + 1
          || envelope.ownershipState !== this.currentOwnershipState
          || envelope.ownershipState !== 'background_owned'
          || envelope.state !== 'background_owned'
          || envelope.observation !== 'lease_extended'
          || envelope.backgroundLeaseDeadlineAtMs === undefined
        ) throw this.protocolMismatch()
        return
      case 'terminate': {
        const expectedVersion = this.currentOwnershipState === 'termination_requested'
          ? this.currentControlVersion
          : this.currentControlVersion + 1
        if (
          envelope.controlVersion !== expectedVersion
          || envelope.deadlineAtMs !== this.currentDeadlineAtMs
          || envelope.backgroundLeaseDeadlineAtMs !== this.currentBackgroundLeaseDeadlineAtMs
        ) throw this.protocolMismatch()
        return
      }
      case 'handoff_pending':
        if (
          this.currentControlVersion !== 2
          || envelope.controlVersion !== 3
          || this.currentOwnershipState !== 'foreground_owned'
          || envelope.deadlineAtMs !== this.currentDeadlineAtMs
          || envelope.backgroundLeaseDeadlineAtMs !== undefined
        ) throw this.protocolMismatch()
        return
      case 'handoff_commit':
        if (
          this.currentControlVersion !== 3
          || envelope.controlVersion !== 4
          || this.currentOwnershipState !== 'foreground_owned'
          || envelope.leaseEpoch !== this.currentLeaseEpoch + 1
          || envelope.backgroundLeaseDeadlineAtMs === undefined
        ) throw this.protocolMismatch()
    }
  }

  private applyEnvelope(envelope: RuntimeCommandBrokerEnvelope): void {
    if (envelope.brokerEventSequence >= this.currentAppliedSequence) {
      this.currentAppliedSequence = envelope.brokerEventSequence
      this.currentLeaseTokenHash = envelope.leaseTokenHash
      this.currentControlVersion = envelope.controlVersion
      this.currentLeaseEpoch = envelope.leaseEpoch
      this.currentOwnershipState = envelope.ownershipState
      this.currentBrokerObservation = envelope.observation
      this.currentObservation = projectBrokerObservation(envelope.observation)
    }

    if (envelope.type === 'status') {
      this.currentTargetProcessSpawnState = envelope.targetProcessSpawnState
      this.currentDeadlineAtMs = envelope.deadlineAtMs
      this.currentForegroundDeadlineAtMs = envelope.foregroundDeadlineAtMs
      this.currentHardSafetyDeadlineAtMs = envelope.hardSafetyDeadlineAtMs
      this.currentBackgroundLeaseDeadlineAtMs = envelope.backgroundLeaseDeadlineAtMs
      this.adoptSandboxEvidence(envelope.sandboxEvidence)
    } else if (envelope.type === 'target_started') {
      if (
        this.currentTargetProcessSpawnState === 'started'
        && (
          envelope.deadlineAtMs !== this.currentDeadlineAtMs
          || envelope.foregroundDeadlineAtMs !== this.currentForegroundDeadlineAtMs
          || envelope.hardSafetyDeadlineAtMs !== this.currentHardSafetyDeadlineAtMs
          || this.currentBackgroundLeaseDeadlineAtMs !== undefined
        )
      ) throw this.protocolMismatch()
      this.currentTargetProcessSpawnState = 'started'
      this.currentDeadlineAtMs = envelope.deadlineAtMs
      this.currentForegroundDeadlineAtMs = envelope.foregroundDeadlineAtMs
      this.currentHardSafetyDeadlineAtMs = envelope.hardSafetyDeadlineAtMs
      this.currentBackgroundLeaseDeadlineAtMs = undefined
      this.adoptSandboxEvidence(envelope.sandboxEvidence)
      this.currentSpawnObservedEvent = envelope satisfies RuntimeCommandBrokerSpawnObservedEvent
      this.events.emit('spawn_observed', this.currentSpawnObservedEvent)
    } else if (envelope.type === 'output') {
      const bytes = Buffer.from(envelope.chunkBase64, 'base64')
      this.writeOutputWithBackpressure(envelope.stream, bytes)
    } else if (envelope.type === 'control_accepted') {
      this.currentDeadlineAtMs = envelope.deadlineAtMs
      this.currentForegroundDeadlineAtMs = envelope.foregroundDeadlineAtMs
      this.currentHardSafetyDeadlineAtMs = envelope.hardSafetyDeadlineAtMs
      this.currentBackgroundLeaseDeadlineAtMs = envelope.backgroundLeaseDeadlineAtMs
    } else if (envelope.type === 'terminal' || envelope.type === 'unknown') {
      this.adoptSandboxEvidence(envelope.sandboxEvidence)
      this.terminalObserved = true
      this.currentTerminalFact = envelope
      this.currentTargetProcessSpawnState = envelope.targetProcessSpawnState
      this.closeOwnerLifeline()
      this.stdoutStream.end()
      this.stderrStream.end()
      // Finish live requests now so their recorders can consume this terminal.
      // Authentication still needs its status when replaying staged startup facts.
      this.rejectAll(clientError('runtime_command_broker_control_unavailable'), 'authentication')
      this.events.emit('terminal', envelope)
      this.releaseSession()
    }
  }

  private writeOutputWithBackpressure(stream: 'stdout' | 'stderr', bytes: Buffer): void {
    const target = stream === 'stdout' ? this.stdoutStream : this.stderrStream
    if (target.write(bytes)) return
    if (this.outputBackpressured) throw this.protocolMismatch()
    this.outputBackpressured = true
    this.input.socket.pause()
    target.once('drain', () => {
      if (this.failed || this.terminalObserved || this.clientShutdown) return
      this.outputBackpressured = false
      // Parse frames already received in the last bounded socket chunk before
      // reopening the OS pipe. Parsing may immediately hit another saturated
      // output stream and pause again.
      this.receive(Buffer.alloc(0))
      if (!this.outputBackpressured && !this.failed && !this.terminalObserved) {
        this.input.socket.resume()
      }
    })
  }

  private findWaiter(envelope: RuntimeCommandBrokerEnvelope): PendingEnvelope | undefined {
    const matches = [...this.pending.values()].filter((waiter) => waiter.matchers[waiter.index]?.(envelope))
    if (matches.length > 1) throw this.protocolMismatch()
    return matches[0]
  }

  private advanceWaiter(waiter: PendingEnvelope, envelope: RuntimeCommandBrokerEnvelope): void {
    waiter.received.push(envelope)
    waiter.index += 1
    if (waiter.index === waiter.matchers.length) {
      clearTimeout(waiter.timer)
      this.pending.delete(waiter.key)
      waiter.resolve([...waiter.received])
    }
  }

  private handleSocketLoss(): void {
    if (
      this.clientShutdown
      || this.failed
      || this.terminalObserved
      || this.socketLossRecoveryStarted
    ) return
    this.socketLossRecoveryStarted = true
    for (const waiter of this.pending.values()) clearTimeout(waiter.timer)
    const foregroundOwnerLost = Boolean(this.input.ownerLifeline) && !this.ownerLifelineClosed
    if (foregroundOwnerLost) this.closeOwnerLifeline()
    void this.recoverSocketLoss(foregroundOwnerLost)
  }

  private async recoverSocketLoss(foregroundOwnerLost: boolean, rejectedControl?: RuntimeCommandBrokerClientError): Promise<void> {
    const requireStartupWindow = this.input.mode === 'start'
      && this.currentOwnershipState === 'foreground_owned'
      && this.currentBrokerObservation !== 'handoff_pending'
      && this.currentControlVersion <= 2
    const pendingHandoffVersion = this.pending.has('handoff')
      && this.currentTargetProcessSpawnState === 'started' && this.currentOwnershipState === 'foreground_owned'
      ? this.currentBrokerObservation === 'handoff_pending' ? this.currentControlVersion : this.currentControlVersion + 1
      : undefined
    const allowedControlVersions = requireStartupWindow && this.currentControlVersion <= 1
      ? [2, 3, 4]
      : [this.currentControlVersion + 1, this.currentControlVersion + 2]
    const terminal = await readTerminalReceiptUntil({
      retryWindowMs: Math.min(this.input.responseTimeoutMs, 1_250),
      readTimeoutMs: this.input.receiptReadTimeoutMs,
      signal: this.receiptReadController.signal,
      read: () => readExactTerminalReceipt({
        receiptPath: this.input.receiptPath,
        commandId: this.input.commandId,
        executionId: this.input.executionId,
        leaseToken: this.input.leaseToken,
        leaseEpoch: this.currentLeaseEpoch,
        allowedControlVersions,
        requireStartupWindow,
        pendingHandoffVersion,
        receiptReader: this.input.receiptReader,
      }),
    }).catch(error => { if (!this.clientShutdown) throw error; return undefined })
    if (this.clientShutdown) return
    if (terminal && !this.failed && !this.terminalObserved) {
      this.applyTerminalReceipt(terminal)
      return
    }
    const error = rejectedControl ?? clientError(
      foregroundOwnerLost
        ? 'runtime_command_broker_owner_lost'
        : 'runtime_command_broker_control_unavailable',
    )
    this.fail(error, true)
  }

  private applyTerminalReceipt(terminal: RuntimeCommandBrokerTerminalPayload): void {
    if (this.sandboxEvidenceConflicts(terminal.sandboxEvidence)) {
      this.fail(this.protocolMismatch(), false)
      return
    }
    this.adoptSandboxEvidence(terminal.sandboxEvidence)
    this.terminalObserved = true
    this.currentTerminalFact = terminal
    this.lastBrokerEventSequence = Math.max(this.lastBrokerEventSequence, terminal.brokerEventSequence)
    this.currentAppliedSequence = Math.max(this.currentAppliedSequence, terminal.brokerEventSequence)
    this.currentLeaseTokenHash = terminal.leaseTokenHash
    this.currentControlVersion = terminal.controlVersion
    this.currentLeaseEpoch = terminal.leaseEpoch
    this.currentOwnershipState = terminal.ownershipState
    this.currentBrokerObservation = terminal.observation
    this.currentObservation = projectBrokerObservation(terminal.observation)
    this.currentTargetProcessSpawnState = terminal.targetProcessSpawnState
    this.rejectAll(clientError('runtime_command_broker_control_unavailable'))
    this.closeOwnerLifeline()
    this.stdoutStream.end()
    this.stderrStream.end()
    this.events.emit('terminal', terminal)
    this.releaseSession()
    try {
      this.input.socket.destroy()
    } catch {
      // Receipt truth is already authenticated; no PID or process fallback is permitted.
    }
  }

  private sandboxEvidenceConflicts(evidence?: RuntimeCommandSandboxEvidence): boolean {
    return evidence !== undefined
      && this.currentSandboxEvidence !== undefined
      && !isDeepStrictEqual(evidence, this.currentSandboxEvidence)
  }

  private adoptSandboxEvidence(evidence?: RuntimeCommandSandboxEvidence): void {
    if (this.sandboxEvidenceConflicts(evidence)) throw this.protocolMismatch()
    if (evidence && this.input.mode === 'start') {
      const evidenceTerminalSession = runtimeCommandSandboxEvidenceTerminalSession(evidence)
      if (!evidenceTerminalSession
        || !sameRuntimeCommandTerminalSession(evidenceTerminalSession, this.terminalSession)) {
        throw this.protocolMismatch()
      }
    }
    if (evidence) this.currentSandboxEvidence = evidence
  }

  private fail(error: RuntimeCommandBrokerClientError, ownerLoss: boolean): void {
    if (this.clientShutdown || this.failed || this.terminalObserved) return
    const targetObservationLost = ownerLoss
      || (this.authenticated && this.currentTargetProcessSpawnState === 'started')
    this.failed = error
    this.currentOwnershipState = 'unknown'
    this.currentBrokerObservation = 'outcome_unknown'
    this.currentObservation = 'unknown'
    if (this.currentTargetProcessSpawnState !== 'started') {
      this.currentTargetProcessSpawnState = 'unknown'
    }
    this.rejectAll(error)
    this.closeOwnerLifeline()
    this.stdoutStream.end()
    this.stderrStream.end()
    if (targetObservationLost) {
      this.events.emit('owner_loss', {
        executionId: this.input.executionId,
        observation: 'unknown',
        reasonCode: error.code === 'runtime_command_broker_owner_lost'
          ? 'runtime_command_broker_owner_lost'
          : 'runtime_command_broker_control_unavailable',
      } satisfies RuntimeCommandBrokerOwnerLossEvent)
    }
    this.events.emit('error', error)
    this.releaseSession()
    try {
      this.input.socket.destroy()
    } catch {
      // The control channel is already unavailable. No process/PID fallback is permitted.
    }
  }

  private rejectAll(error: RuntimeCommandBrokerClientError, except?: string): void {
    for (const [key, waiter] of this.pending) {
      if (key === except) continue
      this.pending.delete(key)
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  private assertAvailable(): void {
    if (this.clientShutdown || this.failed || this.terminalObserved || this.input.socket.destroyed || this.socketLossRecoveryStarted) {
      throw this.failed ?? clientError('runtime_command_broker_control_unavailable')
    }
  }

  private releaseSession(): void {
    if (this.sessionReleased) return
    this.sessionReleased = true
    this.input.releaseSession()
  }

  closeOwnerLifeline(): void {
    if (!this.input.ownerLifeline || this.ownerLifelineClosed) return
    this.ownerLifelineClosed = true
    closeWritable(this.input.ownerLifeline)
    this.input.releaseOwnerLifeline?.()
  }

  private protocolMismatch(): RuntimeCommandBrokerClientError {
    return clientError('runtime_command_broker_protocol_mismatch')
  }
}

// Input normalization and Environment/Profile-preserving launch materialization
// live in a dedicated module so the client remains focused on session/control IO.
async function readExactStartupTerminalReceipt(input: {
  receiptPath: string
  commandId: string
  executionId: string
  leaseToken: string
  leaseEpoch: number
  receiptReader: (receiptPath: string) => Promise<Buffer>
}): Promise<RuntimeCommandBrokerTerminalPayload | undefined> {
  return readExactTerminalReceipt({
    ...input,
    allowedControlVersions: [2, 3, 4],
    requireStartupWindow: true,
  })
}

/**
 * Reads a broker receipt through a stable file handle without ever allocating
 * from attacker-controlled receipt length beyond the protocol ceiling. The
 * path and the opened object must remain the same regular, non-reparse file
 * for the entire read; any growth, replacement, metadata drift, or path race
 * fails closed and is treated as no trustworthy terminal receipt.
 */
export async function readBoundedRuntimeCommandBrokerReceipt(
  receiptPath: string,
  fileSystem: RuntimeCommandBrokerReceiptFileSystem
    = DEFAULT_RUNTIME_COMMAND_BROKER_RECEIPT_FILE_SYSTEM,
): Promise<Buffer> {
  const initialPathMetadata = await fileSystem.lstat(receiptPath)
  if (
    !initialPathMetadata.isFile()
    || initialPathMetadata.isSymbolicLink()
    || !Number.isSafeInteger(initialPathMetadata.size)
    || initialPathMetadata.size <= 0
    || initialPathMetadata.size > BROKER_CONTROL_MAX_BYTES
  ) throw new Error('runtime command broker receipt path is not a bounded regular file')

  const initialRealPath = await fileSystem.realpath(receiptPath)
  if (!sameWindowsPath(initialRealPath, receiptPath)) {
    throw new Error('runtime command broker receipt path crosses a reparse point')
  }

  const handle = await fileSystem.open(receiptPath)
  try {
    const handleMetadataBeforeRead = await handle.stat()
    if (
      !handleMetadataBeforeRead.isFile()
      || !sameRuntimeCommandBrokerFileSystemIdentity(
        initialPathMetadata,
        handleMetadataBeforeRead,
      )
    ) throw new Error('runtime command broker receipt identity changed before read')

    // The initial size has already been bounded to 64 KiB. Reading one extra
    // byte detects growth without the unbounded readFile allocation that this
    // reader replaces.
    const bytes = Buffer.alloc(initialPathMetadata.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (bytesRead === 0) break
      offset += bytesRead
    }

    const handleMetadataAfterRead = await handle.stat()
    const finalRealPath = await fileSystem.realpath(receiptPath)
    const finalPathMetadata = await fileSystem.lstat(receiptPath)
    if (
      offset !== initialPathMetadata.size
      || !handleMetadataAfterRead.isFile()
      || !finalPathMetadata.isFile()
      || finalPathMetadata.isSymbolicLink()
      || !sameWindowsPath(finalRealPath, receiptPath)
      || !sameRuntimeCommandBrokerFileSystemIdentity(
        initialPathMetadata,
        handleMetadataAfterRead,
      )
      || !sameRuntimeCommandBrokerFileSystemIdentity(
        initialPathMetadata,
        finalPathMetadata,
      )
    ) throw new Error('runtime command broker receipt changed during bounded read')

    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function readExactReconnectTerminalReceipt(input: {
  receiptPath: string
  commandId: string
  executionId: string
  leaseToken: string
  leaseEpoch: number
  controlVersion: number
  terminalControlVersions?: readonly number[]
  receiptReader: (receiptPath: string) => Promise<Buffer>
}): Promise<RuntimeCommandBrokerTerminalPayload | undefined> {
  return readExactTerminalReceipt({
    receiptPath: input.receiptPath,
    commandId: input.commandId,
    executionId: input.executionId,
    leaseToken: input.leaseToken,
    leaseEpoch: input.leaseEpoch,
    allowedControlVersions: input.terminalControlVersions
      ?? [input.controlVersion + 1, input.controlVersion + 2],
    receiptReader: input.receiptReader,
  })
}

async function readExactTerminalReceipt(input: {
  receiptPath: string
  commandId: string
  executionId: string
  leaseToken: string
  leaseEpoch: number
  allowedControlVersions: readonly number[]
  requireStartupWindow?: boolean
  pendingHandoffVersion?: number
  receiptReader: (receiptPath: string) => Promise<Buffer>
}): Promise<RuntimeCommandBrokerTerminalPayload | undefined> {
  try {
    const bytes = await input.receiptReader(input.receiptPath)
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > BROKER_CONTROL_MAX_BYTES) {
      return undefined
    }
    const payload = validateRuntimeCommandBrokerTerminalReceipt(
      JSON.parse(bytes.toString('utf8')) as unknown,
      input.leaseToken,
    )
    const committedHandoff = input.pendingHandoffVersion !== undefined
      && payload.finalStateKnown && payload.targetProcessSpawnState === 'started'
      && payload.leaseEpoch === input.leaseEpoch + 1
      && runtimeCommandCommittedHandoffTerminalVersions(input.pendingHandoffVersion).includes(payload.controlVersion)
    if (
      payload.commandId !== input.commandId
      || payload.executionId !== input.executionId
      || (!committedHandoff && (payload.leaseEpoch !== input.leaseEpoch || !input.allowedControlVersions.includes(payload.controlVersion)))
    ) return undefined
    if (input.requireStartupWindow && !committedHandoff) {
      const exactNotStarted = payload.controlVersion === 2
        // A failure before authentication has sequence 1. Once the broker has
        // emitted the authenticated status, a setup/spawn failure is the next
        // fact and has sequence 2. Both are exact, signed startup terminals.
        && (payload.brokerEventSequence === 1 || payload.brokerEventSequence === 2)
        && payload.ownershipState === 'settled'
        && payload.observation === 'terminal_observed'
        && payload.targetProcessSpawnState === 'not_started'
        && payload.finalStateKnown === true
      const exactStarted = (payload.controlVersion === 3 || payload.controlVersion === 4)
        && payload.ownershipState === 'settled'
        && payload.observation === 'terminal_observed'
        && payload.targetProcessSpawnState === 'started'
        && payload.finalStateKnown === true
      // Native spawning begins only after authenticated status event 1. If the
      // runner outcome then becomes unprovable before target_started, the state
      // machine moves control 1 -> 2 and signs that next fact as event 2.
      const exactUnknown = payload.controlVersion === 2
        && payload.brokerEventSequence === 2
        && payload.ownershipState === 'unknown'
        && payload.observation === 'outcome_unknown'
        && payload.targetProcessSpawnState === 'unknown'
        && payload.finalStateKnown === false
      if (!exactNotStarted && !exactStarted && !exactUnknown) return undefined
    }
    return payload
  } catch {
    return undefined
  }
}

async function readTerminalReceiptUntil(input: {
  /** A live worker may still publish its receipt. Restored commands read the existing receipt once. */
  retryWindowMs?: number
  readTimeoutMs?: number
  signal?: AbortSignal
  read: () => Promise<RuntimeCommandBrokerTerminalPayload | undefined>
}): Promise<RuntimeCommandBrokerTerminalPayload | undefined> {
  const deadline = input.retryWindowMs === undefined ? undefined : Date.now() + Math.max(0, Math.min(input.retryWindowMs, 1_250))
  for (;;) {
    input.signal?.throwIfAborted()
    const terminal = await new Promise<RuntimeCommandBrokerTerminalPayload | undefined>((resolve, reject) => {
      let readTimer: ReturnType<typeof scheduleTimeout> | undefined
      const cleanup = () => {
        if (readTimer) cancelTimeout(readTimer)
        input.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => { cleanup(); reject(input.signal?.reason) }
      input.signal?.addEventListener('abort', onAbort, { once: true })
      if (input.signal?.aborted) { onAbort(); return }
      if (input.readTimeoutMs !== undefined) readTimer = scheduleTimeout(() => {
        cleanup(); resolve(undefined)
      }, input.readTimeoutMs)
      void input.read().then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    })
    input.signal?.throwIfAborted()
    if (terminal) return terminal
    if (deadline === undefined || Date.now() >= deadline) return undefined
    await waitForReconnectRetry(Math.min(10, Math.max(1, deadline - Date.now())), input.signal)
  }
}

function createReceiptTerminalAttachment(
  terminal: RuntimeCommandBrokerTerminalPayload,
): RuntimeCommandBrokerAttachment {
  const events = new EventEmitter()
  events.on('error', () => undefined)
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdout.end()
  stderr.end()
  const unavailable = () => Promise.reject(clientError('runtime_command_broker_control_unavailable'))
  const terminalSession = terminal.sandboxEvidence
    ? runtimeCommandSandboxEvidenceTerminalSession(terminal.sandboxEvidence)
      ?? DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION
    : DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION
  return Object.freeze({
    commandId: terminal.commandId,
    executionId: terminal.executionId,
    stdout,
    stderr,
    leaseTokenHash: terminal.leaseTokenHash,
    controlVersion: terminal.controlVersion,
    brokerEventSequence: terminal.brokerEventSequence,
    leaseEpoch: terminal.leaseEpoch,
    ownershipState: terminal.ownershipState,
    brokerObservation: terminal.observation,
    observation: projectBrokerObservation(terminal.observation),
    targetProcessSpawnState: terminal.targetProcessSpawnState,
    terminalFact: terminal,
    ...(terminal.sandboxEvidence ? { sandboxEvidence: terminal.sandboxEvidence } : {}),
    terminalSession,
    on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
      events.on(event, listener)
      if (event === 'terminal') {
        queueMicrotask(() => {
          if (events.listeners(event).includes(listener)) listener(terminal)
        })
      }
      return () => events.off(event, listener)
    },
    handoff: unavailable,
    status: unavailable,
    writeStdin: unavailable,
    closeStdin: unavailable,
    resizeTerminal: unavailable,
    extendBackgroundLease: unavailable,
    terminate: unavailable,
    shutdownOwner() {
      // The worker has already exited; there is no live owner lifeline or PID fallback.
    },
  }) as RuntimeCommandBrokerAttachment
}

function defaultWorkerSpawner(
  executablePath: string,
  argv: readonly string[],
  options: RuntimeCommandBrokerWorkerSpawnOptions,
): RuntimeCommandBrokerWorkerHandle {
  return spawn(executablePath, [...argv], {
    shell: options.shell,
    windowsHide: options.windowsHide,
    stdio: [...options.stdio],
    env: { ...options.env },
  }) as unknown as RuntimeCommandBrokerWorkerHandle
}

export function createProductionRuntimeCommandBrokerPathResolver(options: {
  resourcesPath?: string
  moduleDir?: string
  localAppData?: string
  exists?: (candidate: string) => boolean
  isPackaged?: boolean
} = {}): RuntimeCommandBrokerPathResolver {
  const electronProcess = process as NodeJS.Process & {
    defaultApp?: boolean
    type?: string
  }
  const isPackaged = options.isPackaged
    ?? (electronProcess.type === 'browser' && electronProcess.defaultApp !== true)
  const resourcesPath = options.resourcesPath
    ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const moduleDir = options.moduleDir ?? __dirname
  const exists = options.exists ?? existsSync
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA ?? process.env.APPDATA
  const receiptDirectory = localAppData
    ? path.win32.join(localAppData, 'HongBaoShu', 'runtime-command-receipts')
    : undefined
  const packagedWorkerPath = resourcesPath
    ? path.win32.join(
        resourcesPath,
        'runtime-command-broker',
        `win32-${process.arch}`,
        'hbs-runtime-command-broker.exe',
      )
    : undefined
  const developmentCandidates = [
    path.resolve(
      moduleDir,
      `../../../../build/runtime-command-broker/win32-${process.arch}/hbs-runtime-command-broker.exe`,
    ),
    path.resolve(
      moduleDir,
      `../../build/runtime-command-broker/win32-${process.arch}/hbs-runtime-command-broker.exe`,
    ),
    path.resolve(
      moduleDir,
      `../build/runtime-command-broker/win32-${process.arch}/hbs-runtime-command-broker.exe`,
    ),
    path.resolve(
      moduleDir,
      '../../../../native/runtime-command-broker/target/release/hbs-runtime-command-broker.exe',
    ),
    path.resolve(
      moduleDir,
      '../../native/runtime-command-broker/target/release/hbs-runtime-command-broker.exe',
    ),
    path.resolve(
      moduleDir,
      '../native/runtime-command-broker/target/release/hbs-runtime-command-broker.exe',
    ),
  ]
  return {
    resolveWorkerPath() {
      if (isPackaged) {
        if (!packagedWorkerPath) {
          throw new Error('packaged runtime command broker path is unavailable')
        }
        // A packaged Host must never cross into a mutable source-tree binary.
        // Existence, canonical path, architecture and digest are verified by
        // prepareWorkerPath immediately before spawn.
        return packagedWorkerPath
      }
      return developmentCandidates.find(exists)
        ?? developmentCandidates[0]!
    },
    async prepareWorkerPath(workerPath) {
      return verifyRuntimeCommandBrokerWorker(workerPath, process.arch, {
        source: isPackaged ? 'packaged' : 'development',
        ...(isPackaged && resourcesPath
          ? { packagedAuthorityBase: resourcesPath }
          : {}),
      })
    },
    async revalidateWorkerPath(workerPath, authority) {
      if (!authority) throw new Error('runtime command broker prepared authority is unavailable')
      await verifyRuntimeCommandBrokerWorker(workerPath, process.arch, {
        source: authority.source,
        ...(authority.source === 'packaged' && resourcesPath
          ? { packagedAuthorityBase: resourcesPath }
          : {}),
        expectedAuthority: authority,
      })
    },
    prepareProtectedRunner: prepareWindowsCommandSandboxProtectedRunner,
    resolvePipeName(executionId) {
      return `${PIPE_PREFIX}${executionId}`
    },
    resolveReceiptPath(input) {
      if (!receiptDirectory) throw new Error('runtime command receipt storage is unavailable')
      return path.win32.join(
        receiptDirectory,
        `${input.commandId}--${input.executionId}.json`,
      )
    },
    async prepareReceiptPath(receiptPath) {
      if (!receiptDirectory || path.win32.dirname(receiptPath) !== receiptDirectory) {
        throw new Error('runtime command receipt path escaped fixed storage')
      }
      await mkdir(receiptDirectory, { recursive: true })
      const metadata = await lstat(receiptDirectory)
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error('runtime command receipt directory is not a trusted directory')
      }
      const resolvedDirectory = await realpath(receiptDirectory)
      if (path.win32.normalize(resolvedDirectory).toLowerCase()
        !== path.win32.normalize(receiptDirectory).toLowerCase()) {
        throw new Error('runtime command receipt directory crosses a reparse point')
      }
    },
  }
}

function sameWindowsPath(left: string, right: string): boolean {
  const normalize = (value: string) => path.win32.normalize(value)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase()
  return normalize(left) === normalize(path.win32.resolve(right))
}

const WORKER_DIAGNOSTIC_MAX_BYTES = 4 * 1024
const WORLD_WRITABLE_AUDIT_DIAGNOSTIC =
  /^runtime_sandbox_world_writable_audit_incomplete probe_failures=\d{1,10} truncated=(?:true|false)$/
const publishedWorldWritableAuditDiagnostics = new Set<string>()

/**
 * Broker stderr is not an authority channel. Drain it, but project only the
 * fixed, path-free audit diagnostic that Main can safely retain in its logs.
 */
function observeSafeWorkerDiagnostics(stream: Readable | null | undefined): void {
  if (!stream) return
  let pending = ''
  let retainedBytes = 0
  const publish = (line: string) => {
    const normalized = line.trim()
    if (
      WORLD_WRITABLE_AUDIT_DIAGNOSTIC.test(normalized)
      && !publishedWorldWritableAuditDiagnostics.has(normalized)
    ) {
      // Every restricted command gets a fresh native worker and therefore a
      // fresh audit. Keep that safety check per launch, but avoid repeating an
      // identical path-free diagnostic for every command in the Main log.
      publishedWorldWritableAuditDiagnostics.add(normalized)
      console.warn('[RuntimeCommandBroker] Windows sandbox audit incomplete:', normalized)
    }
  }
  stream.on('data', (chunk: Buffer | string) => {
    if (retainedBytes >= WORKER_DIAGNOSTIC_MAX_BYTES) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    const retained = bytes.subarray(0, WORKER_DIAGNOSTIC_MAX_BYTES - retainedBytes)
    retainedBytes += retained.length
    pending += retained.toString('utf8')
    while (true) {
      const newline = pending.indexOf('\n')
      if (newline < 0) break
      publish(pending.slice(0, newline).replace(/\r$/u, ''))
      pending = pending.slice(newline + 1)
    }
  })
  stream.once('end', () => publish(pending))
}

function sameRuntimeCommandBrokerFileSystemIdentity(left: Stats, right: Stats): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.birthtimeMs === right.birthtimeMs
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
}

function defaultPathResolver(): RuntimeCommandBrokerPathResolver {
  return createProductionRuntimeCommandBrokerPathResolver()
}

async function connectNamedPipe(pipeName: string, signal?: AbortSignal): Promise<Duplex> {
  const deadlineAt = Date.now() + 5_000
  let lastError: Error | undefined
  while (Date.now() < deadlineAt) {
    if (signal?.aborted) throw reconnectAbortedError()
    try {
      return await connectNamedPipeOnce(pipeName, signal)
    } catch (error) {
      if (signal?.aborted) throw reconnectAbortedError()
      lastError = error instanceof Error ? error : new Error('named pipe connection failed')
      await waitForReconnectRetry(10, signal)
    }
  }
  throw lastError ?? new Error('named pipe connection timed out')
}

async function connectNamedPipeOnce(pipeName: string, signal?: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipeName)
    let settled = false
    const cleanup = () => {
      socket.off('error', onError)
      socket.off('connect', onConnect)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onError = (error: Error) => {
      fail(error)
    }
    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onAbort = () => {
      fail(reconnectAbortedError())
    }
    socket.once('error', onError)
    socket.once('connect', onConnect)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

function waitForReconnectRetry(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(reconnectAbortedError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(reconnectAbortedError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function reconnectAbortedError(): Error {
  return new Error('runtime command broker reconnect aborted')
}

async function raceWorkerStartup(
  worker: RuntimeCommandBrokerWorkerHandle,
  connection: Promise<Duplex>,
): Promise<Duplex> {
  const workerFailure = new Promise<never>((_resolve, reject) => {
    worker.once('error', (error) => reject(clientError(
      'runtime_command_broker_worker_spawn_failed',
      `Runtime command broker worker could not start: ${safeErrorName(error)}.`,
    )))
    worker.once('exit', (exitCode, signal) => reject(clientError(
      'runtime_command_broker_worker_spawn_failed',
      `Runtime command broker worker exited before control connection (${exitCode ?? 'unknown'}/${signal ?? 'none'}).`,
    )))
  })
  return Promise.race([connection, workerFailure])
}

function validateLeaseToken(value: unknown): string {
  if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== value) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  return value
}

function validatePipeName(
  value: unknown,
  executionId: string,
  errorCode: 'runtime_command_broker_bootstrap_invalid' | 'runtime_command_broker_reconnect_invalid',
): string {
  const expected = `${PIPE_PREFIX}${executionId}`
  if (
    typeof value !== 'string'
    || value !== expected
    || value.length > 240
  ) throw clientError(errorCode)
  return value
}

function validateWindowsAbsolutePath(
  value: unknown,
  code: RuntimeCommandBrokerClientErrorCode,
): string {
  if (typeof value !== 'string' || !path.win32.isAbsolute(value) || value.includes('\0')) {
    throw clientError(code)
  }
  return value
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  return value as number
}

function normalizeResponseTimeout(value: number | undefined): number {
  return Number.isSafeInteger(value) && typeof value === 'number' && value > 0
    ? Math.min(value, 60_000)
    : DEFAULT_RESPONSE_TIMEOUT_MS
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function safeErrorName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name
  return 'technical_failure'
}

function clientError(
  code: RuntimeCommandBrokerClientErrorCode,
  message: string = code,
  targetProcessSpawnState?: 'not_started' | 'unknown',
): RuntimeCommandBrokerClientError {
  return new RuntimeCommandBrokerClientError(code, message, targetProcessSpawnState)
}

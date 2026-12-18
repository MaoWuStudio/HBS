// SPDX-License-Identifier: MPL-2.0
import { randomBytes as cryptoRandomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'

import type {
  RuntimeCommandBackgroundedReceipt,
  RuntimeCommandExecutionLeaseBinding,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import {
  RuntimeCommandBrokerClientError,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  createRuntimeCommandBrokerClient,
  type RuntimeCommandBrokerAttachment,
  type RuntimeCommandBrokerClient,
  type RuntimeCommandBrokerSpawnObservedEvent,
  type RuntimeCommandBrokerTerminalFact,
  type RuntimeCommandSandboxPolicyRootAuthority,
  type RuntimeCommandSandboxLaunch,
} from './runtime-command-broker-client'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import type { SandboxCommandTerminationReason } from './sandbox-command-supervisor'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import {
  normalizeRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'
import {
  getRuntimeCommandExecutionSupervisor,
  type RuntimeCommandExecutionAttachment,
  type RuntimeCommandExecutionSupervisor,
} from './runtime-command-execution-supervisor'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from './runtime-command-authorization-deadline'

export interface RuntimeCommandJobHandle {
  readonly commandId: string
  readonly executionId: string
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly terminalObserved: boolean
  readonly completion: Promise<Readonly<RuntimeCommandJobTerminal>>
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminalSession: RuntimeCommandTerminalSession
  /** Authenticated start truth; `unknown` is never promoted to a started fact. */
  readonly targetProcessSpawnState: 'started' | 'unknown'
  /** Authenticated target-start budget; absent only when observation was lost. */
  readonly foregroundDeadlineAtMs?: number
  /** Authenticated immutable Host safety deadline; absent only when observation was lost. */
  readonly hardSafetyDeadlineAtMs?: number
  /** Current authenticated background ownership lease, once handoff commits. */
  readonly backgroundLeaseDeadlineAtMs?: number
  writeStdin(data: string | Uint8Array): Promise<void>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
  handoff(receipt: RuntimeCommandBackgroundedReceipt): Promise<number>
  terminate(reason: SandboxCommandTerminationReason): Promise<void>
  extendBackgroundLease(deadlineAtMs: number): Promise<number>
}

export type RuntimeCommandJobTerminal =
  | Readonly<{
      targetProcessSpawnState: 'not_started' | 'started'
      targetProcessFinalStateKnown: true
      exitCode: number | null
      signal: string | null
      /** Authenticated broker diagnostics; optional for test and alternate clients. */
      reasonCode?: string
      windowsErrorCode?: number
      setupIssueCodes?: readonly string[]
    }>
  | Readonly<{
      targetProcessSpawnState: 'started' | 'unknown'
      targetProcessFinalStateKnown: false
      exitCode: null
      signal: null
      reasonCode: string
      windowsErrorCode?: number
      setupIssueCodes?: readonly string[]
    }>

export interface RuntimeCommandJobRequest {
  readonly commandId: string
  readonly executionId: string
  readonly executablePath: string
  readonly targetExecutablePath: string
  readonly argv: readonly string[]
  readonly cwd: string
  /** Host-only one-shot approval deadline. Baseline requests omit it. */
  readonly authorizationExpiresAtMs?: number
  readonly authorizationExpiresAtUptimeMs?: number
  readonly sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  readonly environment: Readonly<Record<string, string>>
  readonly foregroundTimeoutMs: number
  readonly backgroundLeaseMs: number
  readonly hardSafetyTimeoutMs: number
  readonly maxOutputBytes: number
  readonly sandboxLaunch?: RuntimeCommandSandboxLaunch
  /** Host-owned terminal selection; omitted input canonicalizes to closed pipes. */
  readonly terminalSession?: RuntimeCommandTerminalSession
  /** Durable fact/control credential. Provider-neutral production always supplies it. */
  readonly executionControl?: RuntimeCommandExecutionLeaseBinding
  /** Test seam; production resolves the shared control-plane supervisor. */
  readonly executionSupervisor?: RuntimeCommandExecutionSupervisor
  /** Test-only seam. Production always resolves the versioned command broker. */
  readonly brokerClient?: RuntimeCommandBrokerClient
  readonly now?: () => number
  readonly uptimeNow?: () => number
  readonly randomBytes?: () => Buffer
}

/**
 * Runs a Host-authorized command through the dedicated runtime broker. The
 * caller owns profile selection; this client provides process lifecycle only.
 *
 * The broker creates the target suspended with an atomically assigned Job,
 * verifies executable identity before resume, bounds output, enforces the
 * deadline, and emits an authenticated terminal receipt. Restricted launches
 * follow Codex's root-settled lifecycle: cancellation/timeout kills the Job,
 * while a normal root exit preserves descendants and the v2 receipt stops
 * claiming their post-exit containment. Closing the Host owner lifeline is the
 * recovery fallback while execution is live; this client never discovers or
 * terminates a target by PID.
 */
export async function launchNativeRuntimeCommandJob(
  input: Readonly<RuntimeCommandJobRequest>,
): Promise<RuntimeCommandJobHandle> {
  const now = (input.now ?? Date.now)()
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error('runtime_command_broker_clock_invalid')
  }
  const authorizationExpiresAtMs = input.authorizationExpiresAtMs
  const authorizationExpiresAtUptimeMs = input.authorizationExpiresAtUptimeMs
  if (
    (authorizationExpiresAtMs === undefined) !== (authorizationExpiresAtUptimeMs === undefined)
    || (
      authorizationExpiresAtMs !== undefined
      && (
        !Number.isSafeInteger(authorizationExpiresAtMs)
        || authorizationExpiresAtMs <= 0
        || !Number.isSafeInteger(authorizationExpiresAtUptimeMs)
        || authorizationExpiresAtUptimeMs! <= 0
      )
    )
  ) {
    throw commandJobStartError('hbs_command_launch_authorization_invalid', 'not_started')
  }
  if (
    authorizationExpiresAtMs !== undefined
    && !isRuntimeCommandAuthorizationDeadlineCurrent({
      wallClockExpiresAtMs: authorizationExpiresAtMs,
      uptimeExpiresAtMs: authorizationExpiresAtUptimeMs,
      wallClockNowMs: now,
      uptimeNowMs: (input.uptimeNow ?? readRuntimeCommandSystemUptimeMs)(),
    })
  ) {
    throw commandJobStartError('hbs_command_authorization_expired', 'not_started')
  }
  const foregroundTimeoutMs = Math.floor(input.foregroundTimeoutMs)
  const backgroundLeaseMs = Math.floor(input.backgroundLeaseMs)
  const hardSafetyTimeoutMs = Math.floor(input.hardSafetyTimeoutMs)
  if (
    !Number.isSafeInteger(foregroundTimeoutMs)
    || foregroundTimeoutMs <= 0
    || foregroundTimeoutMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
  ) throw new Error('runtime_command_broker_foreground_timeout_invalid')
  if (
    !Number.isSafeInteger(backgroundLeaseMs)
    || backgroundLeaseMs <= 0
    || backgroundLeaseMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
  ) throw new Error('runtime_command_broker_background_lease_invalid')
  if (
    !Number.isSafeInteger(hardSafetyTimeoutMs)
    || hardSafetyTimeoutMs <= 0
    || hardSafetyTimeoutMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
    || hardSafetyTimeoutMs < backgroundLeaseMs
  ) throw new Error('runtime_command_broker_hard_safety_timeout_invalid')
  const deadlineAtMs = now + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS
  if (!Number.isSafeInteger(deadlineAtMs)) {
    throw new Error('runtime_command_broker_clock_invalid')
  }
  const terminalSession = normalizeRuntimeCommandTerminalSession(input.terminalSession)
  let ownedClient: RuntimeCommandBrokerClient | undefined
  let attachment: RuntimeCommandBrokerAttachment | RuntimeCommandExecutionAttachment
  if (input.executionControl) {
    if (input.executionControl.executionId !== input.executionId) {
      throw commandJobStartError('runtime_command_execution_credential_invalid', 'not_started')
    }
    const supervisor = input.executionSupervisor ?? getRuntimeCommandExecutionSupervisor()
    if (!supervisor) {
      throw commandJobStartError(
        'runtime_command_execution_supervisor_unavailable',
        'not_started',
      )
    }
    const supervised = await supervisor.start({
      commandId: input.commandId,
      executionControl: input.executionControl,
      executablePath: input.executablePath,
      targetExecutablePath: input.targetExecutablePath,
      argv: input.argv,
      cwd: input.cwd,
      ...(authorizationExpiresAtMs === undefined
        ? {}
        : { authorizationExpiresAtMs, authorizationExpiresAtUptimeMs }),
      ...(input.sandboxPolicyRootAuthorities === undefined
        ? {}
        : { sandboxPolicyRootAuthorities: input.sandboxPolicyRootAuthorities }),
      env: input.environment,
      foregroundTimeoutMs,
      backgroundLeaseMs,
      hardSafetyTimeoutMs,
      deadlineAtMs,
      maxOutputBytes: input.maxOutputBytes,
      sandboxLaunch: input.sandboxLaunch,
      terminalSession,
    })
    if (!supervised.ok) {
      throw Object.assign(
        commandJobStartError(
          supervised.brokerErrorCode ?? supervised.reasonCode,
          supervised.targetProcessSpawnState,
        ),
        {
          executionId: supervised.executionId,
          supervisorCause: supervised.cause,
        },
      )
    }
    attachment = supervised.attachment
  } else {
    if (input.executionSupervisor) {
      throw commandJobStartError('runtime_command_execution_credential_invalid', 'not_started')
    }
    const client = input.brokerClient ?? createRuntimeCommandBrokerClient()
    ownedClient = client
    const leaseBytes = (input.randomBytes ?? (() => cryptoRandomBytes(32)))()
    if (!Buffer.isBuffer(leaseBytes) || leaseBytes.length !== 32) {
      throw commandJobStartError('runtime_command_broker_credential_invalid', 'not_started')
    }
    const leaseToken = leaseBytes.toString('base64')
    attachment = await client.start({
      commandId: input.commandId,
      executionId: input.executionId,
      leaseToken,
      leaseEpoch: 1,
      executablePath: input.executablePath,
      targetExecutablePath: input.targetExecutablePath,
      argv: input.argv,
      cwd: input.cwd,
      ...(authorizationExpiresAtMs === undefined
        ? {}
        : { authorizationExpiresAtMs, authorizationExpiresAtUptimeMs }),
      ...(input.sandboxPolicyRootAuthorities === undefined
        ? {}
        : { sandboxPolicyRootAuthorities: input.sandboxPolicyRootAuthorities }),
      env: input.environment,
      foregroundTimeoutMs,
      backgroundLeaseMs,
      hardSafetyTimeoutMs,
      deadlineAtMs,
      maxOutputBytes: input.maxOutputBytes,
      sandboxLaunch: input.sandboxLaunch,
      terminalSession,
    })
  }

  let settled = false
  let targetStarted = false
  let foregroundDeadlineAtMs: number | undefined
  let hardSafetyDeadlineAtMs: number | undefined
  let backgroundLeaseDeadlineAtMs: number | undefined
  let resolveStarted!: () => void
  let rejectStarted!: (reason: unknown) => void
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve
    rejectStarted = reject
  })
  let resolveCompletion!: (value: Readonly<RuntimeCommandJobTerminal>) => void
  let rejectCompletion!: (reason: unknown) => void
  const completion = new Promise<Readonly<RuntimeCommandJobTerminal>>(
    (resolve, reject) => {
      resolveCompletion = resolve
      rejectCompletion = reject
    },
  )

  const unsubscribers: Array<() => void> = []
  const cleanup = () => {
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
    ownedClient?.shutdownOwner()
  }
  const fail = (
    reason: string,
    diagnostics?: Readonly<{
      windowsErrorCode?: number
      setupIssueCodes: readonly string[]
      targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
      targetProcessFinalStateKnown?: boolean
    }>,
  ) => {
    if (settled) return
    settled = true
    const error = Object.assign(new Error(reason), {
      reasonCode: reason,
      ...(diagnostics?.windowsErrorCode === undefined
        ? {}
        : { windowsErrorCode: diagnostics.windowsErrorCode }),
      ...(!diagnostics || diagnostics.setupIssueCodes.length === 0
        ? {}
        : { setupIssueCodes: Object.freeze([...diagnostics.setupIssueCodes]) }),
      ...(diagnostics?.targetProcessSpawnState
        ? { targetProcessSpawnState: diagnostics.targetProcessSpawnState }
        : {}),
      ...(diagnostics?.targetProcessFinalStateKnown === undefined
        ? {}
        : { targetProcessFinalStateKnown: diagnostics.targetProcessFinalStateKnown }),
      ...(input.executionControl ? { executionControlLifecycleRecorded: true } : {}),
    })
    if (!targetStarted) rejectStarted(error)
    rejectCompletion(error)
    cleanup()
  }
  const settleUnknown = (
    reasonCode: string,
    targetProcessSpawnState: 'started' | 'unknown',
    diagnostics?: Readonly<{
      windowsErrorCode?: number
      setupIssueCodes?: readonly string[]
    }>,
  ) => {
    if (settled) return
    settled = true
    resolveCompletion(Object.freeze({
      targetProcessSpawnState,
      targetProcessFinalStateKnown: false,
      exitCode: null,
      signal: null,
      reasonCode,
      ...(diagnostics?.windowsErrorCode === undefined
        ? {}
        : { windowsErrorCode: diagnostics.windowsErrorCode }),
      ...(!diagnostics?.setupIssueCodes || diagnostics.setupIssueCodes.length === 0
        ? {}
        : { setupIssueCodes: Object.freeze([...diagnostics.setupIssueCodes]) }),
    }))
    cleanup()
  }
  const observeTerminal = (value: RuntimeCommandBrokerTerminalFact) => {
    if (settled) return
    const terminal = readTerminal(value)
    if (!terminal) {
      fail('runtime_command_broker_terminal_invalid')
      return
    }
    if (terminal.targetProcessSpawnState === 'started' && !targetStarted) {
      targetStarted = true
      resolveStarted()
    }
    if (!terminal.finalStateKnown) {
      const reasonCode = terminal.reasonCode || 'runtime_command_broker_outcome_unknown'
      if (targetStarted || terminal.targetProcessSpawnState !== 'not_started') {
        // A signed unknown terminal can be recovered after the target_started
        // event was lost with the control channel. Resolve only the internal
        // launch gate; the returned terminal continues to say `unknown` and
        // must never be projected as a confirmed start or retried.
        if (!targetStarted) resolveStarted()
        settleUnknown(
          reasonCode,
          terminal.targetProcessSpawnState === 'started' ? 'started' : 'unknown',
          terminal,
        )
      } else {
        fail(reasonCode, {
          ...terminal,
          targetProcessFinalStateKnown: false,
        })
      }
      return
    }
    if (!targetStarted) {
      fail(terminal.reasonCode || 'runtime_command_broker_target_not_started', {
        ...terminal,
        targetProcessFinalStateKnown: terminal.finalStateKnown,
      })
      return
    }
    settled = true
    resolveCompletion(Object.freeze({
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      exitCode: terminal.exitCode,
      signal: terminal.signal ?? terminalSignalFromReason(terminal.reasonCode),
      reasonCode: terminal.reasonCode,
      ...(terminal.windowsErrorCode === undefined
        ? {}
        : { windowsErrorCode: terminal.windowsErrorCode }),
      ...(terminal.setupIssueCodes.length === 0
        ? {}
        : { setupIssueCodes: Object.freeze([...terminal.setupIssueCodes]) }),
    }))
    cleanup()
  }

  unsubscribers.push(
    attachment.on('spawn_observed', (value) => {
      if (settled || targetStarted) return
      const observed = value as RuntimeCommandBrokerSpawnObservedEvent
      if (
        observed?.type !== 'target_started'
        || !Number.isSafeInteger(observed.foregroundDeadlineAtMs)
        || observed.foregroundDeadlineAtMs <= 0
        || !Number.isSafeInteger(observed.hardSafetyDeadlineAtMs)
        || observed.hardSafetyDeadlineAtMs <= 0
      ) {
        fail('runtime_command_broker_target_started_invalid')
        return
      }
      foregroundDeadlineAtMs = observed.foregroundDeadlineAtMs
      hardSafetyDeadlineAtMs = observed.hardSafetyDeadlineAtMs
      targetStarted = true
      resolveStarted()
    }),
    attachment.on('terminal', (value) => observeTerminal(value as RuntimeCommandBrokerTerminalFact)),
    attachment.on('owner_loss', (value) => {
      const reasonCode = readReasonCode(value) ?? 'runtime_command_broker_owner_lost'
      // The broker client emits owner_loss only when target observation was
      // lost (including the startup window). Absence of a locally delivered
      // target_started event is not evidence that the command never ran.
      if (!targetStarted) resolveStarted()
      settleUnknown(reasonCode, targetStarted ? 'started' : 'unknown')
    }),
    attachment.on('error', (value) => {
      const reasonCode = readReasonCode(value) ?? 'runtime_command_broker_control_unavailable'
      if (targetStarted) settleUnknown(reasonCode, 'started')
      else fail(reasonCode)
    }),
  )

  try {
    await started
  } catch (error) {
    await completion.catch(() => undefined)
    throw error
  }

  let handoff: Promise<number> | undefined
  let termination: Promise<void> | undefined
  return Object.freeze({
    commandId: attachment.commandId,
    executionId: attachment.executionId,
    stdout: attachment.stdout,
    stderr: attachment.stderr,
    ...(attachment.sandboxEvidence ? { sandboxEvidence: attachment.sandboxEvidence } : {}),
    terminalSession,
    targetProcessSpawnState: targetStarted ? 'started' : 'unknown',
    get foregroundDeadlineAtMs() {
      return foregroundDeadlineAtMs
    },
    get hardSafetyDeadlineAtMs() {
      return hardSafetyDeadlineAtMs
    },
    get backgroundLeaseDeadlineAtMs() {
      return backgroundLeaseDeadlineAtMs
    },
    get terminalObserved() { return settled },
    completion,
    writeStdin: async (data: string | Uint8Array) => {
      if (settled) throw new Error('sandbox_command_not_running')
      const input = typeof data === 'string' ? data : Buffer.from(data)
      await attachment.writeStdin(input)
    },
    closeStdin: async () => {
      if (settled) throw new Error('sandbox_command_not_running')
      await attachment.closeStdin()
    },
    resizeTerminal: async (size: Readonly<{ columns: number; rows: number }>) => {
      if (settled) throw new Error('sandbox_command_not_running')
      await attachment.resizeTerminal(size)
    },
    extendBackgroundLease: async (deadlineAtMs: number) => {
      if (settled) throw new Error('sandbox_command_not_running')
      const accepted = await attachment.extendBackgroundLease(deadlineAtMs)
      if (accepted.type !== 'control_accepted'
        || accepted.requestType !== 'extend_lease'
        || accepted.backgroundLeaseDeadlineAtMs !== deadlineAtMs) {
        throw new Error('runtime_command_broker_background_lease_invalid')
      }
      backgroundLeaseDeadlineAtMs = deadlineAtMs
      return deadlineAtMs
    },
    handoff: async (receipt: RuntimeCommandBackgroundedReceipt) => {
      if (settled) throw new Error('sandbox_command_not_running')
      handoff ??= attachment.handoff(receipt)
        .then((accepted) => {
          backgroundLeaseDeadlineAtMs = accepted.backgroundLeaseDeadlineAtMs
          return accepted.backgroundLeaseDeadlineAtMs
        })
      return await handoff
    },
    terminate: async (reason: SandboxCommandTerminationReason) => {
      if (settled) {
        await completion.then(() => undefined, () => undefined)
        return
      }
      if (!termination) {
        termination = attachment.terminate({
          reasonCode: normalizeTerminationReason(reason),
          force: reason === 'host_shutdown' || reason === 'output_limit',
        }).then(() => completion).then(() => undefined)
      }
      try {
        await termination
      } catch (error) {
        if (!settled) throw error
        await completion
      }
    },
  })
}

function readTerminal(value: RuntimeCommandBrokerTerminalFact): {
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
  reasonCode: string
  exitCode: number | null
  signal: string | null
  windowsErrorCode?: number
  setupIssueCodes: readonly string[]
} | null {
  if (!value || typeof value !== 'object') return null
  const record = value as unknown as Record<string, unknown>
  const targetProcessSpawnState = record.targetProcessSpawnState
  if (
    targetProcessSpawnState !== 'not_started'
    && targetProcessSpawnState !== 'started'
    && targetProcessSpawnState !== 'unknown'
  ) return null
  if (
    typeof record.finalStateKnown !== 'boolean'
    || typeof record.reasonCode !== 'string'
    || (record.exitCode !== null && (
      typeof record.exitCode !== 'number'
      || !Number.isSafeInteger(record.exitCode)
    ))
    || (record.signal !== null && typeof record.signal !== 'string')
    || (record.windowsErrorCode !== undefined && (
      typeof record.windowsErrorCode !== 'number'
      || !Number.isSafeInteger(record.windowsErrorCode)
      || record.windowsErrorCode < 0
    ))
  ) return null
  const setupIssueCodes = record.setupIssueCodes === undefined
    ? []
    : Array.isArray(record.setupIssueCodes)
      && record.setupIssueCodes.length <= 32
      && record.setupIssueCodes.every((value) => (
        typeof value === 'string' && /^[a-z][a-z0-9_]{2,127}$/.test(value)
      ))
      ? record.setupIssueCodes as string[]
      : null
  if (!setupIssueCodes) return null
  if (
    (targetProcessSpawnState === 'not_started' && (
      record.finalStateKnown !== true
      || record.exitCode !== null
      || record.signal !== null
    ))
    || (targetProcessSpawnState === 'unknown' && record.finalStateKnown !== false)
    || (record.finalStateKnown === false && (
      record.exitCode !== null
      || record.signal !== null
    ))
  ) return null
  return {
    targetProcessSpawnState,
    finalStateKnown: record.finalStateKnown,
    reasonCode: record.reasonCode,
    exitCode: record.exitCode as number | null,
    signal: record.signal as string | null,
    ...(record.windowsErrorCode === undefined
      ? {}
      : { windowsErrorCode: record.windowsErrorCode as number }),
    setupIssueCodes: Object.freeze([...setupIssueCodes]),
  }
}

function readReasonCode(value: unknown): string | undefined {
  if (value instanceof RuntimeCommandBrokerClientError) return value.code
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const candidate = typeof record.reasonCode === 'string'
    ? record.reasonCode
    : typeof record.code === 'string' ? record.code : undefined
  return candidate && /^[a-z][a-z0-9_.-]{2,127}$/.test(candidate)
    ? candidate
    : undefined
}

function normalizeTerminationReason(reason: SandboxCommandTerminationReason): string {
  return /^[a-z][a-z0-9_]{2,95}$/.test(reason)
    ? reason
    : 'host_requested_termination'
}

function commandJobStartError(
  reasonCode: string,
  targetProcessSpawnState: 'not_started' | 'unknown',
): Error & {
  reasonCode: string
  targetProcessSpawnState: 'not_started' | 'unknown'
  targetProcessFinalStateKnown: boolean
} {
  return Object.assign(new Error(reasonCode), {
    reasonCode,
    targetProcessSpawnState,
    targetProcessFinalStateKnown: targetProcessSpawnState === 'not_started',
  })
}

function terminalSignalFromReason(reasonCode: string): string | null {
  if (reasonCode === 'runtime_command_completed' || reasonCode === 'runtime_command_failed') {
    return null
  }
  if (
    reasonCode === 'runtime_command_timeout'
    || reasonCode === 'runtime_command_hard_safety_timeout'
    || reasonCode === 'runtime_command_background_lease_expired'
  ) return 'timeout'
  if (reasonCode === 'runtime_command_output_limit') return 'output_limit'
  return reasonCode
}

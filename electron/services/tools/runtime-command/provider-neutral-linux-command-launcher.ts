// SPDX-License-Identifier: MPL-2.0
import { fork } from 'node:child_process'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { HbsShellEnvironmentPolicy } from '@shared/commands/shellEnvironmentPolicy'
import type { RuntimeCommandBackgroundedReceipt } from '@shared/commands/runtimeCommandExecutionIdentity'
import type { ShellCommandLifecycleBinding } from '@shared/commands/shellCommandLifecycle'
import type { RuntimeCommandFactBinding } from '@shared/commands/runtimeCommandFactSpine'
import type { ProviderNeutralCommandLauncherFactory } from './provider-neutral-command-service'
import type { SandboxCommandProcessHandle, SandboxCommandTerminal } from './sandbox-command-supervisor'
import { prepareHbsCommandTargetEnvironment } from './command-target-environment'
import { normalizeHostManagedNativeAgentRunCommandInvocation } from './runtime-command-invocation'
import { materializeRuntimeCommandEnvironmentForSpawn, resolveRuntimeCommandInvocationAsync } from './runtime-command-invocation-resolver'
import { prepareProviderNeutralShellCommandFacts, resolveRuntimeCommandExecutionLimits } from './runtime-command-capability-facts'
import type { RuntimeCommandPreparedExecutionCredential } from './runtime-command-execution-credential'
import { getRuntimeCommandFactCoordinator, runtimeCommandFailureCode, waitForRuntimeCommandFactSpineReadiness } from './runtime-command-fact-coordinator'
import { normalizeRuntimeCommandTerminalSession } from './runtime-command-terminal-session'
import type { RuntimeCommandTerminalSession } from './runtime-command-terminal-session'
import { resolveShellCommandLifecycleBinding } from './shell-command-lifecycle-policy'
import { resolveHbsCommandPathWithinContext } from './command-path-resolution'
import { prepareLinuxSandboxCommand } from './linux-command-sandbox'
import type { RuntimeCommandSandboxPolicyRootAuthority } from './runtime-command-broker-client-contract'
import { isRuntimeCommandAuthorizationDeadlineCurrent } from './runtime-command-authorization-deadline'

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const SAFE_REASON_CODE_RE = /^[a-z][a-z0-9_.-]{2,127}$/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/

const notStarted = (
  code: string,
  extra?: {
    launchStage?: 'pre_dispatch' | 'worker_boot' | 'target_spawn'
    osErrorCode?: string
    workerExitCode?: number
    workerSignal?: string
  },
) => Object.assign(new Error(code), {
  code,
  targetProcessSpawnState: 'not_started' as const,
  targetProcessFinalStateKnown: true,
  ...(extra?.launchStage ? { launchStage: extra.launchStage } : {}),
  ...(extra?.osErrorCode ? { osErrorCode: extra.osErrorCode } : {}),
  ...(extra?.workerExitCode !== undefined ? { workerExitCode: extra.workerExitCode } : {}),
  ...(extra?.workerSignal ? { workerSignal: extra.workerSignal } : {}),
})

function extractSafeErrorCodeFromStderr(raw: string): string | undefined {
  const errMatch = /\b(ERR_[A-Z0-9_]{2,44}|E(?:NOENT|ACCES|PERM|AGAIN|NOMEM|INVAL|BADF|BUSY|IO|MFILE|NFILE|NOSPC|ROFS|SPIPE|TXTBSY))\b/.exec(raw)
  return errMatch ? errMatch[1] : undefined
}

export function createProviderNeutralPosixCommandLauncherFactory(options: {
  executionContext: Readonly<ToolExecutionContext>
  authorizedCanonicalWorkdir: string
  shellEnvironmentPolicy: Readonly<HbsShellEnvironmentPolicy>
  activePermissionProfileId?: string
  workspaceRoots: readonly string[]
  temporaryWriteRoots: readonly string[]
  authorities: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  authorizationExpiresAt?: string
  authorizationExpiresAtUptimeMs?: number
  revalidateTurnFilesystem: () => boolean
}): ProviderNeutralCommandLauncherFactory {
  return { async create(input) {
    const platform = process.platform
    if (platform !== 'linux' && platform !== 'darwin') throw notStarted('provider_neutral_command_requires_posix')
    const restricted = input.sandboxPolicy.mode !== 'danger-full-access'
    if (restricted && platform !== 'linux') throw notStarted('sandbox_backend_unavailable')
    if (!options.revalidateTurnFilesystem()) throw notStarted('hbs_permission_turn_workspace_identity_changed')
    const terminal = normalizeRuntimeCommandTerminalSession(input.terminalSession)
    if (terminal.type === 'conpty') throw notStarted('linux_command_windows_terminal_unsupported')
    const normalized = normalizeHostManagedNativeAgentRunCommandInvocation({
      command: input.command.command.replace(/\r\n?/g, '\n'), shell: input.command.shell,
      login: input.command.login, workdir: input.command.workdir,
    }, { sandboxProfile: input.sandboxPolicy.mode === 'danger-full-access' ? 'full-access' : input.sandboxPolicy.mode })
    if (normalized.status === 'rejected') throw notStarted(normalized.reasonCode)
    const target = await prepareHbsCommandTargetEnvironment({ executionContext: options.executionContext,
      shellEnvironmentPolicy: options.shellEnvironmentPolicy, activePermissionProfileId: options.activePermissionProfileId, platform })
    const resolved = await resolveRuntimeCommandInvocationAsync({ invocation: normalized.invocation,
      toolExecutionContext: options.executionContext, targetEnvironment: target.environment, platform, cwdAccess: 'read',
      dependencies: { resolveCwd: (context, requestedPath, operation) => resolveHbsCommandPathWithinContext(context, requestedPath, operation, platform) } })
    if (resolved.status === 'rejected') throw notStarted(resolved.reasonCode)
    if (resolved.plan.cwd.absolutePath !== options.authorizedCanonicalWorkdir) throw notStarted('hbs_command_launch_authorization_invalid')
    return { async launch(command) {
      if (JSON.stringify(command) !== JSON.stringify(input.command)) throw notStarted('linux_command_input_changed')
      const readiness = await waitForRuntimeCommandFactSpineReadiness()
      if (readiness.status !== 'ready') throw notStarted(readiness.reasonCode)
      const lifecycle = resolveShellCommandLifecycleBinding({ commandInput: command })
      if (lifecycle.status !== 'resolved' || JSON.stringify(lifecycle.binding) !== JSON.stringify(input.lifecycle)) throw notStarted('runtime_command_lifecycle_binding_changed')
      if (input.signal?.aborted) throw notStarted('sandbox_command_aborted_before_launch')
      const materialized = materializeRuntimeCommandEnvironmentForSpawn({ plan: resolved.plan, platform })
      if (materialized.status === 'rejected') throw notStarted(materialized.reasonCode)
      try {
        if (!options.revalidateTurnFilesystem()) throw notStarted('hbs_permission_turn_workspace_identity_changed')
        if (!input.capabilityId) throw notStarted('provider_neutral_command_capability_identity_missing')
        const coordinator = getRuntimeCommandFactCoordinator()
        let preparedExecution: RuntimeCommandPreparedExecutionCredential | undefined
        if (coordinator?.readiness() === 'ready' && coordinator.prepareExecutionCredential) {
          try {
            preparedExecution = await coordinator.prepareExecutionCredential()
          } catch (error) {
            const reasonCode = runtimeCommandFailureCode(error, 'runtime_command_fact_persistence_failed')
            throw notStarted(reasonCode)
          }
          if (input.signal?.aborted) throw notStarted('sandbox_command_aborted_before_launch')
          if (!options.revalidateTurnFilesystem()) throw notStarted('hbs_permission_turn_workspace_identity_changed')
        }
        const expiresAtMs = options.authorizationExpiresAt === undefined ? undefined : Date.parse(options.authorizationExpiresAt)
        const expiresAtUptimeMs = options.authorizationExpiresAtUptimeMs
        if ((expiresAtMs !== undefined || expiresAtUptimeMs !== undefined) && !isRuntimeCommandAuthorizationDeadlineCurrent({
          wallClockExpiresAtMs: expiresAtMs, uptimeExpiresAtMs: expiresAtUptimeMs,
        })) throw notStarted('hbs_command_authorization_expired')
        const target = {
          executable: resolved.plan.executablePath, argv: resolved.plan.argv, cwd: resolved.plan.cwd.absolutePath,
          environment: { ...materialized.baselineEnvironment, ...materialized.additionalEnvironment },
        }
        const executable = restricted ? prepareLinuxSandboxCommand({
          ...target, policy: input.sandboxPolicy,
          workspaceRoots: options.workspaceRoots, temporaryWriteRoots: options.temporaryWriteRoots,
          authorities: options.authorities, expiresAtMs, expiresAtUptimeMs,
        }) : target
        const preparation = prepareProviderNeutralShellCommandFacts({ context: { coordinator, capabilityId: input.capabilityId, sessionId: options.executionContext.sessionId },
          workspaceOwnershipRoot: options.executionContext.workspaceRoot ?? resolved.plan.cwd.scopeRoot,
          plan: resolved.plan, lifecycle: lifecycle.binding, limits: resolveRuntimeCommandExecutionLimits(command),
          ...(preparedExecution ? { preparedExecution } : {}) })
        if (!preparation.ok) throw notStarted(String(preparation.data.reasonCode ?? 'runtime_command_fact_persistence_failed'))
        return await launchPosixCommand({ facts: preparation.binding, lifecycle: lifecycle.binding, terminalSession: terminal,
          ...executable, cwd: target.cwd, signal: input.signal,
          dispose: () => materialized.dispose() })
      } catch (error) { materialized.dispose(); throw error }
    } }
  } }
}

async function launchPosixCommand(input: {
  facts: RuntimeCommandFactBinding; lifecycle: Readonly<ShellCommandLifecycleBinding>; terminalSession: RuntimeCommandTerminalSession
  executable: string; argv: readonly string[]; cwd: string; environment: Readonly<Record<string, string>>
  signal?: AbortSignal; dispose: () => void; guarded?: boolean
}): Promise<SandboxCommandProcessHandle> {
  const worker = fork(path.join(__dirname, 'linux-command-worker.js'), [], {
    execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let observedPid: number | undefined
  let foregroundDeadline: number | undefined, hardDeadline: number | undefined, backgroundDeadline: number | undefined
  let settled = false, started = false, dispatched = false, sequence = 0
  let receipt: RuntimeCommandBackgroundedReceipt | undefined
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  let resolveStart!: () => void, rejectStart!: (error: Error) => void
  const start = new Promise<void>((resolve, reject) => { resolveStart = resolve; rejectStart = reject })
  let resolveEnd!: (value: SandboxCommandTerminal) => void
  const end = new Promise<SandboxCommandTerminal>(resolve => { resolveEnd = resolve })
  const finish = (outcome: SandboxCommandTerminal) => {
    if (settled) return
    settled = true
    for (const item of pending.values()) item.reject(new Error('linux_command_already_settled'))
    pending.clear()
    input.signal?.removeEventListener('abort', abort)
    input.dispose()
    if (!started) { worker.stdout?.resume(); worker.stderr?.resume() }
    // IPC and stdout are separate pipes. Do not settle until every output byte
    // has reached the existing supervisor, including its disk backpressure.
    void Promise.all([worker.stdout, worker.stderr].map(stream => stream ? finished(stream).catch(() => undefined) : undefined))
      .then(() => resolveEnd(outcome))
  }
  const control = (type: string, args: Record<string, unknown> = {}) => new Promise<void>((resolve, reject) => {
    if (settled || !worker.connected) { reject(new Error('linux_command_not_running')); return }
    const id = ++sequence
    pending.set(id, { resolve, reject })
    worker.send({ type, id, commandId: input.facts.commandId, ...args }, error => {
      if (error) { pending.delete(id); reject(error) }
    })
  })
  const abort = () => { void control('kill', { reason: 'aborted' }).catch(() => undefined) }
  input.signal?.addEventListener('abort', abort, { once: true })
  worker.on('message', (message: unknown) => {
    if (!record(message)) return
    if (message.type === 'ready') {
      if (input.signal?.aborted) { worker.disconnect(); rejectStart(notStarted('sandbox_command_aborted_before_launch')); return }
      dispatched = true
      worker.send({ type: 'start', commandId: input.facts.commandId, executable: input.executable, guarded: input.guarded,
        argv: input.argv, cwd: input.cwd, environment: input.environment, lifecycle: input.lifecycle, terminalSession: input.terminalSession })
    } else if (message.type === 'started' && message.commandId === input.facts.commandId && Number.isSafeInteger(message.pid)) {
      observedPid = Number(message.pid); started = true
      foregroundDeadline = Number(message.foregroundDeadlineAtMs); hardDeadline = Number(message.hardSafetyDeadlineAtMs)
      try { input.facts.spawnObserved(); resolveStart() }
      catch {
        void control('kill', { reason: 'host_shutdown' }).catch(() => undefined)
        worker.stdout?.resume()
        worker.stderr?.resume()
        rejectStart(new Error('runtime_command_fact_persistence_failed'))
      }
    } else if (message.type === 'terminal' && message.commandId === input.facts.commandId) {
      const outcome: SandboxCommandTerminal = { exitCode: typeof message.exitCode === 'number' ? message.exitCode : null,
        signal: typeof message.signal === 'string' ? message.signal : null,
        targetProcessSpawnState: started ? 'started' : 'not_started', targetProcessFinalStateKnown: true }
      if (!started) {
        const reportedReason = typeof message.reasonCode === 'string' && SAFE_REASON_CODE_RE.test(message.reasonCode)
          ? message.reasonCode
          : 'linux_command_spawn_failed'
        const reportedOsError = typeof message.osErrorCode === 'string' && SAFE_ERROR_CODE_RE.test(message.osErrorCode)
          ? message.osErrorCode
          : undefined
        rejectStart(notStarted(reportedReason, {
          launchStage: 'target_spawn',
          ...(reportedOsError ? { osErrorCode: reportedOsError } : {}),
        }))
      }
      finish(outcome)
    } else if (message.type === 'ack' && typeof message.id === 'number') {
      const entry = pending.get(message.id); pending.delete(message.id)
      if (typeof message.error === 'string') entry?.reject(new Error(message.error))
      else { if (typeof message.deadline === 'number') backgroundDeadline = message.deadline; entry?.resolve() }
    }
  })
  const drainBufferedWorkerStderrCode = (): string | undefined => {
    if (started) return undefined
    try {
      const buffered = worker.stderr?.read()
      if (Buffer.isBuffer(buffered) && buffered.byteLength > 0) {
        return extractSafeErrorCodeFromStderr(buffered.toString('utf8'))
      }
      if (typeof buffered === 'string' && buffered.length > 0) {
        return extractSafeErrorCodeFromStderr(buffered)
      }
    } catch {
      // Best-effort diagnostic read before failure settlement.
    }
    return undefined
  }
  worker.once('error', (err) => {
    const osErrorCode = (record(err) && typeof err.code === 'string' && SAFE_ERROR_CODE_RE.test(err.code))
      ? err.code
      : drainBufferedWorkerStderrCode()
    const launchStage = dispatched ? 'ipc_start_dispatched' as const : 'worker_boot' as const
    rejectStart(Object.assign(new Error('linux_command_worker_start_failed'), {
      code: 'linux_command_worker_start_failed',
      targetProcessSpawnState: dispatched ? 'unknown' as const : 'not_started' as const,
      targetProcessFinalStateKnown: !dispatched,
      launchStage,
      ...(osErrorCode ? { osErrorCode } : {}),
    }))
    finish({ exitCode: null, targetProcessSpawnState: dispatched ? 'unknown' : 'not_started', targetProcessFinalStateKnown: !dispatched })
  })
  worker.once('close', (code, signal) => {
    if (!settled) {
      const osErrorCode = drainBufferedWorkerStderrCode()
      const launchStage = dispatched ? 'ipc_start_dispatched' as const : 'worker_boot' as const
      const workerExitCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined
      const workerSignal = typeof signal === 'string' && /^[A-Z0-9_+-]{1,32}$/i.test(signal) ? signal : undefined
      rejectStart(Object.assign(new Error('linux_command_worker_lost'), {
        code: 'linux_command_worker_lost',
        targetProcessSpawnState: dispatched ? 'unknown' as const : 'not_started' as const,
        targetProcessFinalStateKnown: !dispatched,
        launchStage,
        ...(workerExitCode !== undefined ? { workerExitCode } : {}),
        ...(workerSignal ? { workerSignal } : {}),
        ...(osErrorCode ? { osErrorCode } : {}),
      }))
      finish({ exitCode: null, targetProcessSpawnState: dispatched ? 'unknown' : 'not_started', targetProcessFinalStateKnown: !dispatched })
    }
  })
  const completion = end.then(outcome => {
    try {
      if (outcome.targetProcessFinalStateKnown) {
        input.facts.settled({ targetProcessSpawnState: outcome.targetProcessSpawnState!, finalStateKnown: true, exitCode: outcome.exitCode, signal: outcome.signal })
      } else input.facts.orphanedUnconfirmed()
    } catch (error) {
      return { ...outcome, factErrorCode: runtimeCommandFailureCode(error, 'runtime_command_fact_persistence_failed') }
    }
    return outcome
  })
  // A startup error still has a durable terminal, even when no supervisor takes ownership.
  try { await start } catch (error) { await completion; throw error }
  return {
    commandId: input.facts.commandId, pid: observedPid, stdout: worker.stdout, stderr: worker.stderr, completion,
    get terminalObserved() { return settled },
    terminalSession: input.terminalSession, timeoutAuthority: 'backend',
    get foregroundDeadlineAtMs() { return foregroundDeadline }, get hardSafetyDeadlineAtMs() { return hardDeadline },
    get backgroundLeaseDeadlineAtMs() { return backgroundDeadline },
    killTree: async reason => {
      try { await control('kill', { reason }) } catch (error) { if (!settled) throw error }
    },
    writeStdin: data => control('stdin', { data: Buffer.from(data).toString('base64') }),
    closeStdin: () => control('close_stdin'),
    resizeTerminal: size => control('resize', { columns: size.columns, rows: size.rows }),
    prepareBackgroundHandoffReceipt: async () => {
      if (settled) throw new Error('linux_command_not_running')
      receipt ??= input.facts.backgrounded()
      return receipt
    },
    handoff: value => {
      if (value !== receipt) return Promise.reject(new Error('linux_command_handoff_receipt_mismatch'))
      return control('handoff', { receipt: value, deadline: Math.min(hardDeadline!, Date.now() + input.lifecycle.backgroundLeaseMs) })
    },
    renewBackgroundLease: () => control('renew', { deadline: Math.min(hardDeadline!, Date.now() + input.lifecycle.backgroundLeaseMs) }),
  }
}

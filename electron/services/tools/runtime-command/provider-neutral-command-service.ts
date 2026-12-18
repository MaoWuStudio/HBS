// SPDX-License-Identifier: MPL-2.0
import {
  SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
  type ShellCommandInput,
  normalizeShellCommandInput,
} from '@shared/commands/shellCommandContract'
import {
  normalizeShellCommandLifecycleBinding,
  type ShellCommandLifecycleBinding,
} from '@shared/commands/shellCommandLifecycle'
import path from 'node:path'
import {
  RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES,
  RUNTIME_COMMAND_MAX_TIMEOUT_MS,
} from '@shared/commands/runtimeCommandLimits'
import {
  buildCommandExecutionTypedRunnerResultProjection,
  type CommandExecutionSandboxDisplayLabels,
} from '@shared/commands/commandExecutionStatusProjection'
import {
  normalizeRuntimeCommandPreviewBudget,
  projectRuntimeCommandOutputPreview,
} from './runtime-command-output-preview'
import type { RuntimeOutputDecodingSummary } from '@shared/runtime/runtimeLocaleGuard'
import { projectWindowsCommandSandboxSetupDiagnostics } from '@shared/commands/windowsCommandSandboxDiagnostics'
import {
  compileCommandSandboxPermissionProfile,
  compileCommandSandboxPolicy,
  resolveCommandSandboxPolicy,
  type CommandSandboxBackendCapability,
  type CommandSandboxMode,
  type CommandSandboxPolicy,
  type CommandSandboxPolicyResolution,
  type HbsPermissionProfile,
} from '../../sandbox/command-sandbox-policy'
import {
  createSandboxCommandSupervisor,
  type SandboxCommandLauncher,
} from './sandbox-command-supervisor'
import {
  createSandboxCommandTaskManager,
  readRecoveredSandboxCommandTaskOutput,
  readRecoveredSandboxCommandTasks,
  type RecoveredSandboxCommandTask,
  type SandboxCommandTaskManager,
  type SandboxCommandTaskNotification,
  type SandboxCommandTaskOutput,
  type SandboxCommandTaskSnapshot,
} from './sandbox-command-task-manager'
import { buildProviderNeutralCommandSandboxReceipt } from './provider-neutral-command-sandbox-receipt'
import {
  readRuntimeCommandUnifiedExecInitialOutput,
  type RuntimeCommandUnifiedExecOutputWindow,
} from './runtime-command-unified-exec-session'
import {
  normalizeRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'

export interface ProviderNeutralCommandLauncherFactory {
  create(input: {
    readonly command: Readonly<ShellCommandInput>
    readonly lifecycle: Readonly<ShellCommandLifecycleBinding>
    readonly sandboxPolicy: Readonly<CommandSandboxPolicy>
    readonly signal?: AbortSignal
    /** Host-owned capability identity used for fact/result binding. */
    readonly capabilityId?: string
    /** Host-owned terminal selection; never decoded from Provider arguments. */
    readonly terminalSession?: RuntimeCommandTerminalSession
  }): Promise<SandboxCommandLauncher> | SandboxCommandLauncher
}

export interface ProviderNeutralCommandServiceOptions {
  readonly launcherFactory: ProviderNeutralCommandLauncherFactory
  readonly outputDirectory: string
  readonly createTaskManager?: typeof createSandboxCommandTaskManager
  /** @deprecated Lifecycle timing is carried by ShellCommandLifecycleBinding. */
  readonly defaultBackgroundAfterMs?: number
  readonly maxOutputBytes?: number
  readonly maxMemoryBytes?: number
  readonly maxOutputFileBytes?: number
  readonly maxOutputPreviewBytes?: number
  readonly createTaskId?: () => string
  readonly notify?: (notification: Readonly<SandboxCommandTaskNotification>) => void | Promise<void>
  readonly onTaskUpdate?: (task: Readonly<SandboxCommandTaskSnapshot>) => void
  /**
   * Recover persisted task manifests only for the first service that owns a
   * stable session/workspace output scope in this Host process. A later
   * attempt-bound service must not reinterpret a live background manifest as
   * evidence that the Host restarted.
   */
  readonly recoverPersistedTasks?: boolean
}

export interface ProviderNeutralCommandExecutionRequest {
  readonly input: unknown
  /** Host-normalized lifecycle semantics; never Provider/model authority. */
  readonly lifecycle: Readonly<ShellCommandLifecycleBinding>
  readonly sessionId: string
  readonly sandboxMode: CommandSandboxMode
  /** Host-owned current Codex profile. Never decoded from Provider/model input. */
  readonly permissionProfile?: Readonly<HbsPermissionProfile>
  readonly workspaceRoots?: readonly string[]
  readonly externalWriteRoots?: readonly string[]
  readonly temporaryWriteRoots?: readonly string[]
  readonly excludeTmpdirEnvVar?: boolean
  readonly excludeSlashTmp?: boolean
  /** Host-owned capability identity used for fact/result binding. */
  readonly capabilityId?: string
  /** Host-owned terminal selection; never decoded from Provider arguments. */
  readonly terminalSession?: RuntimeCommandTerminalSession
  readonly sandboxBackend: Readonly<CommandSandboxBackendCapability>
  /** @deprecated Ignored; lifecycle transition timing is carried by the binding. */
  readonly backgroundAfterMs?: number
  readonly signal?: AbortSignal
}

export type ProviderNeutralCommandExecutionResult = Readonly<{
  status:
    | 'completed'
    | 'killed'
    | 'backgrounded'
    | 'orphaned_unconfirmed'
    | 'unavailable'
  ok: boolean
  durableCoordinationUsed: false
  taskId?: string
  description?: string
  exitCode?: number | null
  backgrounded?: boolean
  startedAt?: string
  completedAt?: string
  durationMs?: number
  output?: string
  outputOffset?: number
  outputBytes?: number
  omittedBytes?: number
  tailStartOffset?: number
  outputLines?: number
  producedOutputBytes?: number
  maxOutputPreviewBytes?: number
  previewBytes?: number
  previewTruncated?: boolean
  stdoutPreview?: string
  stderrPreview?: string
  outputTailPreview?: string
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
  localEvidenceTruncated?: boolean
  outputTruncated?: boolean
  outputEncoding?: RuntimeOutputDecodingSummary
  terminationReason?: SandboxCommandTaskSnapshot['terminationReason']
  reasonCode?: string
  message?: string
  windowsErrorCode?: number
  setupIssueCodes?: readonly string[]
  launchStage?: 'pre_dispatch' | 'worker_boot' | 'ipc_start_dispatched' | 'target_spawn'
  workerExitCode?: number | null
  workerSignal?: string | null
  osErrorCode?: string
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  targetProcessFinalStateKnown?: boolean
  sandbox?: CommandExecutionSandboxDisplayLabels
  sandboxMode?: CommandSandboxMode
}>

export type ProviderNeutralCommandTerminalTaskHistoryRemovalPreparation =
  | Readonly<{
      status: 'ready'
      task: Readonly<SandboxCommandTaskSnapshot>
      /**
       * Invalidates only the cache entry observed during prepare. The caller
       * owns durable history deletion and must not let a stale preparation
       * evict a newer task that reused the same opaque id.
       */
      commit: () => boolean
    }>
  | Readonly<{
      status: 'active' | 'attention' | 'settle_failed'
      task: Readonly<SandboxCommandTaskSnapshot>
    }>
  | Readonly<{
      status: 'missing'
    }>

function unavailable(
  reasonCode: string,
  message?: string,
  diagnostics?: Readonly<{
    windowsErrorCode?: number
    setupIssueCodes?: readonly string[]
    launchStage?: LinuxCommandLaunchStage
    workerExitCode?: number | null
    workerSignal?: string | null
    osErrorCode?: string
  }>,
): ProviderNeutralCommandExecutionResult {
  return Object.freeze({
    status: 'unavailable',
    ok: false,
    durableCoordinationUsed: false,
    targetProcessSpawnState: 'not_started',
    targetProcessFinalStateKnown: true,
    reasonCode,
    ...(message ? { message } : {}),
    ...(diagnostics ? commandLaunchFailureDiagnosticFields(diagnostics) : {}),
  })
}

/**
 * Canonical command orchestration boundary. It intentionally imports neither
 * the durable Command fact spine nor outbox/broker lease services.
 */
export class ProviderNeutralCommandService {
  private readonly managers = new Map<string, SandboxCommandTaskManager>()
  private readonly pendingManagers = new Set<SandboxCommandTaskManager>()
  private readonly recoveredTasks = new Map<string, Readonly<RecoveredSandboxCommandTask>>()
  private readonly maxOutputPreviewBytes: number
  private shutdownRequested = false
  private shutdownPromise: Promise<void> | undefined

  constructor(private readonly options: Readonly<ProviderNeutralCommandServiceOptions>) {
    this.maxOutputPreviewBytes = normalizeRuntimeCommandPreviewBudget(
      options.maxOutputPreviewBytes ?? RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES,
    )
    if (options.recoverPersistedTasks !== false) {
      for (const task of readRecoveredSandboxCommandTasks(options.outputDirectory)) {
        this.recoveredTasks.set(task.snapshot.taskId, task)
      }
    }
  }

  async execute(
    request: Readonly<ProviderNeutralCommandExecutionRequest>,
  ): Promise<ProviderNeutralCommandExecutionResult> {
    if (this.shutdownRequested) {
      return unavailable(
        'provider_neutral_command_host_shutting_down',
        'The Host is shutting down; the command was not started.',
      )
    }
    const lifecycle = normalizeShellCommandLifecycleBinding(request.lifecycle)
    if (!lifecycle) return unavailable('shell_command_lifecycle_binding_invalid')
    let command: Readonly<ShellCommandInput>
    try {
      const normalized = normalizeShellCommandInput(request.input)
      if (normalized.status === 'rejected') return unavailable(normalized.reasonCode)
      command = Object.freeze({
        ...normalized.input,
        timeout: Math.min(
          normalized.input.timeout ?? SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
          RUNTIME_COMMAND_MAX_TIMEOUT_MS,
        ),
      })
    } catch {
      return unavailable('command_input_invalid')
    }
    let terminalSession: RuntimeCommandTerminalSession
    try {
      terminalSession = normalizeRuntimeCommandTerminalSession(request.terminalSession)
    } catch {
      return unavailable('runtime_command_terminal_session_invalid')
    }

    const compilation = request.permissionProfile
      ? compileCommandSandboxPermissionProfile({
          permissionProfile: request.permissionProfile,
          workspaceRoots: request.workspaceRoots,
          temporaryWriteRoots: request.temporaryWriteRoots,
        })
      : compileCommandSandboxPolicy({
          mode: request.sandboxMode,
          workspaceRoots: request.workspaceRoots,
          externalWriteRoots: request.externalWriteRoots,
          temporaryWriteRoots: request.temporaryWriteRoots,
          excludeTmpdirEnvVar: request.excludeTmpdirEnvVar,
          excludeSlashTmp: request.excludeSlashTmp,
        })
    if (compilation.status !== 'compiled') {
      return unavailable(compilation.reasonCode)
    }
    if (compilation.policy.mode !== request.sandboxMode) {
      return unavailable('sandbox_permission_profile_mode_mismatch')
    }
    const sandbox = resolveCommandSandboxPolicy({
      policy: compilation.policy,
      backend: request.sandboxBackend,
    })
    if (sandbox.status !== 'ready') {
      return unavailable(sandbox.reasonCode, sandboxPolicyFailureMessage(sandbox.reasonCode))
    }
    if (command.workdir && !path.isAbsolute(command.workdir)) {
      return unavailable('command_workdir_not_host_canonical')
    }

    let launcher: SandboxCommandLauncher
    try {
      launcher = await this.options.launcherFactory.create({
        command,
        lifecycle,
        sandboxPolicy: sandbox.policy,
        signal: request.signal,
        capabilityId: request.capabilityId,
        terminalSession,
      })
    } catch (error) {
      const failure = commandLaunchFailure(error, 'command_sandbox_launcher_unavailable')
      return unavailable(failure.reasonCode, failure.message, failure)
    }
    // `launcherFactory.create()` may await setup/UAC. Recheck the lifecycle
    // before constructing an owner that could otherwise dispatch after Main
    // has already taken its shutdown snapshot.
    if (this.shutdownRequested) {
      return unavailable(
        'provider_neutral_command_host_shutting_down',
        'The Host is shutting down; the command was not started.',
      )
    }
    const supervisor = createSandboxCommandSupervisor({
      launcher,
      maxOutputBytes: this.options.maxOutputBytes,
      maxMemoryBytes: this.options.maxMemoryBytes,
    })
    const manager = (this.options.createTaskManager ?? createSandboxCommandTaskManager)({
      supervisor,
      outputDirectory: this.options.outputDirectory,
      maxOutputFileBytes: this.options.maxOutputFileBytes,
      createTaskId: this.options.createTaskId,
      notify: this.options.notify,
      onTaskUpdate: this.options.onTaskUpdate,
    })
    this.pendingManagers.add(manager)
    let outcome
    try {
      const started = await manager.start(
        command,
        { signal: request.signal, lifecycle },
      )
      // Publish the scoped owner before any foreground wait so every control
      // path addresses this exact Job.
      this.managers.set(started.taskId, manager)
      this.recoveredTasks.delete(started.taskId)
      outcome = await manager.observeForeground(started.taskId, lifecycle)
    } catch (error) {
      // start/observe can reject after native dispatch. Settle the same Job;
      // lifecycle failure must never become a second launch.
      await manager.shutdown()
      const failure = commandLaunchFailure(error, 'command_sandbox_launch_failed')
      if (failure.targetProcess) {
        return Object.freeze({
          status: 'unavailable',
          ok: false,
          durableCoordinationUsed: false,
          targetProcessSpawnState: failure.targetProcess.spawnState,
          targetProcessFinalStateKnown: failure.targetProcess.finalStateKnown,
          reasonCode: failure.reasonCode,
          message: failure.message,
          ...commandLaunchFailureDiagnosticFields(failure),
        })
      }
      // `manager.start()` crosses the native-dispatch boundary. An unannotated
      // rejection cannot prove that the target never started, so preserve an
      // unknown outcome instead of projecting the pre-dispatch default.
      return Object.freeze({
        status: 'unavailable',
        ok: false,
        durableCoordinationUsed: false,
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
        reasonCode: failure.reasonCode,
        message: failure.reasonCode === 'command_sandbox_launch_failed'
          ? commandLaunchFailureMessage(failure.reasonCode, { spawnState: 'unknown', finalStateKnown: false }, failure)
          : failure.message,
        ...commandLaunchFailureDiagnosticFields(failure),
      })
    } finally {
      this.pendingManagers.delete(manager)
    }
    const unifiedExec = command.unified_exec
    const settled = outcome.kind !== 'backgrounded'
      && (outcome.task.status === 'completed' || outcome.task.status === 'killed')
    const output = unifiedExec
      ? await readRuntimeCommandUnifiedExecInitialOutput(
          (offset, limit) => manager.output(outcome.task.taskId, offset, limit),
          unifiedExec.maxOutputTokens,
          settled,
        )
      : await manager.output(outcome.task.taskId)
    const resultProjection = projectProviderNeutralCommandOutput({
      task: outcome.task,
      output,
      maxOutputPreviewBytes: this.maxOutputPreviewBytes,
      paged: unifiedExec !== undefined,
    })
    // Display truth comes only from the authenticated native launch evidence
    // captured by the task. A policy/backend tuple is intent, not proof that
    // the target process actually received those controls.
    const sandboxReceipt = buildProviderNeutralCommandSandboxReceipt({
      sandbox,
      evidence: outcome.task.sandboxEvidence,
    })
    if (sandboxReceipt.status === 'mismatch') {
      return Object.freeze({
        status: 'unavailable',
        ok: false,
        durableCoordinationUsed: false,
        taskId: outcome.task.taskId,
        ...(outcome.task.description ? { description: outcome.task.description } : {}),
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: outcome.task.targetProcessFinalStateKnown
          ?? (outcome.kind !== 'backgrounded'),
        startedAt: outcome.task.createdAt,
        ...(outcome.task.finishedAt ? { completedAt: outcome.task.finishedAt } : {}),
        durationMs: commandTaskDurationMs(outcome.task),
        ...resultProjection,
        reasonCode: sandboxReceipt.reasonCode,
        message: 'The native Sandbox launch evidence did not match the exact Host policy binding; the result is not trusted.',
        sandboxMode: sandbox.policy.mode,
      })
    }
    const sandboxLabels = sandboxReceipt.status === 'ready'
      ? sandboxReceipt.labels
      : undefined
    if (outcome.kind === 'backgrounded') {
      return Object.freeze({
        status: 'backgrounded',
        ok: true,
        durableCoordinationUsed: false,
        taskId: outcome.task.taskId,
        ...(outcome.task.description ? { description: outcome.task.description } : {}),
        backgrounded: true,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: false,
        startedAt: outcome.task.createdAt,
        durationMs: commandTaskDurationMs(outcome.task),
        ...resultProjection,
        ...(sandboxLabels ? { sandbox: sandboxLabels } : {}),
        sandboxMode: sandbox.policy.mode,
      })
    }
    if (outcome.task.status === 'orphaned_unconfirmed') {
      return Object.freeze({
        status: 'orphaned_unconfirmed',
        ok: false,
        durableCoordinationUsed: false,
        taskId: outcome.task.taskId,
        ...(outcome.task.description ? { description: outcome.task.description } : {}),
        backgrounded: false,
        targetProcessSpawnState: outcome.task.targetProcessSpawnState ?? 'unknown',
        targetProcessFinalStateKnown: false,
        startedAt: outcome.task.createdAt,
        ...(outcome.task.finishedAt ? { completedAt: outcome.task.finishedAt } : {}),
        durationMs: commandTaskDurationMs(outcome.task),
        exitCode: null,
        reasonCode: outcome.task.reasonCode ?? 'runtime_command_broker_outcome_unknown',
        message: 'The Host lost authoritative confirmation of the command outcome; it will not be replayed automatically.',
        ...resultProjection,
        ...(sandboxLabels ? { sandbox: sandboxLabels } : {}),
        sandboxMode: sandbox.policy.mode,
      })
    }
    const reasonCode = outcome.task.factErrorCode ?? commandTerminalReasonCode(outcome.task)
    return Object.freeze({
      status: outcome.task.status === 'completed' ? 'completed' : 'killed',
      ok: outcome.task.status === 'completed' && outcome.task.exitCode === 0 && !outcome.task.factErrorCode,
      durableCoordinationUsed: false,
      taskId: outcome.task.taskId,
      ...(outcome.task.description ? { description: outcome.task.description } : {}),
      backgrounded: false,
      targetProcessSpawnState: outcome.task.targetProcessSpawnState ?? 'started',
      targetProcessFinalStateKnown: outcome.task.targetProcessFinalStateKnown ?? true,
      startedAt: outcome.task.createdAt,
      ...(outcome.task.finishedAt ? { completedAt: outcome.task.finishedAt } : {}),
      durationMs: commandTaskDurationMs(outcome.task),
      exitCode: outcome.task.exitCode,
      ...(outcome.task.terminationReason
        ? { terminationReason: outcome.task.terminationReason }
        : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...resultProjection,
      ...(sandboxLabels ? { sandbox: sandboxLabels } : {}),
      sandboxMode: sandbox.policy.mode,
    })
  }

  async prepareTerminalTaskHistoryRemoval(
    taskId: string,
  ): Promise<ProviderNeutralCommandTerminalTaskHistoryRemovalPreparation> {
    const manager = this.managers.get(taskId)
    if (manager) {
      const observed = manager.status(taskId)
      if (observed.status === 'running' || observed.status === 'backgrounded') {
        return Object.freeze({ status: 'active', task: observed })
      }
      if (observed.status === 'orphaned_unconfirmed') {
        return Object.freeze({ status: 'attention', task: observed })
      }
      if (observed.status === 'lost') {
        return Object.freeze({ status: 'missing' })
      }

      let settled: Readonly<SandboxCommandTaskSnapshot>
      try {
        // A terminal status is published just before its manifest, output
        // flush, and notification finish. wait() joins that settled chain.
        settled = await manager.wait(taskId)
      } catch {
        return Object.freeze({ status: 'settle_failed', task: observed })
      }

      if (settled.status === 'running' || settled.status === 'backgrounded') {
        return Object.freeze({ status: 'active', task: settled })
      }
      if (settled.status === 'orphaned_unconfirmed') {
        return Object.freeze({ status: 'attention', task: settled })
      }
      if (settled.status === 'lost') {
        return Object.freeze({ status: 'missing' })
      }

      return Object.freeze({
        status: 'ready',
        task: settled,
        commit: () => {
          if (this.managers.get(taskId) !== manager) return false
          return this.managers.delete(taskId)
        },
      })
    }

    const recovered = this.recoveredTasks.get(taskId)
    if (!recovered || recovered.snapshot.status === 'lost') {
      return Object.freeze({ status: 'missing' })
    }
    if (
      recovered.snapshot.status === 'backgrounded'
      || recovered.snapshot.status === 'orphaned_unconfirmed'
    ) {
      return Object.freeze({ status: 'attention', task: recovered.snapshot })
    }

    return Object.freeze({
      status: 'ready',
      task: recovered.snapshot,
      commit: () => {
        if (this.recoveredTasks.get(taskId) !== recovered) return false
        return this.recoveredTasks.delete(taskId)
      },
    })
  }

  status(taskId: string): Readonly<SandboxCommandTaskSnapshot> {
    return this.managers.get(taskId)?.status(taskId)
      ?? this.recoveredTasks.get(taskId)?.snapshot
      ?? Object.freeze({ taskId, status: 'lost', createdAt: '' })
  }

  list(): readonly Readonly<SandboxCommandTaskSnapshot>[] {
    const tasks = new Map<string, Readonly<SandboxCommandTaskSnapshot>>(
      [...this.recoveredTasks.values()].map((task) => [task.snapshot.taskId, task.snapshot]),
    )
    for (const [taskId, manager] of this.managers) {
      tasks.set(taskId, manager.status(taskId))
    }
    return [...tasks.values()]
      .filter((task) => task.status !== 'lost')
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async output(
    taskId: string,
    afterOffset = 0,
    maxBytes?: number,
  ): Promise<Readonly<SandboxCommandTaskOutput>> {
    const manager = this.managers.get(taskId)
    if (manager) return await manager.output(taskId, afterOffset, maxBytes)
    const recovered = this.recoveredTasks.get(taskId)
    if (recovered) return await readRecoveredSandboxCommandTaskOutput(recovered, afterOffset, maxBytes)
    return Object.freeze({
      taskId,
      status: 'lost' as const,
      data: '',
      nextOffset: 0,
      totalBytes: 0,
    })
  }

  async wait(taskId: string, timeoutMs?: number) {
    const manager = this.managers.get(taskId)
    if (manager) return await manager.wait(taskId, timeoutMs)
    return this.recoveredTasks.get(taskId)?.snapshot
      ?? Object.freeze({ taskId, status: 'lost' as const, createdAt: '' })
  }

  async cancel(taskId: string) {
    const manager = this.managers.get(taskId)
    if (manager) return await manager.cancel(taskId)
    return this.recoveredTasks.get(taskId)?.snapshot
      ?? Object.freeze({ taskId, status: 'lost' as const, createdAt: '' })
  }

  async extendTimeout(
    taskId: string,
    input: Readonly<{
      additionalTimeoutMs?: number
      timeoutMs?: number
    }> = {},
  ) {
    const manager = this.managers.get(taskId)
    if (!manager) {
      if (this.recoveredTasks.has(taskId)) {
        throw new Error('sandbox_command_task_not_running')
      }
      return Object.freeze({ taskId, status: 'lost' as const, createdAt: '' })
    }
    return await manager.extendTimeout(taskId, input)
  }

  async input(taskId: string, data: string | Uint8Array) {
    const manager = this.managers.get(taskId)
    if (!manager) {
      throw new Error(this.recoveredTasks.has(taskId)
        ? 'sandbox_command_task_not_running'
        : 'sandbox_command_task_lost')
    }
    await manager.input(taskId, data)
  }

  async background(taskId: string) {
    const manager = this.managers.get(taskId)
    if (manager) return await manager.background(taskId, 'manual')
    if (this.recoveredTasks.has(taskId)) {
      throw new Error('sandbox_command_task_not_running')
    }
    return Object.freeze({ taskId, status: 'lost' as const, createdAt: '' })
  }

  async renewBackgroundLease(taskId: string) {
    const manager = this.managers.get(taskId)
    if (manager) return await manager.renewBackgroundLease(taskId)
    if (this.recoveredTasks.has(taskId)) {
      throw new Error('sandbox_command_task_not_running')
    }
    return Object.freeze({ taskId, status: 'lost' as const, createdAt: '' })
  }

  async shutdown() {
    this.shutdownRequested = true
    this.shutdownPromise ??= (async () => {
      const managers = new Set([
        ...this.pendingManagers,
        ...this.managers.values(),
      ])
      await Promise.allSettled([...managers].map((manager) => manager.shutdown()))
    })()
    await this.shutdownPromise
  }

  /**
   * Strict, scoped counterpart to Host shutdown. History deletion is allowed
   * only after every manager has joined native settlement successfully.
   */
  async quiesceForHistoryRemoval(): Promise<void> {
    this.shutdownRequested = true
    const managers = new Set([
      ...this.pendingManagers,
      ...this.managers.values(),
    ])
    const quiescence = await Promise.allSettled([...managers].map((manager) => (
      manager.quiesceForHistoryRemoval()
    )))
    const failed = quiescence.find((result): result is PromiseRejectedResult => (
      result.status === 'rejected'
    ))
    if (failed) throw failed.reason
    if (this.pendingManagers.size > 0) {
      throw new Error('provider_neutral_command_owner_settlement_pending')
    }
    for (const manager of managers) {
      if (manager.list().some((task) => (
        task.status === 'running'
        || task.status === 'backgrounded'
        || task.status === 'orphaned_unconfirmed'
        || task.status === 'lost'
        || task.targetProcessFinalStateKnown === false
      ))) {
        throw new Error('provider_neutral_command_owner_final_state_unconfirmed')
      }
    }
  }
}

export function createProviderNeutralCommandService(
  options: Readonly<ProviderNeutralCommandServiceOptions>,
) {
  return new ProviderNeutralCommandService(options)
}

export function adaptProviderNeutralCommandResultToRuntimeTool(
  result: Readonly<ProviderNeutralCommandExecutionResult>,
) {
  const {
    taskId,
    backgrounded: _backgrounded,
    reasonCode: _internalReasonCode,
    output: rawOutput,
    ...providerVisibleResult
  } = result
  const status = result.status === 'killed'
    ? result.terminationReason === 'timeout'
      ? 'timed_out'
      : 'failed'
    : result.status
  const normalSettlement = status === 'completed' || status === 'timed_out'
  const reasonCode = normalSettlement
    ? undefined
    : result.reasonCode
    ?? (status === 'failed'
        ? 'runtime_command_failed'
        : undefined)
  const emptyLog = (rawOutput ?? '') === '' && (result.outputBytes ?? 0) === 0
  const output = status === 'timed_out' && emptyLog
    ? 'Command timed out before completion.'
    : normalSettlement && emptyLog
      ? '(no output)'
      : rawOutput
  const data = Object.freeze({
    ...providerVisibleResult,
    // A nonzero exit or timeout is a normally settled tool transaction, but
    // it is not a successful command execution. Keep the inner command truth
    // separate from the outer Direct API settlement below.
    ok: result.ok,
    status,
    // Main uses this scoped task to read retained logs after terminal preview
    // cropping. Provider projections expose only their numeric session handle.
    ...(taskId ? { retainedTaskId: taskId } : {}),
    ...(status === 'backgrounded' && taskId ? { taskId } : {}),
    ...(status === 'timed_out' ? { timeout: true } : {}),
    truncated: result.outputTruncated === true,
    ...(output === undefined ? {} : { output }),
    ...(reasonCode ? { reasonCode } : {}),
  })
  const commandExecution = buildCommandExecutionTypedRunnerResultProjection({
    capabilityName: 'run_command',
    result: data,
  })
  return Object.freeze({
    ok: normalSettlement ? true : result.ok,
    toolName: 'run_command' as const,
    data: Object.freeze({
      ...data,
      ...(commandExecution ? { commandExecution } : {}),
    }),
  })
}

function projectProviderNeutralCommandOutput(input: {
  readonly task: Readonly<SandboxCommandTaskSnapshot>
  readonly output: Readonly<RuntimeCommandUnifiedExecOutputWindow>
  readonly maxOutputPreviewBytes: number
  readonly paged: boolean
}) {
  const hasMore = input.output.nextOffset < input.output.totalBytes
  const outputTail = hasMore ? input.task.outputTailPreview ?? input.output.data : input.output.data || input.task.outputTailPreview
  const preview = projectRuntimeCommandOutputPreview({
    maxOutputPreviewBytes: input.maxOutputPreviewBytes,
    ...(input.task.stdoutPreview !== undefined
      ? { stdout: input.task.stdoutPreview }
      : {}),
    ...(input.task.stderrPreview !== undefined
      ? { stderr: input.task.stderrPreview }
      : {}),
    outputTail: outputTail ?? '',
    stdoutSourceTruncated: input.task.stdoutPreviewTruncated === true,
    stderrSourceTruncated: input.task.stderrPreviewTruncated === true,
    outputTailSourceTruncated: input.task.outputTailPreviewTruncated === true
      || input.output.localEvidenceTruncated === true,
  })
  const output = input.paged
    ? input.output.data
    : preview.outputTailPreview ?? preview.stdoutPreview ?? preview.stderrPreview ?? ''
  const localEvidenceTruncated = input.output.localEvidenceTruncated === true
    || input.task.localEvidenceTruncated === true
  return {
    output,
    ...(input.output.outputError ? { message: 'The command output log could not be fully saved.' } : {}),
    outputOffset: input.output.nextOffset,
    outputBytes: input.output.totalBytes,
    ...(input.output.omittedBytes !== undefined ? { omittedBytes: input.output.omittedBytes } : {}),
    ...(input.output.tailStartOffset !== undefined ? { tailStartOffset: input.output.tailStartOffset } : {}),
    ...(!hasMore ? { outputLines: countCommandOutputLines(input.output.data) } : {}),
    producedOutputBytes: input.output.producedOutputBytes
      ?? input.task.producedOutputBytes
      ?? input.output.totalBytes,
    maxOutputPreviewBytes: preview.maxOutputPreviewBytes,
    previewBytes: preview.outputPreviewBytes,
    previewTruncated: preview.outputPreviewTruncated,
    ...(preview.stdoutPreview !== undefined ? { stdoutPreview: preview.stdoutPreview } : {}),
    ...(preview.stderrPreview !== undefined ? { stderrPreview: preview.stderrPreview } : {}),
    ...(preview.outputTailPreview !== undefined
      ? { outputTailPreview: preview.outputTailPreview }
      : {}),
    stdoutPreviewTruncated: preview.stdoutPreviewTruncated === true,
    stderrPreviewTruncated: preview.stderrPreviewTruncated === true,
    outputTailPreviewTruncated: preview.outputTailPreviewTruncated === true,
    localEvidenceTruncated,
    outputTruncated: (input.paged ? hasMore : preview.outputPreviewTruncated) || localEvidenceTruncated,
    ...(input.output.outputEncoding ? { outputEncoding: input.output.outputEncoding } : {}),
  } satisfies Partial<ProviderNeutralCommandExecutionResult>
}

function countCommandOutputLines(value: string) {
  if (!value) return 0
  const newlineCount = value.match(/\r\n|\r|\n/g)?.length ?? 0
  return newlineCount + (value.endsWith('\n') || value.endsWith('\r') ? 0 : 1)
}

function commandTaskDurationMs(task: Readonly<SandboxCommandTaskSnapshot>) {
  const observedAt = task.finishedAt ? Date.parse(task.finishedAt) : Date.now()
  return Math.max(0, observedAt - Date.parse(task.createdAt))
}

function commandTerminalReasonCode(task: Readonly<SandboxCommandTaskSnapshot>) {
  if (task.status === 'completed' && task.exitCode === 0) return undefined
  switch (task.terminationReason) {
    case 'timeout':
      return 'runtime_command_timeout'
    case 'cancelled':
    case 'aborted':
    case 'host_shutdown':
      return 'runtime_command_cancelled'
    case 'output_limit':
      return 'runtime_command_output_limit'
    default:
      return 'runtime_command_failed'
  }
}

type LinuxCommandLaunchStage = 'pre_dispatch' | 'worker_boot' | 'ipc_start_dispatched' | 'target_spawn'

function commandLaunchFailure(error: unknown, fallbackReasonCode: string) {
  const reasonCode = internalReasonCode(error) ?? fallbackReasonCode
  const targetProcess = internalTargetProcessState(error)
  const diagnostics = SAFE_WINDOWS_COMMAND_SANDBOX_SETUP_REASON_CODES.has(reasonCode)
    ? projectWindowsCommandSandboxSetupDiagnostics(error)
    : undefined
  const linuxDiagnostics = projectLinuxCommandLaunchDiagnostics(error)
  return Object.freeze({
    reasonCode,
    message: commandLaunchFailureMessage(reasonCode, targetProcess, linuxDiagnostics),
    ...(targetProcess ? { targetProcess } : {}),
    ...(diagnostics ?? {}),
    ...(linuxDiagnostics ?? {}),
  })
}

function commandLaunchFailureDiagnosticFields(input: Readonly<{
  windowsErrorCode?: number
  setupIssueCodes?: readonly string[]
  launchStage?: LinuxCommandLaunchStage
  workerExitCode?: number | null
  workerSignal?: string | null
  osErrorCode?: string
}>) {
  return {
    ...(input.windowsErrorCode === undefined
      ? {}
      : { windowsErrorCode: input.windowsErrorCode }),
    ...(input.setupIssueCodes === undefined
      ? {}
      : { setupIssueCodes: input.setupIssueCodes }),
    ...(input.launchStage === undefined
      ? {}
      : { launchStage: input.launchStage }),
    ...(input.workerExitCode === undefined
      ? {}
      : { workerExitCode: input.workerExitCode }),
    ...(input.workerSignal === undefined
      ? {}
      : { workerSignal: input.workerSignal }),
    ...(input.osErrorCode === undefined
      ? {}
      : { osErrorCode: input.osErrorCode }),
  }
}

function projectLinuxCommandLaunchDiagnostics(error: unknown): Readonly<{
  launchStage?: LinuxCommandLaunchStage
  workerExitCode?: number | null
  workerSignal?: string | null
  osErrorCode?: string
}> | undefined {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : undefined
  if (!record) return undefined
  const launchStage = record.launchStage === 'pre_dispatch'
    || record.launchStage === 'worker_boot'
    || record.launchStage === 'ipc_start_dispatched'
    || record.launchStage === 'target_spawn'
    ? record.launchStage
    : undefined
  const workerExitCode = typeof record.workerExitCode === 'number' && Number.isSafeInteger(record.workerExitCode)
    ? record.workerExitCode
    : record.workerExitCode === null
      ? null
      : undefined
  const workerSignal = typeof record.workerSignal === 'string' && /^[A-Z0-9_+-]{1,32}$/i.test(record.workerSignal)
    ? record.workerSignal
    : record.workerSignal === null
      ? null
      : undefined
  const osErrorCode = typeof record.osErrorCode === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(record.osErrorCode)
    ? record.osErrorCode
    : typeof record.code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(record.code)
      ? record.code
      : undefined
  if (
    launchStage === undefined
    && workerExitCode === undefined
    && workerSignal === undefined
    && osErrorCode === undefined
  ) return undefined
  return Object.freeze({
    ...(launchStage !== undefined ? { launchStage } : {}),
    ...(workerExitCode !== undefined ? { workerExitCode } : {}),
    ...(workerSignal !== undefined ? { workerSignal } : {}),
    ...(osErrorCode !== undefined ? { osErrorCode } : {}),
  })
}

function internalTargetProcessState(error: unknown): Readonly<{
  spawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
}> | undefined {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : undefined
  const spawnState = record?.targetProcessSpawnState
  const finalStateKnown = record?.targetProcessFinalStateKnown
  if ((spawnState !== 'not_started' && spawnState !== 'started' && spawnState !== 'unknown')
    || typeof finalStateKnown !== 'boolean'
    || (spawnState === 'not_started' && finalStateKnown !== true)
    || (spawnState === 'unknown' && finalStateKnown !== false)) return undefined
  return Object.freeze({ spawnState, finalStateKnown })
}

const SAFE_WINDOWS_COMMAND_SANDBOX_SETUP_REASON_CODES = new Set([
  'runtime_sandbox_setup_failed',
  'runtime_sandbox_acl_refresh_failed',
  'runtime_sandbox_acl_mutation_lock_failed',
  'windows_command_sandbox_native_windows_required',
  'windows_command_sandbox_post_setup_readiness_failed',
  'windows_command_sandbox_readiness_output_invalid',
  'windows_command_sandbox_readiness_stderr_oversized',
  'windows_command_sandbox_self_test_authority_unavailable',
  'windows_command_sandbox_self_test_environment_unavailable',
  'windows_command_sandbox_self_test_evidence_invalid',
  'windows_command_sandbox_self_test_failed',
  'windows_command_sandbox_offline_proxy_settings_invalid',
  'windows_command_sandbox_offline_proxy_settings_mismatch',
  'windows_command_sandbox_manual_recovery_required',
  'windows_command_sandbox_readiness_unavailable',
  'windows_command_sandbox_setup_failed',
])

const SAFE_LINUX_COMMAND_LAUNCH_REASON_CODES = new Set([
  'linux_command_restricted_backend_unavailable',
  'linux_command_policy_not_representable',
  'linux_command_sandbox_setup_failed',
  'linux_command_windows_terminal_unsupported',
  'linux_command_input_changed',
  'linux_command_bootstrap_invalid',
  'linux_command_spawn_failed',
  'linux_command_worker_start_failed',
  'linux_command_worker_lost',
  'linux_command_not_running',
  'linux_command_already_settled',
  'linux_command_handoff_receipt_mismatch',
  'linux_pty_runtime_unavailable',
  'linux_pty_runtime_invalid',
  'linux_pty_spawn_failed',
  'hbs_permission_turn_workspace_identity_changed',
  'hbs_command_launch_authorization_invalid',
])

function sandboxPolicyFailureMessage(
  reasonCode: Extract<CommandSandboxPolicyResolution, { status: 'unavailable' }>['reasonCode'],
): string | undefined {
  if (reasonCode === 'sandbox_backend_unavailable') {
    return 'The requested restricted Sandbox policy is valid, but no matching native enforcement backend is available; the command was not started.'
  }
  return undefined
}

function internalReasonCode(error: unknown): string | undefined {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : undefined
  const candidate = typeof record?.code === 'string'
    ? record.code
    : error instanceof Error ? error.message : undefined
  if (!candidate || !/^[a-z][a-z0-9_.-]{2,127}$/.test(candidate)) return undefined
  if (
    SAFE_WINDOWS_COMMAND_SANDBOX_SETUP_REASON_CODES.has(candidate)
    || SAFE_LINUX_COMMAND_LAUNCH_REASON_CODES.has(candidate)
  ) return candidate
  return (
    candidate.startsWith('runtime_')
    || candidate.startsWith('provider_neutral_')
    || candidate.startsWith('command_')
    || candidate.startsWith('network_')
    || candidate.startsWith('sandbox_')
  ) ? candidate : undefined
}

function formatCommandLaunchDiagnosticDetail(
  reasonCode: string,
  linuxDiagnostics?: Readonly<{
    launchStage?: LinuxCommandLaunchStage
    workerExitCode?: number | null
    workerSignal?: string | null
    osErrorCode?: string
  }>,
): string {
  const parts = [reasonCode]
  if (linuxDiagnostics?.launchStage) parts.push(`stage=${linuxDiagnostics.launchStage}`)
  if (linuxDiagnostics?.osErrorCode) parts.push(`errno=${linuxDiagnostics.osErrorCode}`)
  if (linuxDiagnostics?.workerExitCode !== undefined && linuxDiagnostics.workerExitCode !== null) {
    parts.push(`workerExitCode=${linuxDiagnostics.workerExitCode}`)
  }
  if (linuxDiagnostics?.workerSignal) parts.push(`workerSignal=${linuxDiagnostics.workerSignal}`)
  return parts.join(', ')
}

function commandLaunchFailureMessage(
  reasonCode: string,
  targetProcess?: Readonly<{
    spawnState: 'not_started' | 'started' | 'unknown'
    finalStateKnown: boolean
  }>,
  linuxDiagnostics?: Readonly<{
    launchStage?: LinuxCommandLaunchStage
    workerExitCode?: number | null
    workerSignal?: string | null
    osErrorCode?: string
  }>,
): string {
  const detail = formatCommandLaunchDiagnosticDetail(reasonCode, linuxDiagnostics)
  if (targetProcess?.spawnState === 'not_started' && targetProcess.finalStateKnown) {
    return `The command target could not be started (${detail}).`
  }
  if (targetProcess?.finalStateKnown === false) {
    return `The command may have been dispatched, but its native Sandbox launch evidence or final outcome could not be verified (${detail}). Its outcome is unknown and it will not be replayed automatically.`
  }
  if (targetProcess?.finalStateKnown === true) {
    return `The command was dispatched and reached a final state, but its native Sandbox launch evidence could not be verified (${detail}); the command result is not trusted.`
  }
  if (reasonCode.startsWith('runtime_command_broker_')) {
    return `The command broker is unavailable, incompatible, or failed verification (${detail}).`
  }
  return `The command target could not be started (${detail}).`
}

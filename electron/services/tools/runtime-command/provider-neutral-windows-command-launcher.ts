// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { PassThrough } from 'node:stream'

import {
  DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY,
  type HbsShellEnvironmentPolicy,
} from '@shared/commands/shellEnvironmentPolicy'
import type {
  RuntimeCommandBackgroundedReceipt,
  RuntimeCommandExecutionLeaseBinding,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type { RuntimeCommandFactBinding } from '@shared/commands/runtimeCommandFactSpine'
import type {
  RuntimeCommandResolvedInvocationPlan,
} from '@shared/commands/runtimeCommandResolvedInvocation'
import {
  type ShellCommandInput,
} from '@shared/commands/shellCommandContract'
import {
  normalizeShellCommandLifecycleBinding,
  resolveShellCommandEffectiveForegroundTimeoutMs,
  type ShellCommandLifecycleBinding,
} from '@shared/commands/shellCommandLifecycle'
import { projectWindowsCommandSandboxSetupDiagnostics } from '@shared/commands/windowsCommandSandboxDiagnostics'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  normalizeHbsShellEnvironmentPolicy,
} from '../../sandbox/shell-environment-policy'
import {
  createHbsNativeWindowsSandboxBackendCapability,
  createExplicitFullAccessBackendCapability,
  resolveCommandSandboxPolicy,
  serializeCommandSandboxPolicy,
  type CommandSandboxPolicy,
} from '../../sandbox/command-sandbox-policy'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'
import {
  prepareHbsCommandTargetEnvironment,
} from './command-target-environment'
import {
  resolveHbsWindowsOfflineProxySettings,
  type HbsWindowsOfflineProxySettings,
} from './windows-offline-proxy-settings'
import type { ProviderNeutralCommandLauncherFactory } from './provider-neutral-command-service'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from './runtime-command-authorization-deadline'
import type {
  RuntimeCommandSandboxLaunch,
  RuntimeCommandSandboxPolicyRootAuthority,
} from './runtime-command-broker-client'
import {
  buildRuntimeCommandBrokerEnvironment,
  resolveRuntimeCommandTargetTemporaryEnvironment,
} from './runtime-command-broker-environment'
import {
  runtimeCommandSandboxEvidenceTerminalSession,
  validateRuntimeCommandSandboxEvidence,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'
import {
  prepareProviderNeutralShellCommandFacts,
  resolveRuntimeCommandExecutionLimits,
} from './runtime-command-capability-facts'
import {
  getRuntimeCommandFactCoordinator,
  runtimeCommandFailureCode,
  waitForRuntimeCommandFactSpineReadiness,
  type RuntimeCommandFactCoordinator,
} from './runtime-command-fact-coordinator'
import type { RuntimeCommandPreparedExecutionCredential } from './runtime-command-execution-credential'
import { normalizeHostManagedNativeAgentRunCommandInvocation } from './runtime-command-invocation'
import {
  materializeRuntimeCommandEnvironmentForSpawn,
  resolveRuntimeCommandInvocationAsync,
  resolveRuntimeCommandWorkingDirectory,
  type RuntimeCommandEnvironmentMaterialization,
  type RuntimeCommandInvocationResolution,
} from './runtime-command-invocation-resolver'
import { launchNativeRuntimeCommandJob } from './runtime-command-job-client'
import {
  normalizeRuntimeCommandTerminalSession,
  sameRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'
import type {
  SandboxCommandLauncher,
  SandboxCommandProcessHandle,
  SandboxCommandTerminationReason,
} from './sandbox-command-supervisor'
import { resolveShellCommandLifecycleBinding } from './shell-command-lifecycle-policy'

const DEFAULT_NATIVE_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024

type MaterializedRuntimeCommandEnvironment = Extract<
  RuntimeCommandEnvironmentMaterialization,
  { status: 'materialized' }
>

type ProviderNeutralRuntimeCommandSandboxLaunch = Exclude<
  RuntimeCommandSandboxLaunch,
  { readonly type: 'host_process_containment' }
>

interface RuntimeCommandJobHandle {
  readonly commandId: string
  readonly executionId: string
  readonly pid?: number
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly terminalObserved?: boolean
  readonly completion: Promise<Readonly<{
    exitCode: number | null
    signal: string | null
    targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
    targetProcessFinalStateKnown?: boolean
    reasonCode?: string
  }>>
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminalSession: RuntimeCommandTerminalSession
  readonly targetProcessSpawnState: 'started' | 'unknown'
  readonly foregroundDeadlineAtMs?: number
  readonly hardSafetyDeadlineAtMs?: number
  readonly backgroundLeaseDeadlineAtMs?: number
  writeStdin(data: string | Uint8Array): Promise<void>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
  handoff(receipt: RuntimeCommandBackgroundedReceipt): Promise<number>
  terminate(reason: SandboxCommandTerminationReason): Promise<void>
  extendBackgroundLease(deadlineAtMs: number): Promise<number>
}

export interface ProviderNeutralWindowsCommandLauncherFactoryOptions {
  readonly executionContext: Readonly<ToolExecutionContext>
  /** Host-owned current Codex Windows implementation choice. Never Provider input. */
  readonly windowsSandboxImplementation?: 'elevated' | 'unelevated'
  /**
   * Host-owned Codex compatibility setting. Defaults to the upstream private
   * desktop posture; false explicitly launches on Winsta0\\Default.
   */
  readonly sandboxPrivateDesktop?: boolean
  /** Main-owned Codex target environment policy; never a tool argument. */
  readonly shellEnvironmentPolicy?: Readonly<HbsShellEnvironmentPolicy>
  /** Host-selected profile identity exposed to the child for self-inspection only. */
  readonly activePermissionProfileId?: string
  /** Exact admitted Turn used only to attribute stable network approvals. */
  readonly permissionState?: Readonly<HbsTurnPermissionState>
  readonly environmentId?: string
  /** Main-owned source snapshot seam for deterministic tests. */
  readonly sourceEnvironment?: NodeJS.ProcessEnv
  /** Main-owned pre-UAC singleflight. Restricted commands never bypass it. */
  readonly ensureSandboxReady: (input: Readonly<{
    implementation: 'elevated' | 'unelevated'
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>) => Promise<void>
  /** Exact Main turn/workspace identity check; never derived from tool input. */
  readonly revalidateTurnFilesystem?: () => boolean
  /** Exact canonical cwd authorized by the one-shot Main command plan. */
  readonly authorizedCanonicalWorkdir: string
  /** One-shot escalation deadline. Baseline plans intentionally omit it. */
  readonly authorizationExpiresAt?: string
  /** System-uptime deadline frozen with the Main approval. */
  readonly authorizationExpiresAtUptimeMs?: number
  /** Exact Main-captured identities for a one-shot managed-policy overlay. */
  readonly sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  /** Host monotonic clock seam for deterministic tests. */
  readonly uptimeNow?: () => number
  readonly platform?: NodeJS.Platform
  readonly maxNativeOutputBytes?: number
  readonly resolveInvocation?: (
    input: Parameters<typeof resolveRuntimeCommandInvocationAsync>[0],
  ) => Promise<RuntimeCommandInvocationResolution>
  readonly resolveWorkingDirectory?: (
    input: Parameters<typeof resolveRuntimeCommandWorkingDirectory>[0],
  ) => ReturnType<typeof resolveRuntimeCommandWorkingDirectory>
  readonly materializeEnvironment?: (
    input: Parameters<typeof materializeRuntimeCommandEnvironmentForSpawn>[0],
  ) => RuntimeCommandEnvironmentMaterialization
  /** Main-owned durable fact/control spine; production resolves the shared instance. */
  readonly factCoordinator?: RuntimeCommandFactCoordinator
  readonly resolveSandboxStateRoot?: () => string
  readonly resolveOwnerAccount?: () => string
  /**
   * Internal Host seam for the verified command-broker Job lifecycle. It
   * receives a Host-authorized plan; the Provider/model cannot select
   * the broker, target PID, or cancellation mechanism.
   */
  readonly launchRuntimeCommandJob?: (input: {
    readonly commandId: string
    readonly executionId: string
    readonly executionControl: RuntimeCommandExecutionLeaseBinding
    readonly executablePath: string
    readonly targetExecutablePath: string
    readonly argv: readonly string[]
    readonly cwd: string
    /** Host-only one-shot approval deadline. Baseline plans omit it. */
    readonly authorizationExpiresAtMs?: number
    readonly authorizationExpiresAtUptimeMs?: number
    readonly sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
    readonly environment: Readonly<Record<string, string>>
    readonly foregroundTimeoutMs: number
    readonly backgroundLeaseMs: number
    readonly hardSafetyTimeoutMs: number
    readonly maxOutputBytes: number
    readonly sandboxLaunch: ProviderNeutralRuntimeCommandSandboxLaunch
    readonly terminalSession: RuntimeCommandTerminalSession
  }) => Promise<RuntimeCommandJobHandle>
}

interface PreparedLaunch {
  readonly command: Readonly<ShellCommandInput>
  readonly lifecycle: Readonly<ShellCommandLifecycleBinding>
  readonly sandboxPolicy: Readonly<CommandSandboxPolicy>
  readonly plan: RuntimeCommandResolvedInvocationPlan
  readonly signal?: AbortSignal
  readonly capabilityId?: string
  readonly offlineProxySettings: Readonly<HbsWindowsOfflineProxySettings>
  readonly terminalSession: RuntimeCommandTerminalSession
}

/**
 * Production launcher for both explicit Full Access and the Codex-compatible
 * native Windows sandbox. Profile selection remains Host-owned.
 */
export class ProviderNeutralWindowsCommandLauncherFactory
implements ProviderNeutralCommandLauncherFactory {
  private readonly platform: NodeJS.Platform
  private readonly windowsSandboxImplementation: 'elevated' | 'unelevated'
  private readonly effectiveWindowsSandboxImplementation: 'elevated' | 'unelevated'
  private readonly sandboxPrivateDesktop: boolean
  private readonly shellEnvironmentPolicy: Readonly<HbsShellEnvironmentPolicy>

  constructor(private readonly options: ProviderNeutralWindowsCommandLauncherFactoryOptions) {
    if (
      options.sandboxPrivateDesktop !== undefined
      && typeof options.sandboxPrivateDesktop !== 'boolean'
    ) throw new Error('provider_neutral_windows_sandbox_private_desktop_invalid')
    this.platform = options.platform ?? process.platform
    this.windowsSandboxImplementation = options.windowsSandboxImplementation ?? 'unelevated'
    this.effectiveWindowsSandboxImplementation = this.windowsSandboxImplementation
    this.sandboxPrivateDesktop = options.sandboxPrivateDesktop ?? true
    const shellEnvironmentPolicy = normalizeHbsShellEnvironmentPolicy(
      options.shellEnvironmentPolicy ?? DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY,
    )
    if (shellEnvironmentPolicy.status !== 'normalized') {
      throw new Error('provider_neutral_windows_shell_environment_policy_invalid')
    }
    this.shellEnvironmentPolicy = shellEnvironmentPolicy.policy
  }

  async create(input: {
    readonly command: Readonly<ShellCommandInput>
    /** Required by the production service interface; optional only for direct test harnesses. */
    readonly lifecycle?: Readonly<ShellCommandLifecycleBinding>
    readonly sandboxPolicy: Readonly<CommandSandboxPolicy>
    readonly signal?: AbortSignal
    readonly capabilityId?: string
    /** Host-owned; Provider shell_command arguments cannot select terminal mode. */
    readonly terminalSession?: RuntimeCommandTerminalSession
  }): Promise<SandboxCommandLauncher> {
    if (this.platform !== 'win32') throw new Error('provider_neutral_windows_launcher_requires_win32')
    this.assertTurnFilesystemCurrent()
    const currentLifecycle = resolveShellCommandLifecycleBinding({
      commandInput: input.command,
    })
    const lifecycle = input.lifecycle === undefined
      ? currentLifecycle.status === 'resolved' ? currentLifecycle.binding : null
      : normalizeShellCommandLifecycleBinding(input.lifecycle)
    if (
      !lifecycle
      || currentLifecycle.status !== 'resolved'
      || !sameLifecycle(lifecycle, currentLifecycle.binding)
    ) {
      throw new Error('runtime_command_lifecycle_binding_changed')
    }
    if (lifecycle.runInBackground && !lifecycle.backgroundEnabled) {
      throw new Error('shell_command_background_tasks_disabled')
    }
    const resolvedPolicy = resolveCommandSandboxPolicy({
      policy: input.sandboxPolicy,
      backend: input.sandboxPolicy.mode === 'danger-full-access'
        ? createExplicitFullAccessBackendCapability({ available: true })
        : createHbsNativeWindowsSandboxBackendCapability({
            implementation: this.effectiveWindowsSandboxImplementation,
          }),
    })
    if (resolvedPolicy.status !== 'ready') {
      throw new Error('provider_neutral_windows_sandbox_policy_binding_invalid')
    }
    const terminalSession = normalizeRuntimeCommandTerminalSession(input.terminalSession)
    if (terminalSession.type === 'posix-pty') throw new Error('windows_command_posix_terminal_unsupported')
    const normalized = normalizeHostManagedNativeAgentRunCommandInvocation(
      {
        command: input.command.command,
        ...(input.command.shell === undefined ? {} : { shell: input.command.shell }),
        ...(input.command.login === undefined ? {} : { login: input.command.login }),
        ...(input.command.workdir === undefined ? {} : { workdir: input.command.workdir }),
      },
      {
        sandboxProfile: input.sandboxPolicy.mode === 'danger-full-access'
          ? 'full-access'
          : input.sandboxPolicy.mode,
      },
    )
    if (normalized.status === 'rejected') throw new Error(normalized.reasonCode)
    const sourceEnvironment = this.options.sourceEnvironment ?? process.env
    const restrictedCwd = input.sandboxPolicy.mode === 'danger-full-access'
      ? undefined
      : (this.options.resolveWorkingDirectory ?? resolveRuntimeCommandWorkingDirectory)({
          context: this.options.executionContext,
          requestedPath: normalized.invocation.cwd,
          access: 'read',
          platform: this.platform,
          requireDirectory: true,
        })
    if (restrictedCwd?.status === 'rejected') throw new Error(restrictedCwd.reasonCode)
    const targetEnvironment = await prepareHbsCommandTargetEnvironment({
      executionContext: this.options.executionContext,
      shellEnvironmentPolicy: this.shellEnvironmentPolicy,
      cwd: this.options.authorizedCanonicalWorkdir,
      activePermissionProfileId: this.options.activePermissionProfileId,
      sourceEnvironment,
      platform: this.platform,
      ...(restrictedCwd?.status === 'resolved'
        ? {
            windowsSandbox: {
              cwd: restrictedCwd.cwd.absolutePath,
              inheritProxyEnvironment: this.effectiveWindowsSandboxImplementation !== 'unelevated' || input.sandboxPolicy.network.access !== 'restricted',
              addGitSafeDirectory: this.effectiveWindowsSandboxImplementation === 'elevated',
            },
          }
        : {}),
    })
    const resolution = await (
      this.options.resolveInvocation ?? resolveRuntimeCommandInvocationAsync
    )({
      invocation: normalized.invocation,
      toolExecutionContext: this.options.executionContext,
      // A process cwd is always a read/execution prerequisite. Writable roots
      // are authorized independently by the Sandbox policy.
      cwdAccess: 'read',
      platform: this.platform,
      sourceEnvironment,
      targetEnvironment: targetEnvironment.environment,
    })
    if (resolution.status === 'rejected') throw new Error(resolution.reasonCode)
    if (
      restrictedCwd?.status === 'resolved'
      && !sameWindowsPath(restrictedCwd.cwd.absolutePath, resolution.plan.cwd.absolutePath)
    ) {
      throw new Error('provider_neutral_windows_launcher_cwd_drift')
    }
    const expectedProfile = input.sandboxPolicy.mode === 'danger-full-access'
      ? 'full-access'
      : input.sandboxPolicy.mode
    if (resolution.plan.effectiveSandboxProfile !== expectedProfile) {
      throw new Error('provider_neutral_windows_launcher_profile_drift')
    }
    const offlineProxySettings = resolveHbsWindowsOfflineProxySettings({
      environment: targetEnvironment.environment,
      usesOfflineIdentity: this.effectiveWindowsSandboxImplementation === 'elevated',
    })
    const prepared: PreparedLaunch = Object.freeze({
      command: input.command,
      lifecycle,
      sandboxPolicy: input.sandboxPolicy,
      plan: resolution.plan,
      ...(input.signal ? { signal: input.signal } : {}),
      capabilityId: input.capabilityId,
      offlineProxySettings,
      terminalSession,
    })
    return Object.freeze({
      launch: async (command: Readonly<ShellCommandInput>, context?: Readonly<{ taskId?: string }>) => (
        await this.launchPrepared(prepared, command, context?.taskId)
      ),
    })
  }

  private async launchPrepared(
    prepared: PreparedLaunch,
    command: Readonly<ShellCommandInput>,
    taskId?: string,
  ): Promise<SandboxCommandProcessHandle> {
    if (prepared.signal?.aborted) {
      throw new Error('sandbox_command_aborted_before_launch')
    }
    if (!this.options.factCoordinator) {
      const factSpineReadiness = await waitForRuntimeCommandFactSpineReadiness()
      if (factSpineReadiness.status !== 'ready') {
        throw commandNotStartedError(factSpineReadiness.reasonCode)
      }
    }
    if (!sameCommand(command, prepared.command)) {
      throw new Error('provider_neutral_windows_launcher_command_drift')
    }
    this.assertTurnFilesystemCurrent()
    this.assertLaunchAuthorizationCurrent(prepared)
    if (prepared.sandboxPolicy.mode !== 'danger-full-access') {
      try {
        await this.options.ensureSandboxReady({
          implementation: this.effectiveWindowsSandboxImplementation,
          privateDesktop: this.sandboxPrivateDesktop,
          offlineProxySettings: prepared.offlineProxySettings,
        })
      } catch (error) {
        throw commandNotStartedErrorFrom(
          error,
          'windows_command_sandbox_setup_failed',
        )
      }
    }
    this.assertTurnFilesystemCurrent()
    if (prepared.signal?.aborted) {
      throw new Error('sandbox_command_aborted_before_launch')
    }
    const materialization = (
      this.options.materializeEnvironment ?? materializeRuntimeCommandEnvironmentForSpawn
    )({
      plan: prepared.plan,
      platform: this.platform,
    })
    if (materialization.status === 'rejected') throw new Error(materialization.reasonCode)
    try {
      validateTargetTemporaryEnvironmentBinding(
        prepared.sandboxPolicy,
        materialization.baselineEnvironment,
        this.platform,
      )
    } catch (error) {
      materialization.dispose()
      throw error
    }

    this.assertTurnFilesystemCurrent()
    return await this.launchHostCommand(prepared, materialization)
  }

  private async launchHostCommand(
    prepared: PreparedLaunch,
    materialization: MaterializedRuntimeCommandEnvironment,
  ): Promise<SandboxCommandProcessHandle> {
    this.assertTurnFilesystemCurrent()
    const capabilityId = prepared.capabilityId
    if (!capabilityId) {
      materialization.dispose()
      throw new Error('provider_neutral_command_capability_identity_missing')
    }
    let job: RuntimeCommandJobHandle | undefined
    let commandFacts: RuntimeCommandFactBinding | undefined
    let commandCompletion: RuntimeCommandJobHandle['completion'] | undefined
    let terminalObserved = false
    let factLifecycleAttached = false
    let factChannelFailed = false
    let sandboxEvidence: RuntimeCommandSandboxEvidence
    try {
      // The Host-bound Codex policy baseline is the target environment,
      // including its PATH/PATHEXT when present. `controlledPath` remains only a
      // compatibility fallback for legacy materializations that omitted PATH;
      // executable and directory identities are revalidated independently.
      const environment = buildRuntimeCommandBrokerEnvironment({
        targetAccess: prepared.sandboxPolicy.mode === 'danger-full-access'
          ? 'explicit-full-access'
          : 'codex-native-restricted',
        sourceEnv: materialization.baselineEnvironment,
        executablePath: prepared.plan.executablePath,
        workspaceRoot: this.options.executionContext.workspaceRoot ?? '',
        hostExecutablePath: process.execPath,
        controlledPath: prepared.plan.hostPath.value,
        controlledPathext: prepared.plan.hostPath.pathext,
        additionalEnvironment: materialization.additionalEnvironment,
        platform: this.platform,
      })
      const finalOfflineProxySettings = resolveHbsWindowsOfflineProxySettings({
        environment,
        usesOfflineIdentity: this.effectiveWindowsSandboxImplementation === 'elevated',
      })
      if (!sameOfflineProxySettings(
        finalOfflineProxySettings,
        prepared.offlineProxySettings,
      )) {
        throw new Error('provider_neutral_windows_offline_proxy_settings_changed')
      }
      const sandboxLaunch = this.createSandboxLaunch(
        prepared.sandboxPolicy,
        prepared.offlineProxySettings,
      )
      if (prepared.signal?.aborted) {
        throw new Error('sandbox_command_aborted_before_launch')
      }
      const coordinator = this.options.factCoordinator ?? getRuntimeCommandFactCoordinator()
      let preparedExecution: RuntimeCommandPreparedExecutionCredential | undefined
      if (coordinator?.readiness() === 'ready' && coordinator.prepareExecutionCredential) {
        try {
          preparedExecution = await coordinator.prepareExecutionCredential()
        } catch (error) {
          const reasonCode = runtimeCommandFailureCode(error, 'runtime_command_fact_persistence_failed')
          throw commandNotStartedError(reasonCode)
        }
        if (prepared.signal?.aborted) {
          throw new Error('sandbox_command_aborted_before_launch')
        }
      }

      // Re-resolve mutable Host lifecycle settings at the final dispatch boundary.
      const currentLifecycle = resolveShellCommandLifecycleBinding({
        commandInput: prepared.command,
      })
      if (
        currentLifecycle.status !== 'resolved'
        || !sameLifecycle(prepared.lifecycle, currentLifecycle.binding)
      ) {
        throw new Error('runtime_command_lifecycle_binding_changed')
      }
      const executionLimits = resolveRuntimeCommandExecutionLimits(prepared.command)

      // No await separates the final cancellation check, durable fact/control
      // preparation, and native dispatch. Once dispatch begins, ordinary
      // cancellation owns process-tree termination; it cannot promise that side
      // effects did not run.
      const factPreparation = prepareProviderNeutralShellCommandFacts({
        context: {
          coordinator,
          capabilityId,
          sessionId: this.options.executionContext.sessionId,
        },
        workspaceOwnershipRoot: this.options.executionContext.workspaceRoot
          ?? prepared.plan.cwd.scopeRoot,
        plan: prepared.plan,
        lifecycle: currentLifecycle.binding,
        limits: executionLimits,
        ...(preparedExecution ? { preparedExecution } : {}),
      })
      if (!factPreparation.ok) {
        throw commandNotStartedError(readFactPreparationFailureReason(factPreparation.data))
      }
      commandFacts = factPreparation.binding
      const executionControl = commandFacts.executionControl
      if (!executionControl) {
        throw commandNotStartedError('runtime_command_execution_supervisor_unavailable')
      }
      const effectiveForegroundTimeoutMs = resolveShellCommandEffectiveForegroundTimeoutMs(
        currentLifecycle.binding,
      )
      // Sandbox preparation and managed-network revalidation may await Host
      // work. Recheck the frozen workspace/protected-metadata identities at
      // the last synchronous boundary before native process dispatch.
      this.assertTurnFilesystemCurrent()
      const launchAuthorization = this.assertLaunchAuthorizationCurrent(prepared)
      job = await (this.options.launchRuntimeCommandJob ?? launchNativeRuntimeCommandJob)({
        commandId: commandFacts.commandId,
        executionId: executionControl.executionId,
        executionControl,
        executablePath: prepared.plan.executablePath,
        targetExecutablePath: prepared.plan.targetExecutablePath,
        argv: prepared.plan.argv,
        cwd: prepared.plan.cwd.absolutePath,
        ...(launchAuthorization.authorizationExpiresAtMs === undefined
          ? {}
          : {
              authorizationExpiresAtMs: launchAuthorization.authorizationExpiresAtMs,
              authorizationExpiresAtUptimeMs:
                launchAuthorization.authorizationExpiresAtUptimeMs,
            }),
        ...(this.options.sandboxPolicyRootAuthorities === undefined
          ? {}
          : { sandboxPolicyRootAuthorities: this.options.sandboxPolicyRootAuthorities }),
        environment,
        foregroundTimeoutMs: effectiveForegroundTimeoutMs,
        backgroundLeaseMs: currentLifecycle.binding.backgroundLeaseMs,
        hardSafetyTimeoutMs: currentLifecycle.binding.hardSafetyTimeoutMs,
        maxOutputBytes: this.options.maxNativeOutputBytes
          ?? DEFAULT_NATIVE_OUTPUT_LIMIT_BYTES,
        sandboxLaunch,
        terminalSession: prepared.terminalSession,
      })
      if (job.targetProcessSpawnState === 'started') {
        try {
          commandFacts.spawnObserved()
        } catch {
          factChannelFailed = true
          await job.terminate('host_shutdown').catch(() => undefined)
          const terminal = await job.completion.catch(() => undefined)
          throw factPersistenceFailureAfterDispatch(terminal)
        }
      }
      commandCompletion = observeProviderNeutralCommandFactCompletion(
        commandFacts,
        job.completion.finally(() => { terminalObserved = true }),
      )
      factLifecycleAttached = true
      try {
        validateAuthenticatedLifecycleDeadlines(
          job,
          currentLifecycle.binding,
        )
        sandboxEvidence = validateLauncherSandboxEvidence(
          prepared.sandboxPolicy,
          job.sandboxEvidence,
          this.effectiveWindowsSandboxImplementation,
          this.sandboxPrivateDesktop,
          prepared.terminalSession,
        )
      } catch (error) {
        await job.terminate('host_shutdown').catch(() => undefined)
        let targetProcessSpawnState: 'not_started' | 'started' | 'unknown' = 'unknown'
        let targetProcessFinalStateKnown = false
        try {
          const terminal = await commandCompletion
          const targetProcess = trustedProviderNeutralTargetProcessState(terminal)
          if (targetProcess) {
            targetProcessSpawnState = targetProcess.spawnState
            targetProcessFinalStateKnown = targetProcess.finalStateKnown
          }
        } catch {
          // A rejected completion cannot prove that native dispatch did not
          // happen. Preserve the conservative post-dispatch truth for the
          // service boundary; it must never turn this into an automatic replay.
        }
        const reasonCode = error instanceof Error
          ? error.message
          : 'provider_neutral_windows_sandbox_evidence_invalid'
        throw Object.assign(new Error(reasonCode), {
          code: reasonCode,
          targetProcessSpawnState,
          targetProcessFinalStateKnown,
        })
      }
    } catch (error) {
      if (commandFacts && !factLifecycleAttached && !factChannelFailed) {
        try {
          recordProviderNeutralCommandLaunchFailure(commandFacts, error)
        } catch {
          materialization.dispose()
          throw factPersistenceFailureFrom(error)
        }
      }
      materialization.dispose()
      throw error
    }
    if (!job || !commandFacts || !commandCompletion) {
      materialization.dispose()
      throw new Error('runtime_command_execution_supervisor_unavailable')
    }
    const abortFromCaller = () => {
      if (terminalObserved || job.terminalObserved) return
      void job.terminate('cancelled').catch(() => undefined)
    }
    prepared.signal?.addEventListener('abort', abortFromCaller, { once: true })
    if (prepared.signal?.aborted) abortFromCaller()
    let backgroundReceipt: Promise<RuntimeCommandBackgroundedReceipt> | undefined
    let handoff: Promise<void> | undefined

    return Object.freeze({
      commandId: job.commandId,
      executionId: job.executionId,
      ...(job.pid === undefined ? {} : { pid: job.pid }),
      stdout: job.stdout,
      stderr: job.stderr,
      sandboxEvidence,
      terminalSession: job.terminalSession,
      get foregroundDeadlineAtMs() {
        return job.foregroundDeadlineAtMs
      },
      get hardSafetyDeadlineAtMs() {
        return job.hardSafetyDeadlineAtMs
      },
      get backgroundLeaseDeadlineAtMs() {
        return job.backgroundLeaseDeadlineAtMs
      },
      get terminalObserved() { return terminalObserved || job.terminalObserved === true },
      completion: commandCompletion.finally(() => {
        prepared.signal?.removeEventListener('abort', abortFromCaller)
        materialization.dispose()
      }),
      timeoutAuthority: 'backend' as const,
      writeStdin: async (data: string | Uint8Array) => {
        await job.writeStdin(data)
      },
      closeStdin: async () => {
        await job.closeStdin()
      },
      resizeTerminal: async (size: Readonly<{ columns: number; rows: number }>) => {
        await job.resizeTerminal(size)
      },
      prepareBackgroundHandoffReceipt: async () => {
        if (terminalObserved || job.terminalObserved) throw new Error('sandbox_command_not_running')
        if (!backgroundReceipt) {
          try {
            backgroundReceipt = Promise.resolve(commandFacts.backgrounded())
          } catch (error) {
            backgroundReceipt = Promise.reject(error)
          }
        }
        return await backgroundReceipt
      },
      handoff: async (receipt: RuntimeCommandBackgroundedReceipt) => {
        handoff ??= job.handoff(receipt)
          .then(() => undefined)
        await handoff
      },
      renewBackgroundLease: async () => {
        const now = Date.now()
        const hardSafetyDeadlineAtMs = job.hardSafetyDeadlineAtMs
        const currentDeadlineAtMs = job.backgroundLeaseDeadlineAtMs
        if (
          Number.isSafeInteger(currentDeadlineAtMs)
          && Number.isSafeInteger(hardSafetyDeadlineAtMs)
          && currentDeadlineAtMs! >= hardSafetyDeadlineAtMs!
        ) return
        if (
          !Number.isSafeInteger(now)
          || !Number.isSafeInteger(hardSafetyDeadlineAtMs)
          || hardSafetyDeadlineAtMs! <= now
        ) throw new Error('sandbox_command_background_lease_renewal_unavailable')
        const deadlineAtMs = Math.min(
          hardSafetyDeadlineAtMs!,
          now + prepared.lifecycle.backgroundLeaseMs,
        )
        if (
          Number.isSafeInteger(currentDeadlineAtMs)
          && currentDeadlineAtMs! >= deadlineAtMs
        ) return
        await job.extendBackgroundLease(deadlineAtMs)
      },
      killTree: async (_reason: SandboxCommandTerminationReason) => {
        await job.terminate(_reason)
      },
    })
  }

  private createSandboxLaunch(
    policy: Readonly<CommandSandboxPolicy>,
    offlineProxySettings: Readonly<HbsWindowsOfflineProxySettings>,
  ): ProviderNeutralRuntimeCommandSandboxLaunch {
    if (policy.mode === 'danger-full-access') {
      return Object.freeze({
        type: 'explicit_host_full_access',
        schemaVersion: 1,
        policySha256: policy.policySha256,
      })
    }
    const policyJson = serializeCommandSandboxPolicy(policy)
    if (this.effectiveWindowsSandboxImplementation === 'unelevated') {
      return Object.freeze({
        type: 'codex_native_windows_unelevated',
        schemaVersion: 1,
        policyJson,
        policySha256: policy.policySha256,
        usePrivateDesktop: this.sandboxPrivateDesktop,
      })
    }
    const stateRoot = this.options.resolveSandboxStateRoot?.()
      ?? defaultWindowsSandboxStateRoot()
    const ownerAccount = this.options.resolveOwnerAccount?.()
      ?? defaultWindowsOwnerAccount()
    if (!path.win32.isAbsolute(stateRoot) || stateRoot.includes('\0')
      || !ownerAccount || ownerAccount.includes('\0')) {
      throw new Error('provider_neutral_windows_sandbox_state_unavailable')
    }
    return Object.freeze({
      type: 'codex_native_windows_elevated',
      schemaVersion: 2,
      policyJson,
      policySha256: policy.policySha256,
      stateRoot: path.win32.normalize(stateRoot),
      ownerAccount,
      usePrivateDesktop: this.sandboxPrivateDesktop,
      offlineProxySettings,
    })
  }

  private assertTurnFilesystemCurrent(): void {
    if (this.options.revalidateTurnFilesystem?.() === false) {
      throw commandNotStartedError('hbs_permission_turn_workspace_identity_changed')
    }
  }

  private assertLaunchAuthorizationCurrent(
    prepared: PreparedLaunch,
  ): Readonly<{
    authorizationExpiresAtMs?: number
    authorizationExpiresAtUptimeMs?: number
  }> {
    const authorizedCanonicalWorkdir = this.options.authorizedCanonicalWorkdir
    if (
      typeof authorizedCanonicalWorkdir !== 'string'
      || authorizedCanonicalWorkdir.includes('\0')
      || !path.win32.isAbsolute(authorizedCanonicalWorkdir)
      || !sameWindowsPath(authorizedCanonicalWorkdir, prepared.plan.cwd.absolutePath)
    ) {
      throw commandNotStartedError('hbs_command_launch_authorization_invalid')
    }
    const hasWallClockDeadline = this.options.authorizationExpiresAt !== undefined
    const hasUptimeDeadline = this.options.authorizationExpiresAtUptimeMs !== undefined
    let authorizationExpiresAtMs: number | undefined
    if (hasWallClockDeadline !== hasUptimeDeadline) {
      throw commandNotStartedError('hbs_command_launch_authorization_invalid')
    }
    if (hasWallClockDeadline) {
      authorizationExpiresAtMs = Date.parse(this.options.authorizationExpiresAt)
      if (!isRuntimeCommandAuthorizationDeadlineCurrent({
        wallClockExpiresAtMs: authorizationExpiresAtMs,
        uptimeExpiresAtMs: this.options.authorizationExpiresAtUptimeMs,
        uptimeNowMs: (this.options.uptimeNow ?? readRuntimeCommandSystemUptimeMs)(),
      })) {
        throw commandNotStartedError('hbs_command_authorization_expired')
      }
    }
    return Object.freeze({
      ...(authorizationExpiresAtMs === undefined
        ? {}
        : {
            authorizationExpiresAtMs,
            authorizationExpiresAtUptimeMs: this.options.authorizationExpiresAtUptimeMs,
          }),
    })
  }

}

function readFactPreparationFailureReason(data: Readonly<Record<string, unknown>>): string {
  const reasonCode = typeof data.reasonCode === 'string' ? data.reasonCode : undefined
  return reasonCode && /^runtime_command_[a-z0-9_]{3,127}$/.test(reasonCode)
    ? reasonCode
    : 'runtime_command_fact_persistence_failed'
}

function validateAuthenticatedLifecycleDeadlines(
  job: RuntimeCommandJobHandle,
  lifecycle: Readonly<ShellCommandLifecycleBinding>,
): void {
  if (job.targetProcessSpawnState !== 'started') return
  const foregroundDeadlineAtMs = job.foregroundDeadlineAtMs
  const hardSafetyDeadlineAtMs = job.hardSafetyDeadlineAtMs
  const effectiveForegroundTimeoutMs = resolveShellCommandEffectiveForegroundTimeoutMs(lifecycle)
  const targetStartedAtMs = Number(foregroundDeadlineAtMs) - effectiveForegroundTimeoutMs
  const expectedHardSafetyDeadlineAtMs = targetStartedAtMs + lifecycle.hardSafetyTimeoutMs
  if (
    !Number.isSafeInteger(foregroundDeadlineAtMs)
    || foregroundDeadlineAtMs! <= 0
    || !Number.isSafeInteger(hardSafetyDeadlineAtMs)
    || hardSafetyDeadlineAtMs! <= 0
    || !Number.isSafeInteger(targetStartedAtMs)
    || targetStartedAtMs <= 0
    || !Number.isSafeInteger(expectedHardSafetyDeadlineAtMs)
    || hardSafetyDeadlineAtMs !== expectedHardSafetyDeadlineAtMs
    || foregroundDeadlineAtMs! > hardSafetyDeadlineAtMs!
  ) throw new Error('runtime_command_authenticated_deadline_invalid')
}

function observeProviderNeutralCommandFactCompletion(
  binding: RuntimeCommandFactBinding,
  completion: RuntimeCommandJobHandle['completion'],
): RuntimeCommandJobHandle['completion'] {
  return completion.then((terminal) => {
    try {
      const targetProcess = trustedProviderNeutralTargetProcessState(terminal)
        ?? Object.freeze({ spawnState: 'unknown' as const, finalStateKnown: false })
      if (!targetProcess.finalStateKnown) {
        binding.orphanedUnconfirmed()
      } else {
        binding.settled({
          targetProcessSpawnState: targetProcess.spawnState,
          finalStateKnown: true,
          ...(terminal.reasonCode ? { reasonCode: terminal.reasonCode } : {}),
          exitCode: terminal.exitCode,
          signal: terminal.signal,
        })
      }
      return terminal
    } catch (error) {
      return { ...terminal, factErrorCode: runtimeCommandFailureCode(error, 'runtime_command_fact_persistence_failed') }
    }
  }, (error) => {
    try {
      binding.orphanedUnconfirmed()
    } catch {
      throw factPersistenceFailureFrom(error)
    }
    throw error
  })
}

function recordProviderNeutralCommandLaunchFailure(
  binding: RuntimeCommandFactBinding,
  error: unknown,
): void {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : undefined
  const targetProcess = trustedProviderNeutralTargetProcessState(record)
    ?? Object.freeze({ spawnState: 'unknown' as const, finalStateKnown: false })
  const targetProcessSpawnState = targetProcess.spawnState
  const finalStateKnown = targetProcess.finalStateKnown
  const reasonCode = providerNeutralFactReasonCode(error)
    ?? 'runtime_command_execution_supervisor_unavailable'
  const exitCode = typeof record?.exitCode === 'number' || record?.exitCode === null
    ? record.exitCode
    : undefined
  const signal = typeof record?.signal === 'string' || record?.signal === null
    ? record.signal
    : undefined
  const controlLifecycleRecorded = record?.executionControlLifecycleRecorded === true

  if (!controlLifecycleRecorded && binding.commitHostDirectResult) {
    binding.commitHostDirectResult({
      targetProcessSpawnState,
      finalStateKnown,
      ...(reasonCode ? { reasonCode } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
    return
  }
  if (!finalStateKnown) {
    if (targetProcessSpawnState === 'started') binding.spawnObserved()
    binding.orphanedUnconfirmed()
    return
  }
  if (targetProcessSpawnState === 'started') binding.spawnObserved()
  binding.settled({
    targetProcessSpawnState,
    finalStateKnown: true,
    reasonCode,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
  })
}

function factPersistenceFailureAfterDispatch(
  terminal: Awaited<RuntimeCommandJobHandle['completion']> | undefined,
): Error {
  const target = trustedProviderNeutralTargetProcessState(terminal)
  return Object.assign(new Error('runtime_command_fact_persistence_failed'), {
    code: 'runtime_command_fact_persistence_failed',
    targetProcessSpawnState: target?.spawnState ?? 'unknown',
    targetProcessFinalStateKnown: target?.finalStateKnown ?? false,
  })
}

function commandNotStartedError(reasonCode: string): Error {
  return Object.assign(new Error(reasonCode), {
    code: reasonCode,
    targetProcessSpawnState: 'not_started' as const,
    targetProcessFinalStateKnown: true,
  })
}

function commandNotStartedErrorFrom(error: unknown, fallbackReasonCode: string): Error {
  const reasonCode = providerNeutralFactReasonCode(error) ?? fallbackReasonCode
  const diagnostics = projectWindowsCommandSandboxSetupDiagnostics(error)
  return Object.assign(commandNotStartedError(reasonCode), diagnostics ?? {})
}

function factPersistenceFailureFrom(error: unknown): Error {
  const target = providerNeutralFactTargetState(error)
  return Object.assign(new Error('runtime_command_fact_persistence_failed'), {
    code: 'runtime_command_fact_persistence_failed',
    targetProcessSpawnState: target?.spawnState ?? 'unknown',
    targetProcessFinalStateKnown: target?.finalStateKnown ?? false,
  })
}

function providerNeutralFactReasonCode(error: unknown): string | undefined {
  const record = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : undefined
  const candidate = typeof record?.reasonCode === 'string'
    ? record.reasonCode
    : typeof record?.code === 'string'
      ? record.code
      : error instanceof Error ? error.message : undefined
  return candidate && /^[a-z][a-z0-9_.-]{2,127}$/.test(candidate)
    ? candidate
    : undefined
}

function providerNeutralFactTargetState(error: unknown): Readonly<{
  spawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
}> | undefined {
  return trustedProviderNeutralTargetProcessState(error)
}

function trustedProviderNeutralTargetProcessState(value: unknown): Readonly<{
  spawnState: 'not_started' | 'started' | 'unknown'
  finalStateKnown: boolean
}> | undefined {
  const record = value && typeof value === 'object'
    ? value as Record<string, unknown>
    : undefined
  const spawnState = record?.targetProcessSpawnState
  const finalStateKnown = record?.targetProcessFinalStateKnown
  if (
    (spawnState !== 'not_started' && spawnState !== 'started' && spawnState !== 'unknown')
    || typeof finalStateKnown !== 'boolean'
    || (spawnState === 'not_started' && finalStateKnown !== true)
    || (spawnState === 'unknown' && finalStateKnown !== false)
  ) return undefined
  return Object.freeze({ spawnState, finalStateKnown })
}

function sameOfflineProxySettings(
  left: Readonly<HbsWindowsOfflineProxySettings>,
  right: Readonly<HbsWindowsOfflineProxySettings>,
): boolean {
  return left.allowLocalBinding === right.allowLocalBinding
    && left.proxyPorts.length === right.proxyPorts.length
    && left.proxyPorts.every((port, index) => port === right.proxyPorts[index])
}

function validateTargetTemporaryEnvironmentBinding(
  policy: Readonly<CommandSandboxPolicy>,
  baselineEnvironment: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): void {
  if (policy.mode === 'danger-full-access') return
  const expectedRoots = policy.windows?.temporary_write_roots
  if (!expectedRoots) {
    throw new Error('provider_neutral_windows_temporary_environment_policy_mismatch')
  }
  // TEMP/TMP may be present in the target environment without being writable.
  // Codex promotes them to Windows write authorities only when the active
  // PermissionProfile explicitly grants write access to :tmpdir.
  if (expectedRoots.length === 0) return
  const targetRoots = resolveRuntimeCommandTargetTemporaryEnvironment(
    baselineEnvironment,
    platform,
  ).roots
  if (
    targetRoots.length !== expectedRoots.length
    || targetRoots.some((root, index) => (
      path.win32.normalize(root).toLowerCase()
        !== path.win32.normalize(expectedRoots[index]!).toLowerCase()
    ))
  ) {
    throw new Error('provider_neutral_windows_temporary_environment_policy_mismatch')
  }

}

function validateLauncherSandboxEvidence(
  policy: Readonly<CommandSandboxPolicy>,
  value: RuntimeCommandSandboxEvidence | undefined,
  implementation: 'elevated' | 'unelevated',
  sandboxPrivateDesktop: boolean,
  expectedTerminalSession?: RuntimeCommandTerminalSession,
): RuntimeCommandSandboxEvidence {
  if (!value) throw new Error('provider_neutral_windows_sandbox_evidence_missing')
  let evidence: RuntimeCommandSandboxEvidence
  try {
    evidence = validateRuntimeCommandSandboxEvidence(value)
  } catch {
    throw new Error('provider_neutral_windows_sandbox_evidence_invalid')
  }
  const terminalSession = runtimeCommandSandboxEvidenceTerminalSession(evidence)
  if (!terminalSession
    || !sameRuntimeCommandTerminalSession(
      terminalSession,
      normalizeRuntimeCommandTerminalSession(expectedTerminalSession),
    )) {
    throw new Error('provider_neutral_windows_sandbox_evidence_terminal_mismatch')
  }
  if (evidence.policySha256 !== policy.policySha256) {
    throw new Error('provider_neutral_windows_sandbox_evidence_policy_mismatch')
  }
  if (policy.mode === 'danger-full-access') {
    if (evidence.type !== 'explicit_host_full_access') {
      throw new Error('provider_neutral_windows_sandbox_evidence_type_mismatch')
    }
    return evidence
  }
  const expectedType = implementation === 'elevated'
    ? 'codex_native_windows_elevated'
    : 'codex_native_windows_unelevated'
  if (evidence.type !== expectedType) {
    throw new Error('provider_neutral_windows_sandbox_evidence_type_mismatch')
  }
  const expectedNetworkEnforcement = implementation === 'elevated'
    ? policy.network.access === 'restricted'
      ? 'windows_firewall_offline_account'
      : 'online_account'
    : policy.network.access === 'restricted'
      ? 'environment_offline_controls'
      : 'enabled'
  if (
    evidence.networkAccess !== policy.network.access
    || evidence.networkEnforcement !== expectedNetworkEnforcement
    || (evidence.type === 'codex_native_windows_elevated'
      && evidence.managedNetworkProxy !== undefined)
  ) throw new Error('provider_neutral_windows_sandbox_evidence_network_mismatch')
  if (evidence.privateDesktopUsed !== sandboxPrivateDesktop) {
    throw new Error('provider_neutral_windows_sandbox_evidence_desktop_mismatch')
  }
  return evidence
}

export function defaultWindowsSandboxStateRoot(): string {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData || !path.win32.isAbsolute(localAppData)) {
    throw new Error('provider_neutral_windows_sandbox_state_unavailable')
  }
  return path.win32.join(localAppData, 'HongBaoShu', 'windows-sandbox')
}

export function defaultWindowsOwnerAccount(): string {
  const username = process.env.USERNAME
  const domain = process.env.USERDOMAIN
  if (!username) throw new Error('provider_neutral_windows_sandbox_owner_unavailable')
  return domain ? `${domain}\\${username}` : username
}


export function createProviderNeutralWindowsCommandLauncherFactory(
  options: ProviderNeutralWindowsCommandLauncherFactoryOptions,
) {
  return new ProviderNeutralWindowsCommandLauncherFactory(options)
}

function sameCommand(left: Readonly<ShellCommandInput>, right: Readonly<ShellCommandInput>) {
  return left.command === right.command
    && left.workdir === right.workdir
    && left.timeout === right.timeout
    && left.description === right.description
    && left.run_in_background === right.run_in_background
}

function sameLifecycle(
  left: Readonly<ShellCommandLifecycleBinding>,
  right: Readonly<ShellCommandLifecycleBinding>,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function sameWindowsPath(left: string, right: string): boolean {
  return path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase()
}

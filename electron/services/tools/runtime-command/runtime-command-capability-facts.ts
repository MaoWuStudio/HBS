// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import { createRuntimeCommandInvocationCoreHash } from './runtime-command-invocation-core-hash'
import { getRuntimeCommandFactUnavailableReason, type RuntimeCommandFactCoordinator } from './runtime-command-fact-coordinator'
import type { RuntimeCommandPreparedExecutionCredential } from './runtime-command-execution-credential'
import {
  hasOwn,
} from '../workspace-files/structured-tool-arguments'
import { buildCommandExecutionProfileForRunnerKind } from './command-execution-profile'
import { RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS } from '@shared/commands/runtimeCommandEnvironmentPolicy'
import {
  resolveRuntimeCommandFinalStateKnown,
  resolveRuntimeCommandTerminationIntentReasonCode,
  RuntimeCommandFactError,
  type RuntimeCommandCapabilityName,
  type RuntimeCommandFactBinding,
  type RuntimeCommandProcessRunnerKind,
  type RuntimeCommandSafeExecutionProfile,
  type RuntimeCommandTransitionPayload,
} from '@shared/commands/runtimeCommandFactSpine'
import type { RuntimeCommandInvocation } from './runtime-command-invocation'
import {
  RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES,
  resolveRuntimeCommandEffectiveLimits,
} from '@shared/commands/runtimeCommandLimits'
import type { RuntimeCommandResolvedInvocationPlan } from '@shared/commands/runtimeCommandResolvedInvocation'
import {
  resolveShellCommandEffectiveForegroundTimeoutMs,
  type ShellCommandLifecycleBinding,
} from '@shared/commands/shellCommandLifecycle'
import { withCommandExecutionTypedProjection } from './runtime-command-capability-projection'
import { SHELL_COMMAND_DEFAULT_TIMEOUT_MS } from '@shared/commands/shellCommandContract'

export interface RuntimeCommandExecutionLimits {
  timeoutMs: number
  foregroundTimeoutMs: number
  stallWatchdogMs: number
  maxOutputPreviewBytes: number
}

export function buildVerificationCommandInput(input: Record<string, unknown>) {
  const result: {
    templateId?: unknown
    params?: unknown
    command?: unknown
    argv?: unknown
  } = {
    templateId: input.templateId ?? input.template_id,
    params: input.params,
  }
  if (hasOwn(input, 'command')) {
    result.command = input.command
  } else if (hasOwn(input, 'cmd')) {
    result.command = input.cmd
  }
  if (hasOwn(input, 'argv')) {
    result.argv = input.argv
  }
  return result
}

export function resolveRuntimeCommandExecutionLimits(
  rawArgs: Readonly<{ timeout?: unknown }> | undefined,
): RuntimeCommandExecutionLimits {
  const args = rawArgs ?? {}
  const timeout = args.timeout ?? SHELL_COMMAND_DEFAULT_TIMEOUT_MS
  return resolveRuntimeCommandEffectiveLimits({
    timeoutValues: [timeout],
    // Process-output safety values remain separate from the ShellCommand
    // lifecycle. The lifecycle resolver independently binds foreground timeout,
    // automatic transition, lease, and hard ceiling.
  })
}

export function readRuntimeCommandTargetSpawnState(
  result: object,
): 'not_started' | 'started' | 'unknown' {
  const value = (result as Record<string, unknown>).targetProcessSpawnState
  return value === 'not_started' || value === 'started' || value === 'unknown'
    ? value
    : 'unknown'
}

export function readRuntimeCommandTargetFinalStateKnown(
  result: object,
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown',
): boolean {
  const value = (result as Record<string, unknown>).targetProcessFinalStateKnown
  return resolveRuntimeCommandFinalStateKnown({
    targetProcessSpawnState,
    observedFinalStateKnown: value,
  })
}

export function readRuntimeCommandTargetTerminationReason(result: object): string | undefined {
  const value = (result as Record<string, unknown>).targetTerminationReason
  return value === 'timeout'
    || value === 'output_limit'
    || value === 'resource_limit'
    || value === 'host_cancellation'
    || value === 'unknown'
    || value === 'none'
    ? value
    : undefined
}

export function commitRuntimeCommandResultFacts(
  binding: RuntimeCommandFactBinding,
  result: object,
): boolean {
  const record = result as Record<string, unknown>
  const targetProcessSpawnState = readRuntimeCommandTargetSpawnState(result)
  const targetProcessFinalStateKnown = readRuntimeCommandTargetFinalStateKnown(
    result,
    targetProcessSpawnState,
  )
  const targetTerminationReason = readRuntimeCommandTargetTerminationReason(result)
  const reasonCode = typeof record.reasonCode === 'string' ? record.reasonCode : undefined
  const evidenceRef = typeof record.evidenceRef === 'string' ? record.evidenceRef : undefined
  const exitCode = typeof record.exitCode === 'number' || record.exitCode === null
    ? record.exitCode
    : undefined
  const signal = typeof record.signal === 'string' || record.signal === null
    ? record.signal
    : undefined
  const sandboxAttempt = record.sandboxAttempt && typeof record.sandboxAttempt === 'object'
    ? record.sandboxAttempt as RuntimeCommandTransitionPayload['sandboxAttempt']
    : undefined
  const terminationReasonCode = resolveRuntimeCommandTerminationIntentReasonCode({
    targetTerminationReason,
    targetProcessFinalStateKnown,
    resultReasonCode: reasonCode,
  })
  if (binding.executionControl) {
    const commitHostDirectResult = binding.commitHostDirectResult
    if (!commitHostDirectResult) return false
    try {
      commitHostDirectResult({
        targetProcessSpawnState,
        finalStateKnown: targetProcessFinalStateKnown,
        ...(terminationReasonCode && targetProcessSpawnState !== 'not_started'
          ? { terminationReasonCode }
          : {}),
        ...(reasonCode ? { reasonCode } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(sandboxAttempt ? { sandboxAttempt } : {}),
        ...(evidenceRef ? { evidenceRef } : {}),
      })
      return true
    } catch {
      return false
    }
  }
  if (!targetProcessFinalStateKnown) {
    try {
      if (targetProcessSpawnState === 'started') {
        binding.spawnObserved(evidenceRef ? { evidenceRef } : undefined)
        if (terminationReasonCode) {
          binding.terminationRequested({
            reasonCode: terminationReasonCode,
            ...(evidenceRef ? { evidenceRef } : {}),
          })
        }
      }
      binding.orphanedUnconfirmed({
        ...(sandboxAttempt ? { sandboxAttempt } : {}),
        ...(evidenceRef ? { evidenceRef } : {}),
      })
      return true
    } catch {
      return false
    }
  }
  try {
    if (targetProcessSpawnState === 'started') {
      binding.spawnObserved(evidenceRef ? { evidenceRef } : undefined)
      if (terminationReasonCode) {
        binding.terminationRequested({
          reasonCode: terminationReasonCode,
          ...(evidenceRef ? { evidenceRef } : {}),
        })
      }
    }
    binding.settled({
      targetProcessSpawnState,
      finalStateKnown: true,
      ...(reasonCode ? { reasonCode } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(sandboxAttempt ? { sandboxAttempt } : {}),
      ...(evidenceRef ? { evidenceRef } : {}),
    })
    return true
  } catch {
    return false
  }
}

export function buildRuntimeCommandFactCommitFailure(
  toolName: 'run_command',
  binding: RuntimeCommandFactBinding,
  result: object,
) {
  const record = result as Record<string, unknown>
  const timestamp = new Date().toISOString()
  const startedAt = typeof record.startedAt === 'string' ? record.startedAt : timestamp
  const completedAt = typeof record.completedAt === 'string' ? record.completedAt : timestamp
  const durationMs = typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
    ? Math.max(0, record.durationMs)
    : 0
  const targetProcessSpawnState = readRuntimeCommandTargetSpawnState(result)
  const targetProcessFinalStateKnown = readRuntimeCommandTargetFinalStateKnown(
    result,
    targetProcessSpawnState,
  )
  const targetTerminationConfirmation = record.targetTerminationConfirmation === 'not_requested'
    || record.targetTerminationConfirmation === 'confirmed'
    || record.targetTerminationConfirmation === 'unconfirmed'
    ? record.targetTerminationConfirmation
    : targetProcessFinalStateKnown ? 'not_requested' : 'unconfirmed'
  const targetTerminationReason = readRuntimeCommandTargetTerminationReason(result)
    ?? (targetProcessFinalStateKnown ? 'none' : 'unknown')
  const helperProcessSpawnState = record.helperProcessSpawnState === 'not_started'
    || record.helperProcessSpawnState === 'started'
    || record.helperProcessSpawnState === 'unknown'
    ? record.helperProcessSpawnState
    : undefined
  const sandboxAttempt = record.sandboxAttempt && typeof record.sandboxAttempt === 'object'
    ? record.sandboxAttempt as RuntimeCommandTransitionPayload['sandboxAttempt']
    : undefined
  const observedExitCode = targetProcessSpawnState === 'started'
    && targetProcessFinalStateKnown
    && (typeof record.exitCode === 'number' || record.exitCode === null)
    ? record.exitCode
    : null
  const observedSignal = targetProcessSpawnState === 'started'
    && targetProcessFinalStateKnown
    && (typeof record.signal === 'string' || record.signal === null)
    ? record.signal
    : undefined
  return withCommandExecutionTypedProjection(toolName, {
    ok: false,
    status: 'unavailable' as const,
    ...(targetProcessSpawnState === 'not_started'
      ? { executed: false as const }
      : targetProcessSpawnState === 'started'
        ? { executed: true as const }
        : {}),
    reason: 'unavailable',
    reasonCode: 'runtime_command_fact_persistence_failed',
    targetProcessSpawnState,
    targetProcessFinalStateKnown,
    targetTerminationConfirmation,
    targetTerminationReason,
    ...(helperProcessSpawnState ? { helperProcessSpawnState } : {}),
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
    message: 'Durable command fact persistence failed while recording the Host result.',
    startedAt,
    completedAt,
    durationMs,
    exitCode: observedExitCode,
    ...(observedSignal !== undefined ? { signal: observedSignal } : {}),
    evidenceRef: `runtime-command:${binding.commandId}:fact-persistence-failed`,
  }, {
    commandId: binding.commandId,
  })
}

export function hashRuntimeCommandExecutionValue(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
}

export function runtimeCommandEnvironmentBaselineIntent(plan: RuntimeCommandResolvedInvocationPlan) {
  const runtimeManagedEnvironment = runtimeCommandManagedEnvironmentFactBinding(plan)
  return {
    environmentBaselineKind: plan.environment.baseline.kind,
    environmentBaselineDigest: plan.environment.baseline.entriesDigest,
    environmentBaselineEntryCount: plan.environment.baseline.entryKeys.length,
    ...runtimeManagedEnvironment,
  }
}

export function runtimeCommandManagedEnvironmentFactBinding(
  plan: RuntimeCommandResolvedInvocationPlan,
) {
  return runtimeCommandManagedEnvironmentKeySetFactBinding(
    plan.environment.runtimeManagedEntryKeys,
  )
}

export function runtimeCommandManagedEnvironmentKeySetFactBinding(
  entryKeys: readonly string[],
) {
  return {
    runtimeManagedEnvironmentEntryCount: entryKeys.length,
    runtimeManagedEnvironmentEntryKeySetHash: hashRuntimeCommandExecutionValue({
      schemaVersion: 1,
      entryKeys,
    }),
  }
}

export function runtimeCommandRestrictedManagedEnvironmentFactBinding() {
  return runtimeCommandManagedEnvironmentKeySetFactBinding(
    RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS,
  )
}

export function runtimeCommandEnvironmentBaselineFactPolicy(
  plan: RuntimeCommandResolvedInvocationPlan,
): RuntimeCommandSafeExecutionProfile['envPolicy'] {
  if (plan.environment.baseline.kind === 'shell-environment-policy') {
    return 'host_codex_shell_environment_policy'
  }
  return plan.environment.baseline.kind === 'full-access-sanitized-host-profile'
    ? 'host_bound_sanitized_environment_baseline'
    : 'host_restricted_private_environment_baseline'
}

export function prepareRuntimeRunCommandFullAccessFacts(input: {
  context: RuntimeCommandFactExecutionContext
  workspaceOwnershipRoot: string
  invocation: RuntimeCommandInvocation
  plan: RuntimeCommandResolvedInvocationPlan
  command: string
  timeoutMs: number
  maxOutputPreviewBytes: number
  foregroundTimeoutMs: number
  stallWatchdogMs: number
}) {
  const invocationCoreHash = createRuntimeCommandInvocationCoreHash(input.plan)
  return prepareRuntimeCommandFacts({
    context: input.context,
    capabilityName: 'run_command',
    runnerKind: 'general_run_command',
    workspaceRoot: input.workspaceOwnershipRoot,
    normalizedIntent: {
      invocationRef: hashRuntimeCommandExecutionValue({
        schemaVersion: input.invocation.schemaVersion,
        shell: input.invocation.shell,
        requestedSandboxProfile: input.invocation.requestedSandboxProfile,
        command: input.command,
        cwd: input.plan.cwd.absolutePath,
        environmentHash: input.plan.environment.environmentHash,
      }),
      executableRef: hashRuntimeCommandExecutionValue({
        path: input.plan.executablePath,
      }),
      targetExecutableRef: hashRuntimeCommandExecutionValue({
        path: input.plan.targetExecutablePath,
      }),
      argvRef: hashRuntimeCommandExecutionValue(input.plan.argv),
      effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
      cwdLocation: input.plan.cwd.location,
      environmentRefCount: input.plan.environment.requestedRefs.length,
      environmentHash: input.plan.environment.environmentHash,
      ...runtimeCommandEnvironmentBaselineIntent(input.plan),
      networkPolicy: input.plan.environment.networkPolicy,
      networkPolicyHash: input.plan.environment.networkPolicyHash,
    },
    safeExecutionProfile: buildRuntimeCommandSafeExecutionProfile({
      runnerKind: 'general_run_command',
      timeoutMs: input.timeoutMs,
      maxOutputPreviewBytes: input.maxOutputPreviewBytes,
      maxOutputBytes: RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES,
      foregroundTimeoutMs: input.foregroundTimeoutMs,
      stallWatchdogMs: input.stallWatchdogMs,
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: runtimeCommandEnvironmentBaselineFactPolicy(input.plan),
      ...runtimeCommandManagedEnvironmentFactBinding(input.plan),
      sandboxMode: 'none_unsandboxed_host',
      invocationCoreHash,
      networkPolicy: input.plan.environment.networkPolicy,
      networkPolicyHash: input.plan.environment.networkPolicyHash,
    }),
  })
}

/**
 * Prepares the durable fact/control identity for the Provider-neutral
 * ShellCommand path after Host resolution and before the
 * native broker is dispatched.
 *
 * The resolved plan and lifecycle are represented only by deterministic
 * digests in the durable intent. In particular, command/environment values
 * and the user-facing description are never copied into the fact record.
 */
export function prepareProviderNeutralShellCommandFacts(input: {
  context: RuntimeCommandFactExecutionContext
  workspaceOwnershipRoot: string
  plan: RuntimeCommandResolvedInvocationPlan
  lifecycle: Readonly<ShellCommandLifecycleBinding>
  limits: RuntimeCommandExecutionLimits
  preparedExecution?: RuntimeCommandPreparedExecutionCredential
}) {
  const restrictedProfile = input.plan.effectiveSandboxProfile !== 'full-access'
  const lifecycleForegroundMs = resolveShellCommandEffectiveForegroundTimeoutMs(
    input.lifecycle,
  )
  return prepareRuntimeCommandFacts({
    context: input.context,
    capabilityName: 'run_command',
    runnerKind: 'general_run_command',
    workspaceRoot: input.workspaceOwnershipRoot,
    ...(input.preparedExecution ? { preparedExecution: input.preparedExecution } : {}),
    normalizedIntent: {
      planRef: hashRuntimeCommandExecutionValue(input.plan),
      lifecycleRef: hashRuntimeCommandExecutionValue(input.lifecycle),
      executionLimitsRef: hashRuntimeCommandExecutionValue(input.limits),
      invocationRef: hashRuntimeCommandExecutionValue({
        schemaVersion: input.plan.schemaVersion,
        shell: input.plan.shell,
        effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
        cwd: input.plan.cwd.absolutePath,
        environmentHash: input.plan.environment.environmentHash,
      }),
      executableRef: hashRuntimeCommandExecutionValue({
        path: input.plan.executablePath,
        executionSupportRoots: input.plan.executionSupportRoots,
      }),
      targetExecutableRef: hashRuntimeCommandExecutionValue({
        path: input.plan.targetExecutablePath,
      }),
      argvRef: hashRuntimeCommandExecutionValue(input.plan.argv),
      runInBackground: input.lifecycle.runInBackground,
      backgroundEnabled: input.lifecycle.backgroundEnabled,
      foregroundTimeoutMs: input.lifecycle.foregroundTimeoutMs,
      autoBackgroundAfterMs: input.lifecycle.autoBackgroundAfterMs,
      backgroundLeaseMs: input.lifecycle.backgroundLeaseMs,
      hardSafetyTimeoutMs: input.lifecycle.hardSafetyTimeoutMs,
      effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
      cwdLocation: input.plan.cwd.location,
      environmentRefCount: input.plan.environment.requestedRefs.length,
      environmentHash: input.plan.environment.environmentHash,
      ...runtimeCommandEnvironmentBaselineIntent(input.plan),
      networkPolicy: input.plan.environment.networkPolicy,
      networkPolicyHash: input.plan.environment.networkPolicyHash,
    },
    safeExecutionProfile: buildRuntimeCommandSafeExecutionProfile({
      runnerKind: 'general_run_command',
      // `timeoutMs` remains the actual process safety ceiling in the legacy
      // fact schema. Model/foreground timers are separately bound above.
      timeoutMs: input.lifecycle.hardSafetyTimeoutMs,
      maxOutputPreviewBytes: input.limits.maxOutputPreviewBytes,
      maxOutputBytes: RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES,
      foregroundTimeoutMs: lifecycleForegroundMs,
      stallWatchdogMs: Math.min(
        input.limits.stallWatchdogMs,
        input.lifecycle.hardSafetyTimeoutMs,
      ),
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: runtimeCommandEnvironmentBaselineFactPolicy(input.plan),
      sandboxMode: restrictedProfile
        ? 'codex_compatible_sandbox_policy'
        : 'none_unsandboxed_host',
      ...runtimeCommandManagedEnvironmentFactBinding(input.plan),
      invocationCoreHash: createRuntimeCommandInvocationCoreHash(input.plan),
      networkPolicy: input.plan.environment.networkPolicy,
      networkPolicyHash: input.plan.environment.networkPolicyHash,
    }),
  })
}

export type RuntimeCommandFactExecutionContext = {
  coordinator?: RuntimeCommandFactCoordinator
  capabilityId: string
  sessionId?: string
}

export type RuntimeCommandFactPreparation =
  | { ok: true; binding: RuntimeCommandFactBinding }
  | { ok: false; data: Record<string, unknown> }

export function prepareRuntimeCommandFacts(input: {
  context: RuntimeCommandFactExecutionContext
  capabilityName: RuntimeCommandCapabilityName
  runnerKind: RuntimeCommandProcessRunnerKind
  workspaceRoot: string
  normalizedIntent: unknown
  safeExecutionProfile: RuntimeCommandSafeExecutionProfile
  preparedExecution?: RuntimeCommandPreparedExecutionCredential
}): RuntimeCommandFactPreparation {
  const coordinator = input.context.coordinator
  if (!coordinator || coordinator.readiness() !== 'ready') {
    return {
      ok: false,
      data: buildRuntimeCommandFactPreparationFailure(coordinator?.unavailableReason?.() ?? getRuntimeCommandFactUnavailableReason()),
    }
  }
  try {
    return {
      ok: true,
      binding: coordinator.prepare({
        capabilityId: input.context.capabilityId,
        capabilityName: input.capabilityName,
        runnerKind: input.runnerKind,
        ...(input.context.sessionId ? { sessionId: input.context.sessionId } : {}),
        workspacePath: input.workspaceRoot,
        normalizedIntent: input.normalizedIntent,
        safeExecutionProfile: input.safeExecutionProfile,
        ...(input.preparedExecution ? { preparedExecution: input.preparedExecution } : {}),
      }),
    }
  } catch (error) {
    const reasonCode = error instanceof RuntimeCommandFactError
      ? error.code
      : 'runtime_command_fact_persistence_failed'
    return {
      ok: false,
      data: buildRuntimeCommandFactPreparationFailure(reasonCode),
    }
  }
}

export function buildRuntimeCommandFactPreparationFailure(reasonCode: string) {
  const timestamp = new Date().toISOString()
  return {
    ok: false,
    status: 'unavailable' as const,
    executed: false as const,
    targetProcessSpawnState: 'not_started' as const,
    reasonCode,
    message: reasonCode === 'runtime_command_fact_spine_unavailable'
      ? 'Durable command fact spine is unavailable.'
      : 'Durable command fact persistence failed before process start.',
    startedAt: timestamp,
    completedAt: timestamp,
    durationMs: 0,
    exitCode: null,
    evidenceRef: `runtime-command-fact:${reasonCode}`,
  }
}

export function buildRuntimeCommandSafeExecutionProfile(input: {
  runnerKind: RuntimeCommandProcessRunnerKind
  timeoutMs: number
  maxOutputPreviewBytes: number
  maxOutputBytes: number
  sandboxMode?: RuntimeCommandSafeExecutionProfile['sandboxMode']
  shellMode?: RuntimeCommandSafeExecutionProfile['shellMode']
  cwdPolicy?: RuntimeCommandSafeExecutionProfile['cwdPolicy']
  envPolicy?: RuntimeCommandSafeExecutionProfile['envPolicy']
  foregroundTimeoutMs?: number
  stallWatchdogMs?: number
  runtimeManagedEnvironmentEntryCount?: number
  runtimeManagedEnvironmentEntryKeySetHash?: string
  networkPolicy?: RuntimeCommandSafeExecutionProfile['networkPolicy']
  networkPolicyHash?: string
  invocationCoreHash?: string
}): RuntimeCommandSafeExecutionProfile {
  const base = buildCommandExecutionProfileForRunnerKind(input.runnerKind)
  if (
    base.shellMode === 'not_applicable'
    || base.cwdPolicy === 'not_applicable'
    || base.cwdPolicy === 'background_task_existing_workspace'
    || base.envPolicy === 'not_applicable'
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return {
    schemaVersion: 1,
    outputContractVersion: 1,
    runnerKind: input.runnerKind,
    shellMode: input.shellMode ?? base.shellMode,
    cwdPolicy: input.cwdPolicy ?? base.cwdPolicy,
    envPolicy: input.envPolicy ?? base.envPolicy,
    sandboxMode: input.sandboxMode ?? 'none_unsandboxed_host',
    timeoutMs: input.timeoutMs,
    maxOutputPreviewBytes: input.maxOutputPreviewBytes,
    maxOutputBytes: input.maxOutputBytes,
    ...(input.foregroundTimeoutMs !== undefined
      ? { foregroundTimeoutMs: input.foregroundTimeoutMs }
      : {}),
    ...(input.stallWatchdogMs !== undefined ? { stallWatchdogMs: input.stallWatchdogMs } : {}),
    ...(input.runtimeManagedEnvironmentEntryCount !== undefined
      ? { runtimeManagedEnvironmentEntryCount: input.runtimeManagedEnvironmentEntryCount }
      : {}),
    ...(input.runtimeManagedEnvironmentEntryKeySetHash
      ? { runtimeManagedEnvironmentEntryKeySetHash: input.runtimeManagedEnvironmentEntryKeySetHash }
      : {}),
    ...(input.networkPolicy ? { networkPolicy: input.networkPolicy } : {}),
    ...(input.networkPolicyHash ? { networkPolicyHash: input.networkPolicyHash } : {}),
    ...(input.invocationCoreHash ? { invocationCoreHash: input.invocationCoreHash } : {}),
  }
}

// SPDX-License-Identifier: MPL-2.0
import {
  COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION,
  parseCommandExecutionTypedRunnerResultProjection,
  type CommandExecutionTargetProcessSpawnState,
  type CommandExecutionTypedRunnerResultProjection,
} from './commandExecutionStatusProjection'
import {
  parseCommandExecutionSandboxAttemptTruth,
  type CommandExecutionSandboxAttemptTruth,
} from './commandExecutionSandboxAttempt'

export interface RuntimeCommandExecutionEventFacts {
  schemaVersion: 1
  capabilityName: CommandExecutionTypedRunnerResultProjection['capabilityName']
  runnerKind: CommandExecutionTypedRunnerResultProjection['runnerKind']
  status: CommandExecutionTypedRunnerResultProjection['status']
  ok: boolean
  targetProcessSpawnState: CommandExecutionTargetProcessSpawnState
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
  sandboxAttempt?: CommandExecutionSandboxAttemptTruth
}

const RUNTIME_COMMAND_EXECUTION_EVENT_FACT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'status',
  'ok',
  'targetProcessSpawnState',
  'reasonCode',
  'exitCode',
  'signal',
  'sandboxAttempt',
])

const DEFAULT_HOST_SHELL_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'executionDisposition',
  'canFallbackToUnsandboxed',
])

const HOST_FULL_ACCESS_EXECUTION_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'sharedProfile',
  'backendKind',
  'filesystemIsolation',
  'networkIsolation',
  'childProcessContainment',
  'executionDisposition',
  'targetProcessSpawnState',
  'networkPolicy',
  'canFallbackToUnsandboxed',
  'reasonCode',
])

const FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'eligibility',
  'executionDisposition',
  'helperInvoked',
  'canFallbackToUnsandboxed',
])

const WINDOWS_SANDBOX_ATTEMPT_KEYS = new Set([
  ...FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS,
  'reasonCode',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS = new Set([
  'schemaVersion',
  'capabilityName',
  'runnerKind',
  'attemptKind',
  'sandboxRequested',
  'sandboxProfile',
  'executionDisposition',
  'helperProcessSpawnState',
  'targetProcessSpawnState',
  'networkPolicy',
  'canFallbackToUnsandboxed',
  'reasonCode',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS,
  'sharedProfile',
  'backendKind',
  'filesystemIsolation',
  'networkIsolation',
  'childProcessContainment',
  'helperIdentityRef',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS,
  'temporaryLayoutCleanup',
  'securityRecovery',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS,
  'attemptId',
  'writeScopeRef',
  'candidateRef',
  'authorityDisposition',
  'writebackDisposition',
  'operation',
  'nativeReceiptRef',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V5_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS,
  'readRootSetRef',
  'enforcementDisposition',
  'securityMutationOperations',
  'securityRestore',
])

const WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V6_KEYS = new Set([
  ...WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS,
  'readRootSetRef',
  'enforcementDisposition',
  'securityMutationOperations',
  'securityRestore',
])

const ELIGIBLE_ELIGIBILITY_KEYS = new Set(['status'])
const INELIGIBLE_ELIGIBILITY_KEYS = new Set(['status', 'reasonCode'])

export function parseRuntimeCapabilityCommandExecutionProjection(input: {
  capabilityName: string
  output: unknown
}): CommandExecutionTypedRunnerResultProjection | null {
  if (!isRecord(input.output) || input.output.toolName !== input.capabilityName) {
    return null
  }
  const data = isRecord(input.output.data) ? input.output.data : null
  if (!data) {
    return null
  }
  return parseCommandExecutionTypedRunnerResultProjection({
    capabilityName: input.capabilityName,
    value: data.commandExecution,
  })
}

export function projectRuntimeCommandExecutionEventFacts(input: {
  capabilityName: string
  output: unknown
}): RuntimeCommandExecutionEventFacts | undefined {
  const projection = parseRuntimeCapabilityCommandExecutionProjection(input)
  const targetProcessSpawnState = projection?.targetProcessSpawnState
  if (!projection || !targetProcessSpawnState) {
    return undefined
  }
  return projectTypedCommandExecutionEventFacts(projection, targetProcessSpawnState)
}

export function parseRuntimeCommandExecutionEventFacts(
  value: unknown,
): RuntimeCommandExecutionEventFacts | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || !hasOnlyEventFactKeys(value)) {
    return undefined
  }
  if (
    typeof value.capabilityName !== 'string'
    || typeof value.ok !== 'boolean'
    || !hasRequiredEventFactKeys(value)
    || ('reasonCode' in value && typeof value.reasonCode !== 'string')
    || ('exitCode' in value && typeof value.exitCode !== 'number' && value.exitCode !== null)
    || ('signal' in value && typeof value.signal !== 'string' && value.signal !== null)
  ) {
    return undefined
  }

  let sandboxAttempt: CommandExecutionSandboxAttemptTruth | undefined
  if ('sandboxAttempt' in value) {
    if (!hasExactSandboxAttemptKeys(value.sandboxAttempt)) {
      return undefined
    }
    sandboxAttempt = parseCommandExecutionSandboxAttemptTruth(value.sandboxAttempt)
    if (
      !sandboxAttempt
      || sandboxAttempt.capabilityName !== value.capabilityName
      || sandboxAttempt.runnerKind !== value.runnerKind
      || (
        (
          sandboxAttempt.attemptKind === 'windows_command_runner_sandbox'
          || sandboxAttempt.attemptKind === 'host_full_access_execution'
        )
        && sandboxAttempt.targetProcessSpawnState !== value.targetProcessSpawnState
      )
    ) {
      return undefined
    }
  }

  const projection = parseCommandExecutionTypedRunnerResultProjection({
    capabilityName: value.capabilityName,
    value: {
      schemaVersion: COMMAND_EXECUTION_TYPED_RUNNER_RESULT_SCHEMA_VERSION,
      capabilityName: value.capabilityName,
      runnerKind: value.runnerKind,
      status: value.status,
      ok: value.ok,
      targetProcessSpawnState: value.targetProcessSpawnState,
      ...('reasonCode' in value ? { reasonCode: value.reasonCode } : {}),
      ...('exitCode' in value ? { exitCode: value.exitCode } : {}),
      ...('signal' in value ? { signal: value.signal } : {}),
      ...(sandboxAttempt ? { sandboxAttempt } : {}),
    },
  })
  const targetProcessSpawnState = projection?.targetProcessSpawnState
  if (!projection || !targetProcessSpawnState) {
    return undefined
  }
  return projectTypedCommandExecutionEventFacts(projection, targetProcessSpawnState)
}

function projectTypedCommandExecutionEventFacts(
  projection: CommandExecutionTypedRunnerResultProjection,
  targetProcessSpawnState: CommandExecutionTargetProcessSpawnState,
): RuntimeCommandExecutionEventFacts {
  return {
    schemaVersion: 1,
    capabilityName: projection.capabilityName,
    runnerKind: projection.runnerKind,
    status: projection.status,
    ok: projection.ok,
    targetProcessSpawnState,
    ...(projection.reasonCode !== undefined ? { reasonCode: projection.reasonCode } : {}),
    ...(projection.exitCode !== undefined ? { exitCode: projection.exitCode } : {}),
    ...(projection.signal !== undefined ? { signal: projection.signal } : {}),
    ...(projection.sandboxAttempt ? { sandboxAttempt: projection.sandboxAttempt } : {}),
  }
}

function hasOnlyEventFactKeys(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => RUNTIME_COMMAND_EXECUTION_EVENT_FACT_KEYS.has(key))
}

function hasExactSandboxAttemptKeys(value: unknown): boolean {
  if (!isRecord(value)) {
    return false
  }
  if (value.attemptKind === 'default_host_shell') {
    return hasOnlyKeys(value, DEFAULT_HOST_SHELL_ATTEMPT_KEYS)
  }
  if (value.attemptKind === 'host_full_access_execution') {
    return hasOnlyKeys(value, HOST_FULL_ACCESS_EXECUTION_ATTEMPT_KEYS)
  }
  if (value.attemptKind === 'future_windows_generic_argv_sandbox') {
    return hasOnlyKeys(value, FUTURE_WINDOWS_SANDBOX_ATTEMPT_KEYS)
      && hasExactEligibilityKeys(value.eligibility)
  }
  if (value.attemptKind === 'windows_generic_argv_sandbox') {
    return hasOnlyKeys(value, WINDOWS_SANDBOX_ATTEMPT_KEYS)
      && hasExactEligibilityKeys(value.eligibility)
  }
  if (value.attemptKind === 'windows_command_runner_sandbox') {
    const allowedKeys = value.schemaVersion === 6
      ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V6_KEYS
      : value.schemaVersion === 5
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V5_KEYS
      : value.schemaVersion === 4
      ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V4_KEYS
      : value.schemaVersion === 3
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V3_KEYS
      : value.schemaVersion === 2
        ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_V2_KEYS
        : value.schemaVersion === 1
          ? WINDOWS_COMMAND_RUNNER_SANDBOX_ATTEMPT_KEYS
          : undefined
    if (!allowedKeys) return false
    return hasOnlyKeys(
      value,
      allowedKeys,
    )
  }
  return false
}

function hasExactEligibilityKeys(value: unknown): boolean {
  if (!isRecord(value)) {
    return false
  }
  if (value.status === 'eligible') {
    return hasOnlyKeys(value, ELIGIBLE_ELIGIBILITY_KEYS)
  }
  if (value.status === 'ineligible') {
    return hasOnlyKeys(value, INELIGIBLE_ELIGIBILITY_KEYS)
  }
  return false
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key))
}

function hasRequiredEventFactKeys(value: Record<string, unknown>): boolean {
  return 'capabilityName' in value
    && 'runnerKind' in value
    && 'status' in value
    && 'ok' in value
    && 'targetProcessSpawnState' in value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

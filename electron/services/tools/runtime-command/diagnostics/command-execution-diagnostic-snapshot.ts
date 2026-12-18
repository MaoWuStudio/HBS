// SPDX-License-Identifier: MPL-2.0
import {
  buildCommandExecutionEnvelope,
  COMMAND_EXECUTION_ENVELOPE_SCHEMA_VERSION,
} from './command-execution-envelope'
import type {
  CommandExecutionEnvelope,
  CommandExecutionEnvelopeInput,
  CommandRunnerKind,
  CommandExecutionRunnerDescriptor,
} from '@shared/commands/commandExecutionContract'
import {
  getCommandExecutionRunnerKindForCapabilityName,
  getCommandExecutionRunnerDescriptor,
} from '@shared/commands/commandExecutionRunnerInventory'
import {
  getCommandExecutionTerminationDescriptor,
  type CommandExecutionTerminationDescriptor,
} from './command-execution-failure-taxonomy'
import {
  adaptRegisteredWorkspaceCommandRunResultToEnvelopeInput,
  adaptRuntimeCommandRunResultToEnvelopeInput,
  type DirectExecCommandResultLike,
  type RuntimeCommandResultLike,
} from './command-execution-result-adapters'
import {
  normalizeDirectExecCommandResultStatus,
  normalizeRuntimeCommandResultStatus,
  parseCommandExecutionTypedRunnerResultProjection,
  type DirectExecCommandResultStatus,
  type CommandExecutionTypedRunnerResultProjection,
  type RuntimeCommandResultStatus,
} from '@shared/commands/commandExecutionStatusProjection'

interface CommandExecutionDiagnosticRequestLike {
  capability: { name: string }
}

interface CommandExecutionDiagnosticResultLike {
  status?: string | null
  output?: unknown
}

export const COMMAND_EXECUTION_DIAGNOSTIC_SNAPSHOT_SCHEMA_VERSION = '2026-07-13.command-execution-diagnostic-snapshot.v1' as const

export interface CommandExecutionDiagnosticSnapshot {
  schemaVersion: typeof COMMAND_EXECUTION_DIAGNOSTIC_SNAPSHOT_SCHEMA_VERSION
  envelopeSchemaVersion: typeof COMMAND_EXECUTION_ENVELOPE_SCHEMA_VERSION
  modelVisible: false
  canCreateRuntimeEvent: false
  canExpandToolSurface: false
  envelope: CommandExecutionEnvelope
  runner: CommandExecutionRunnerDescriptor
  termination: CommandExecutionTerminationDescriptor
  /** Host-local output/log evidence state; contains no output or path data. */
  localEvidenceStatus?: CommandExecutionTypedRunnerResultProjection['localEvidenceStatus']
  /** Safe native process truth retained when capability failure is projection-only. */
  processResult?: CommandExecutionTypedRunnerResultProjection['processResult']
}

type CommandCapabilityResultProjectorStatus = RuntimeCommandResultStatus | DirectExecCommandResultStatus
type CommandExecutionResultCapabilityName = 'run_command' | 'run_workspace_command'

export interface CommandExecutionCapabilityResultProjector {
  capabilityName: CommandExecutionResultCapabilityName
  runnerKind: CommandRunnerKind
  normalizeStatus: (status: unknown, reasonCode: unknown) => CommandCapabilityResultProjectorStatus | null
  buildSnapshot: (result: {
    ok: boolean
    status: CommandCapabilityResultProjectorStatus
    exitCode?: number | null
    signal?: string | null
    targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
    targetProcessFinalStateKnown?: boolean
  }) => CommandExecutionDiagnosticSnapshot
}

export type CommandExecutionTypedRunnerResult = CommandExecutionTypedRunnerResultProjection

export function buildCommandExecutionDiagnosticSnapshot(
  input: CommandExecutionEnvelopeInput,
): CommandExecutionDiagnosticSnapshot {
  const envelope = buildCommandExecutionEnvelope(input)
  return {
    schemaVersion: COMMAND_EXECUTION_DIAGNOSTIC_SNAPSHOT_SCHEMA_VERSION,
    envelopeSchemaVersion: COMMAND_EXECUTION_ENVELOPE_SCHEMA_VERSION,
    modelVisible: false,
    canCreateRuntimeEvent: false,
    canExpandToolSurface: false,
    envelope,
    runner: getCommandExecutionRunnerDescriptor(envelope.runnerKind),
    termination: getCommandExecutionTerminationDescriptor(envelope.terminationKind),
  }
}

export function buildDiagnosticSnapshotFromRuntimeCommandResult(
  result: RuntimeCommandResultLike,
): CommandExecutionDiagnosticSnapshot {
  return buildCommandExecutionDiagnosticSnapshot(
    adaptRuntimeCommandRunResultToEnvelopeInput(result),
  )
}

export function buildDiagnosticSnapshotFromRegisteredWorkspaceCommandResult(
  result: DirectExecCommandResultLike,
): CommandExecutionDiagnosticSnapshot {
  return buildCommandExecutionDiagnosticSnapshot(
    adaptRegisteredWorkspaceCommandRunResultToEnvelopeInput(result),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readRuntimeCapabilityOutputData(
  result: CommandExecutionDiagnosticResultLike,
  toolName: string,
): Record<string, unknown> | null {
  if (!isRecord(result.output) || result.output.toolName !== toolName || !isRecord(result.output.data)) {
    return null
  }
  return result.output.data
}

export const COMMAND_EXECUTION_CAPABILITY_RESULT_PROJECTORS = [
  {
    capabilityName: 'run_command',
    runnerKind: 'general_run_command',
    normalizeStatus: normalizeRuntimeCommandResultStatus,
    buildSnapshot: (result) => buildDiagnosticSnapshotFromRuntimeCommandResult({
      ...result,
      status: result.status as RuntimeCommandResultStatus,
    }),
  },
  {
    capabilityName: 'run_workspace_command',
    runnerKind: 'registered_workspace_command',
    normalizeStatus: normalizeDirectExecCommandResultStatus,
    buildSnapshot: (result) => buildDiagnosticSnapshotFromRegisteredWorkspaceCommandResult({
      ...result,
      status: result.status as DirectExecCommandResultStatus,
    }),
  },
] as const satisfies readonly CommandExecutionCapabilityResultProjector[]

function getCommandExecutionCapabilityResultProjector(
  capabilityName: string,
): CommandExecutionCapabilityResultProjector | null {
  return COMMAND_EXECUTION_CAPABILITY_RESULT_PROJECTORS.find(
    (entry) => entry.capabilityName === capabilityName,
  ) ?? null
}

function withExitSignal<T extends { ok: boolean; status: string }>(
  input: T,
  values: {
    exitCode?: number | null
    signal?: string | null
    targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
    targetProcessFinalStateKnown?: boolean
  },
): T & {
  exitCode?: number | null
  signal?: string | null
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  targetProcessFinalStateKnown?: boolean
} {
  return {
    ...input,
    ...(values.exitCode !== undefined ? { exitCode: values.exitCode } : {}),
    ...(values.signal !== undefined ? { signal: values.signal } : {}),
    ...(values.targetProcessSpawnState !== undefined
      ? { targetProcessSpawnState: values.targetProcessSpawnState }
      : {}),
    ...(values.targetProcessFinalStateKnown !== undefined
      ? { targetProcessFinalStateKnown: values.targetProcessFinalStateKnown }
      : {}),
  }
}

export function parseCommandExecutionTypedRunnerResult(
  request: CommandExecutionDiagnosticRequestLike,
  result: CommandExecutionDiagnosticResultLike,
): CommandExecutionTypedRunnerResult | null {
  const projector = getCommandExecutionCapabilityResultProjector(request.capability.name)
  if (!projector) {
    return null
  }
  const data = readRuntimeCapabilityOutputData(result, projector.capabilityName)
  if (!data) {
    return null
  }
  return parseCommandExecutionTypedRunnerResultProjection({
    capabilityName: projector.capabilityName,
    value: data.commandExecution,
  })
}

function buildPreStartCommandExecutionDiagnosticSnapshotForCapabilityResult(
  request: CommandExecutionDiagnosticRequestLike,
  result: CommandExecutionDiagnosticResultLike,
): CommandExecutionDiagnosticSnapshot | null {
  const runnerKind = getCommandExecutionRunnerKindForCapabilityName(request.capability.name)
  if (!runnerKind) {
    return null
  }
  if (result.status !== 'blocked') {
    return null
  }
  return buildCommandExecutionDiagnosticSnapshot({
    runnerKind,
    sourceStatus: 'policy_blocked',
  })
}

export function buildCommandExecutionDiagnosticSnapshotForCapabilityResult(
  request: CommandExecutionDiagnosticRequestLike,
  result: CommandExecutionDiagnosticResultLike,
): CommandExecutionDiagnosticSnapshot | null {
  const parsed = parseCommandExecutionTypedRunnerResult(request, result)
  if (!parsed) {
    return buildPreStartCommandExecutionDiagnosticSnapshotForCapabilityResult(request, result)
  }
  const projector = getCommandExecutionCapabilityResultProjector(parsed.capabilityName)
  if (!projector) return null
  const snapshot = projector.buildSnapshot(withExitSignal({
    ok: parsed.ok,
    status: parsed.status,
  }, {
    exitCode: parsed.exitCode,
    signal: parsed.signal,
    targetProcessSpawnState: parsed.targetProcessSpawnState,
    targetProcessFinalStateKnown: parsed.targetProcessFinalStateKnown,
  }))
  return parsed.localEvidenceStatus
    ? {
        ...snapshot,
        localEvidenceStatus: parsed.localEvidenceStatus,
        ...(parsed.processResult ? { processResult: parsed.processResult } : {}),
      }
    : snapshot
}

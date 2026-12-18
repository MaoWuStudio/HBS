// SPDX-License-Identifier: MPL-2.0
import type {
  CommandExecutionDiagnosticSnapshot,
} from './command-execution-diagnostic-snapshot'
import type {
  CommandExecutionRunnerDescriptor,
} from '@shared/commands/commandExecutionContract'
import {
  COMMAND_EXECUTION_RUNNER_INVENTORY,
} from '@shared/commands/commandExecutionRunnerInventory'
import {
  COMMAND_EXECUTION_TERMINATION_TAXONOMY,
  type CommandExecutionTerminationDescriptor,
} from './command-execution-failure-taxonomy'

export const COMMAND_EXECUTION_DIAGNOSTIC_READBACK_SCHEMA_VERSION =
  '2026-07-13.command-execution-diagnostic-readback.v1' as const

export const COMMAND_EXECUTION_DIAGNOSTIC_READBACK_KEYS = [
  'schemaVersion',
  'modelVisible',
  'canCreateRuntimeEvent',
  'canExpandToolSurface',
  'runnerCount',
  'terminationCount',
  'runners',
  'terminations',
  'latestSnapshot',
] as const

export type CommandExecutionDiagnosticReadbackRunner = Pick<
  CommandExecutionRunnerDescriptor,
  | 'runnerKind'
  | 'runnerSource'
  | 'shellMode'
  | 'cwdPolicy'
  | 'envPolicy'
  | 'sandboxMode'
  | 'canStartProcess'
  | 'modelVisibleTool'
>

export type CommandExecutionDiagnosticReadbackTermination = Pick<
  CommandExecutionTerminationDescriptor,
  | 'terminationKind'
  | 'phase'
  | 'processStarted'
  | 'finalCommandState'
  | 'representsFailure'
  | 'sandboxAuthority'
>

export interface CommandExecutionDiagnosticReadback {
  schemaVersion: typeof COMMAND_EXECUTION_DIAGNOSTIC_READBACK_SCHEMA_VERSION
  modelVisible: false
  canCreateRuntimeEvent: false
  canExpandToolSurface: false
  runnerCount: number
  terminationCount: number
  runners: CommandExecutionDiagnosticReadbackRunner[]
  terminations: CommandExecutionDiagnosticReadbackTermination[]
  latestSnapshot: CommandExecutionDiagnosticSnapshot | null
}

export function buildCommandExecutionDiagnosticReadback(input: {
  latestSnapshot?: CommandExecutionDiagnosticSnapshot | null
} = {}): CommandExecutionDiagnosticReadback {
  return {
    schemaVersion: COMMAND_EXECUTION_DIAGNOSTIC_READBACK_SCHEMA_VERSION,
    modelVisible: false,
    canCreateRuntimeEvent: false,
    canExpandToolSurface: false,
    runnerCount: COMMAND_EXECUTION_RUNNER_INVENTORY.length,
    terminationCount: COMMAND_EXECUTION_TERMINATION_TAXONOMY.length,
    runners: COMMAND_EXECUTION_RUNNER_INVENTORY.map((runner) => ({
      runnerKind: runner.runnerKind,
      runnerSource: runner.runnerSource,
      shellMode: runner.shellMode,
      cwdPolicy: runner.cwdPolicy,
      envPolicy: runner.envPolicy,
      sandboxMode: runner.sandboxMode,
      canStartProcess: runner.canStartProcess,
      modelVisibleTool: runner.modelVisibleTool,
    })),
    terminations: COMMAND_EXECUTION_TERMINATION_TAXONOMY.map((termination) => ({
      terminationKind: termination.terminationKind,
      phase: termination.phase,
      processStarted: termination.processStarted,
      finalCommandState: termination.finalCommandState,
      representsFailure: termination.representsFailure,
      sandboxAuthority: termination.sandboxAuthority,
    })),
    latestSnapshot: input.latestSnapshot
      ? cloneCommandExecutionDiagnosticSnapshotForReadback(input.latestSnapshot)
      : null,
  }
}

function cloneCommandExecutionDiagnosticSnapshotForReadback(
  snapshot: CommandExecutionDiagnosticSnapshot,
): CommandExecutionDiagnosticSnapshot {
  return {
    schemaVersion: snapshot.schemaVersion,
    envelopeSchemaVersion: snapshot.envelopeSchemaVersion,
    modelVisible: false,
    canCreateRuntimeEvent: false,
    canExpandToolSurface: false,
    envelope: {
      schemaVersion: snapshot.envelope.schemaVersion,
      runnerKind: snapshot.envelope.runnerKind,
      shellMode: snapshot.envelope.shellMode,
      cwdPolicy: snapshot.envelope.cwdPolicy,
      envPolicy: snapshot.envelope.envPolicy,
      sandboxMode: snapshot.envelope.sandboxMode,
      executionDisposition: snapshot.envelope.executionDisposition,
      terminationKind: snapshot.envelope.terminationKind,
      finalStateKnown: snapshot.envelope.finalStateKnown,
    },
    runner: {
      runnerKind: snapshot.runner.runnerKind,
      runnerSource: snapshot.runner.runnerSource,
      shellMode: snapshot.runner.shellMode,
      cwdPolicy: snapshot.runner.cwdPolicy,
      envPolicy: snapshot.runner.envPolicy,
      sandboxMode: snapshot.runner.sandboxMode,
      sandboxCapability: snapshot.runner.sandboxCapability,
      defaultSandboxProfile: snapshot.runner.defaultSandboxProfile,
      canStartProcess: snapshot.runner.canStartProcess,
      modelVisibleTool: snapshot.runner.modelVisibleTool,
    },
    termination: {
      terminationKind: snapshot.termination.terminationKind,
      phase: snapshot.termination.phase,
      processStarted: snapshot.termination.processStarted,
      finalCommandState: snapshot.termination.finalCommandState,
      representsFailure: snapshot.termination.representsFailure,
      sandboxAuthority: snapshot.termination.sandboxAuthority,
    },
  }
}

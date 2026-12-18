// SPDX-License-Identifier: MPL-2.0
import type { CommandTerminationKind } from '@shared/commands/commandExecutionContract'

export type CommandExecutionTerminationPhase =
  | 'background_control'
  | 'process_observation'
  | 'process_exit'
  | 'process_start'
  | 'process_termination'
  | 'pre_dispatch_guard'

export type CommandExecutionFinalState =
  | 'completed'
  | 'failed'
  | 'not_started'
  | 'unknown'

export type CommandExecutionSandboxAuthority = 'none'

export interface CommandExecutionTerminationDescriptor {
  terminationKind: CommandTerminationKind
  phase: CommandExecutionTerminationPhase
  processStarted: boolean | 'unknown'
  finalCommandState: CommandExecutionFinalState
  representsFailure: boolean
  sandboxAuthority: CommandExecutionSandboxAuthority
}

export const COMMAND_EXECUTION_TERMINATION_TAXONOMY = [
  {
    terminationKind: 'none',
    phase: 'background_control',
    processStarted: false,
    finalCommandState: 'unknown',
    representsFailure: false,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'exit_zero',
    phase: 'process_exit',
    processStarted: true,
    finalCommandState: 'completed',
    representsFailure: false,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'exit_nonzero',
    phase: 'process_exit',
    processStarted: true,
    finalCommandState: 'failed',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'timeout',
    phase: 'process_termination',
    processStarted: true,
    finalCommandState: 'failed',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'signal',
    phase: 'process_termination',
    processStarted: true,
    finalCommandState: 'failed',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'spawn_error',
    phase: 'process_start',
    processStarted: false,
    finalCommandState: 'not_started',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'runtime_unavailable_after_start',
    phase: 'process_observation',
    processStarted: true,
    finalCommandState: 'failed',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'runtime_unavailable_unconfirmed',
    phase: 'process_observation',
    processStarted: 'unknown',
    finalCommandState: 'unknown',
    representsFailure: false,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'policy_blocked',
    phase: 'pre_dispatch_guard',
    processStarted: false,
    finalCommandState: 'not_started',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'invalid_args',
    phase: 'pre_dispatch_guard',
    processStarted: false,
    finalCommandState: 'not_started',
    representsFailure: true,
    sandboxAuthority: 'none',
  },
  {
    terminationKind: 'orphaned_unconfirmed',
    phase: 'process_observation',
    processStarted: true,
    finalCommandState: 'unknown',
    representsFailure: false,
    sandboxAuthority: 'none',
  },
] as const satisfies readonly CommandExecutionTerminationDescriptor[]

export function getCommandExecutionTerminationDescriptor(
  terminationKind: CommandTerminationKind,
): CommandExecutionTerminationDescriptor {
  const descriptor = COMMAND_EXECUTION_TERMINATION_TAXONOMY.find(
    (entry) => entry.terminationKind === terminationKind,
  )
  if (!descriptor) {
    throw new Error(`Unknown command termination kind: ${String(terminationKind)}`)
  }
  return descriptor
}

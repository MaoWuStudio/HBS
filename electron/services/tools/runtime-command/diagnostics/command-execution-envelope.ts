// SPDX-License-Identifier: MPL-2.0
import type {
  CommandExecutionDisposition,
  CommandExecutionEnvelope,
  CommandExecutionEnvelopeInput,
  CommandTerminationKind,
} from '@shared/commands/commandExecutionContract'
import { getCommandExecutionRunnerDescriptor } from '@shared/commands/commandExecutionRunnerInventory'

export const COMMAND_EXECUTION_ENVELOPE_SCHEMA_VERSION = '2026-07-13.command-execution-envelope.v1' as const

function completedStatusSucceeded(input: CommandExecutionEnvelopeInput): boolean {
  if (typeof input.exitCode === 'number') {
    return input.exitCode === 0
  }
  return input.ok !== false
}

function terminationKindFor(input: CommandExecutionEnvelopeInput): CommandTerminationKind {
  switch (input.sourceStatus) {
    case 'completed':
      return completedStatusSucceeded(input) ? 'exit_zero' : 'exit_nonzero'
    case 'failed':
      return input.signal ? 'signal' : 'exit_nonzero'
    case 'timeout':
      return 'timeout'
    case 'unavailable': {
      if (input.targetProcessSpawnState === 'not_started') return 'spawn_error'
      if (input.targetProcessSpawnState === 'started') {
        return finalStateKnownFor(input)
          ? 'runtime_unavailable_after_start'
          : 'orphaned_unconfirmed'
      }
      return 'runtime_unavailable_unconfirmed'
    }
    case 'blocked':
    case 'policy_blocked':
      return 'policy_blocked'
    case 'invalid_args':
      return 'invalid_args'
    case 'orphaned_unconfirmed':
      return 'orphaned_unconfirmed'
    case 'backgrounded':
    case 'extended':
    case 'not_found':
    case 'not_running':
      return 'none'
  }
}

function dispositionFor(input: CommandExecutionEnvelopeInput): CommandExecutionDisposition {
  if (input.sourceStatus === 'unavailable') {
    if (input.targetProcessSpawnState === 'not_started') return 'not_started'
    if (input.targetProcessSpawnState === 'started') {
      return finalStateKnownFor(input) ? 'failed' : 'orphaned_unconfirmed'
    }
    return 'unavailable_unconfirmed'
  }
  switch (input.sourceStatus) {
    case 'policy_blocked':
    case 'blocked':
    case 'invalid_args':
      return 'not_started'
    case 'completed':
      return completedStatusSucceeded(input) ? 'completed' : 'failed'
    case 'failed':
    case 'timeout':
      return 'failed'
    case 'orphaned_unconfirmed':
      return 'orphaned_unconfirmed'
    case 'backgrounded':
      return input.runnerKind === 'background_command_inspect'
        ? 'background_observed'
        : 'backgrounded'
    case 'extended':
      return input.ok === false ? 'background_control_rejected' : 'background_control_applied'
    case 'not_found':
    case 'not_running':
      return 'background_control_rejected'
  }
}

function finalStateKnownFor(input: CommandExecutionEnvelopeInput) {
  if (input.sourceStatus === 'unavailable') {
    if (input.targetProcessSpawnState === 'not_started') return true
    if (input.targetProcessSpawnState !== 'started') return false
    return input.finalStateKnown === true
  }
  if (
    input.sourceStatus === 'backgrounded'
    || input.sourceStatus === 'extended'
    || input.sourceStatus === 'orphaned_unconfirmed'
  ) {
    return false
  }
  return true
}

export function buildCommandExecutionEnvelope(input: CommandExecutionEnvelopeInput): CommandExecutionEnvelope {
  const runner = getCommandExecutionRunnerDescriptor(input.runnerKind)
  return {
    schemaVersion: COMMAND_EXECUTION_ENVELOPE_SCHEMA_VERSION,
    runnerKind: input.runnerKind,
    shellMode: runner.shellMode,
    cwdPolicy: runner.cwdPolicy,
    envPolicy: runner.envPolicy,
    sandboxMode: runner.sandboxMode,
    executionDisposition: dispositionFor(input),
    terminationKind: terminationKindFor(input),
    finalStateKnown: finalStateKnownFor(input),
  }
}

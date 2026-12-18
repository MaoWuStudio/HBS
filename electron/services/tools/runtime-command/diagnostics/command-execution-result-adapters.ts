// SPDX-License-Identifier: MPL-2.0
import type {
  CommandExecutionEnvelopeInput,
} from '@shared/commands/commandExecutionContract'
import {
  commandExecutionSourceStatusFromDirectExecStatus,
  commandExecutionSourceStatusFromRuntimeStatus,
  type DirectExecCommandResultStatus,
  type RuntimeCommandResultStatus,
} from '@shared/commands/commandExecutionStatusProjection'

interface CommandResultBase {
  ok: boolean
  exitCode?: number | null
  signal?: string | null
  targetProcessSpawnState?: unknown
  targetProcessFinalStateKnown?: unknown
}

export interface RuntimeCommandResultLike extends CommandResultBase {
  status: RuntimeCommandResultStatus
  [key: string]: unknown
}

export interface DirectExecCommandResultLike extends CommandResultBase {
  status: DirectExecCommandResultStatus
  [key: string]: unknown
}

function withExitSignalFields<T extends CommandExecutionEnvelopeInput>(
  input: T,
  result: CommandResultBase,
): T {
  const output: CommandExecutionEnvelopeInput = { ...input }
  if (typeof result.exitCode === 'number' || result.exitCode === null) {
    output.exitCode = result.exitCode
  }
  if (typeof result.signal === 'string' || result.signal === null) {
    output.signal = result.signal
  }
  if (
    result.targetProcessSpawnState === 'not_started'
    || result.targetProcessSpawnState === 'started'
    || result.targetProcessSpawnState === 'unknown'
  ) {
    output.targetProcessSpawnState = result.targetProcessSpawnState
  }
  if (typeof result.targetProcessFinalStateKnown === 'boolean') {
    output.finalStateKnown = result.targetProcessFinalStateKnown
  }
  return output as T
}

export function adaptRuntimeCommandRunResultToEnvelopeInput(
  result: RuntimeCommandResultLike,
): CommandExecutionEnvelopeInput {
  return withExitSignalFields({
    runnerKind: 'general_run_command',
    sourceStatus: commandExecutionSourceStatusFromRuntimeStatus(result.status),
    ok: result.ok,
  }, result)
}

export function adaptRegisteredWorkspaceCommandRunResultToEnvelopeInput(
  result: DirectExecCommandResultLike,
): CommandExecutionEnvelopeInput {
  return withExitSignalFields({
    runnerKind: 'registered_workspace_command',
    sourceStatus: commandExecutionSourceStatusFromDirectExecStatus(result.status),
    ok: result.ok,
  }, result)
}

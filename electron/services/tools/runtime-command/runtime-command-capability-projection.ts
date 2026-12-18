// SPDX-License-Identifier: MPL-2.0
import { getCommandExecutionRunnerKindForCapabilityName } from '@shared/commands/commandExecutionRunnerInventory'
import { buildCommandExecutionTypedRunnerResultProjection } from '@shared/commands/commandExecutionStatusProjection'
import { withoutUndefined } from '../workspace-files/structured-tool-arguments'
import { buildCommandExecutionProfileForRunnerKind } from './command-execution-profile'
import { buildRuntimeCommandLifecycleAuditLabels } from './runtime-command-lifecycle-audit'

export function withCommandExecutionTypedProjection<T extends object>(
  capabilityName: string,
  result: T,
  extra: Record<string, unknown> = {},
): T & Record<string, unknown> {
  const lifecycleAuditLabels = buildLifecycleAuditLabelsForCommandProjection(capabilityName, result)
  return {
    ...result,
    ...withoutUndefined({
      commandExecution: buildCommandExecutionTypedRunnerResultProjection({
        capabilityName,
        result: {
          ...result,
          ...(lifecycleAuditLabels ? { lifecycleAuditLabels } : {}),
        },
      }),
      ...extra,
    }),
  }
}

export function buildLifecycleAuditLabelsForCommandProjection(
  capabilityName: string,
  result: object,
) {
  const runnerKind = getCommandExecutionRunnerKindForCapabilityName(capabilityName)
  if (!runnerKind) {
    return undefined
  }
  return buildRuntimeCommandLifecycleAuditLabels({
    profile: buildCommandExecutionProfileForRunnerKind(runnerKind),
    processStart: commandProjectionProcessStart(result),
  })
}

export function commandProjectionProcessStart(
  result: object,
): 'not_started' | 'started' | 'unknown' {
  const record = result as Record<string, unknown>
  if (
    record.targetProcessSpawnState === 'not_started'
    || record.targetProcessSpawnState === 'started'
    || record.targetProcessSpawnState === 'unknown'
  ) {
    return record.targetProcessSpawnState
  }
  if (record.status === 'blocked' || record.status === 'unavailable') {
    return 'not_started'
  }
  return typeof record.executablePath === 'string' && record.executablePath.length > 0
    ? 'started'
    : 'not_started'
}

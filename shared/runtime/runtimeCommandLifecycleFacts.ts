// SPDX-License-Identifier: MPL-2.0
import type { CommandExecutionSandboxAttemptTruth } from '../commands/commandExecutionSandboxAttempt'
import type {
  RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
  RuntimeCommandAggregateState,
  RuntimeCommandCapabilityName,
  RuntimeCommandLifecycleEventType,
  RuntimeCommandProcessRunnerKind,
  RuntimeCommandTargetProcessSpawnState,
} from '../commands/runtimeCommandFactSpine'

export interface RuntimeCommandLifecycleFacts {
  schemaVersion: typeof RUNTIME_COMMAND_FACT_SCHEMA_VERSION
  commandId: string
  journalSequence: number
  aggregateVersion: number
  lifecycleEventType: RuntimeCommandLifecycleEventType
  aggregateState: RuntimeCommandAggregateState
  capabilityName: RuntimeCommandCapabilityName
  runnerKind: RuntimeCommandProcessRunnerKind
  targetProcessSpawnState: RuntimeCommandTargetProcessSpawnState
  finalStateKnown: boolean
  reasonCode?: string
  exitCode?: number | null
  signal?: string | null
  sandboxAttempt?: CommandExecutionSandboxAttemptTruth
}

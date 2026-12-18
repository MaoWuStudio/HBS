// SPDX-License-Identifier: MPL-2.0
import type { RuntimeTaskNotificationOrigin } from './runtime-task-notification-queue'
import type { RuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type {
  RuntimeLocaleGuardSnapshot,
  RuntimeOutputDecodingSummary,
} from '@shared/runtime/runtimeLocaleGuard'
import type { RuntimeCommandBrokerChildAdapter, RuntimeCommandBrokerChildAdapterFailureCause } from './runtime-command-broker-child-adapter'
import type { RuntimeCommandBrokerClientErrorCode } from './runtime-command-broker-client'

export type RuntimeCommandProcessHandle = RuntimeCommandBrokerChildAdapter

export type RuntimeCommandTaskStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'orphaned_unconfirmed'

export interface RuntimeCommandTaskSnapshot {
  taskId: string
  executionId?: string
  command: string
  workspacePath: string
  workspaceHash?: string
  sessionId?: string
  origin?: RuntimeTaskNotificationOrigin
  autoResumeEligible?: boolean
  /** Controls model-facing summaries; local UI/log projection remains intact. */
  providerOutputPolicy?: 'bounded-output' | 'status-only'
  status: RuntimeCommandTaskStatus
  pid?: number
  startedAt: string
  completedAt?: string
  durationMs: number
  backgrounded: boolean
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  logPath: string
  outputBytes: number
  maxOutputPreviewBytes: number
  previewBytes: number
  previewTruncated?: boolean
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
  producedOutputBytes?: number
  /** True when a bounded retained projection omitted output bytes. */
  localEvidenceTruncated?: boolean
  /** Compatibility union of preview truncation and localEvidenceTruncated. */
  outputTruncated?: boolean
  outputLines?: number
  localeGuard?: RuntimeLocaleGuardSnapshot
  outputEncoding?: RuntimeOutputDecodingSummary
  outputTail?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  reasonCode?: string
  executionSupervisorCause?: RuntimeCommandBrokerChildAdapterFailureCause
  brokerErrorCode?: RuntimeCommandBrokerClientErrorCode
  message?: string
  foregroundTimeoutMs: number
  timeoutMs: number
  stallWatchdogMs: number
  maxOutputBytes: number
  lastOutputAt?: string
  cancellationRequested?: boolean
  cancellationSource?: RuntimeCommandCancellationSource
  treeTerminationState?: RuntimeCommandTreeTerminationState
}

export type RuntimeCommandCancellationSource = 'host_signal' | 'manual_abort' | 'manual_hard_kill'

export type RuntimeCommandTerminationSource = RuntimeCommandCancellationSource | 'timeout' | 'output_limit'

export type RuntimeCommandTreeTerminationState =
  | 'not_requested'
  | 'graceful_requested'
  | 'force_requested'
  | 'confirmed'
  | 'unconfirmed'

export interface RuntimeCommandTaskListFilter {
  sessionId?: string
  workspacePath?: string | null
  limit?: number
}

export interface RuntimeCommandTaskControlInput {
  taskId: string
  /**
   * Optional caller scope for agent-originated controls. When supplied, the
   * target must belong to this exact Host session. Host-owned UI controls may
   * omit it because they already operate behind the privileged IPC boundary.
   */
  sessionId?: string
  /** Optional exact registered workspace owner for Main-routed controls. */
  workspacePath?: string
  reason?: string
}

export interface RuntimeCommandTaskControlResult {
  ok: boolean
  status: RuntimeCommandTaskStatus | 'not_found' | 'not_running'
  task?: RuntimeCommandTaskSnapshot
  message: string
  errorCode?: RuntimeCommandTaskControlErrorCode
}

export type RuntimeCommandTaskControlErrorCode =
  | 'runtime_command_task_id_required'
  | 'runtime_command_task_not_found'
  | 'runtime_command_task_not_running'
  | 'runtime_command_task_input_empty'
  | 'runtime_command_task_stdin_unavailable'
  | 'runtime_command_task_stdin_queue_full'
  | 'runtime_command_task_stdin_write_failed'
  | 'runtime_command_execution_attachment_unavailable'
  | 'runtime_command_execution_supervisor_unavailable'
  | RuntimeCommandBrokerClientErrorCode

export interface RuntimeCommandTaskWriteInput extends RuntimeCommandTaskControlInput {
  input?: string
  appendNewline?: boolean
}

export interface RuntimeCommandTaskExtendInput extends RuntimeCommandTaskControlInput {
  additionalTimeoutMs?: number
  timeoutMs?: number
}

export type RuntimeCommandTaskListener = (task: RuntimeCommandTaskSnapshot) => void

export type RuntimeCommandTerminationScope = 'broker_job'

export interface RuntimeCommandTerminationAttempt {
  scope: RuntimeCommandTerminationScope
  signal: 'SIGTERM' | 'SIGKILL'
  requestAccepted: boolean
  treeTerminationConfirmed: boolean
  errorCode?: string
}

export interface RuntimeCommandTerminationTarget {
  child: RuntimeCommandProcessHandle
  rootExitObserved: boolean
  shellCloseObserved: boolean
  treeTerminationConfirmed: boolean
  treeTerminationState: RuntimeCommandTreeTerminationState
  terminationRequested: boolean
  terminationSource?: RuntimeCommandTerminationSource
  terminationReasonCode?: string
  terminationMessage?: string
  cancellationRequested: boolean
  cancellationSource?: RuntimeCommandCancellationSource
  cancellationMessage?: string
}

export interface RuntimeCommandCancellationController {
  request: (source: RuntimeCommandCancellationSource, message: string, force: boolean) => void
  dispose: () => void
}

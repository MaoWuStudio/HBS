// SPDX-License-Identifier: MPL-2.0
/** Renderer task read models and commands, independent from a particular chat component. */
export type RuntimeCommandTaskStatus = 'running' | 'backgrounded' | 'completed' | 'failed' | 'blocked' | 'cancelled' | 'orphaned_unconfirmed'
export interface RuntimeCommandTaskSnapshot {
  taskId: string
  command: string
  workspacePath: string
  sessionId?: string
  status: RuntimeCommandTaskStatus
  pid?: number
  startedAt: string
  completedAt?: string
  durationMs: number
  backgrounded: boolean
  exitCode?: number | null
  signal?: string | null
  logPath: string
  outputBytes: number
  maxOutputPreviewBytes?: number
  previewBytes?: number
  previewTruncated?: boolean
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
  producedOutputBytes?: number
  localEvidenceTruncated?: boolean
  outputTruncated?: boolean
  outputLines?: number
  outputTail?: string
  reasonCode?: string
  message?: string
  foregroundTimeoutMs: number
  timeoutMs: number
  stallWatchdogMs: number
  maxOutputBytes: number
  lastOutputAt?: string
}
export interface RuntimeCommandWaitControls {
  tasks: RuntimeCommandTaskSnapshot[]
  actionTaskId: string | null
  onBackground: (task: RuntimeCommandTaskSnapshot) => void
  onAbort: (task: RuntimeCommandTaskSnapshot) => void
}
export type RuntimeCommandLifecycleStatus = 'running' | 'backgrounded' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'orphaned_unconfirmed'
export interface RuntimeCommandLifecycleSnapshot {
  taskId: string
  status: RuntimeCommandLifecycleStatus
  description?: string
  createdAt?: string
  updatedAt?: string
  exitCode?: number | null
  reasonCode?: string
  message?: string
  historicalResult?: import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskHistoricalResult
  historyError?: import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskLifecycleSnapshot['historyError']
}

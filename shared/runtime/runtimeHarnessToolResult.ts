// SPDX-License-Identifier: MPL-2.0
import type { RuntimeRecoveryPolicy } from './recoveryPolicy'
import type { RuntimeIssueExplanation } from './runtimeIssueExplanation'

export const RUNTIME_HARNESS_TOOL_RESULT_STATUSES = [
  'success',
  'denied',
  'failed',
  'stale',
  'unavailable',
  'needs_user',
  'needs_observation',
  'interrupted',
  'partial',
] as const

export type RuntimeHarnessToolResultStatus = typeof RUNTIME_HARNESS_TOOL_RESULT_STATUSES[number]

export type RuntimeHarnessToolResultSource =
  | 'runtime-capability'
  // Legacy persisted-result compatibility only. New tool facts use typed chunks or runtime events.
  | 'hbs-text-tool'
  | 'browser-workbench'
  | 'synthetic'
  | 'unknown'

export type RuntimeHarnessSideEffectState =
  | 'none'
  | 'attempted'
  | 'unknown'
  | 'partial'
  | 'completed'

export interface RuntimeHarnessToolResultActualState {
  runtimeState?: string
  objectRevision?: string
  checkpointState?: 'current' | 'stale' | 'interrupted'
}

export interface RuntimeHarnessToolResult {
  id: string
  hostToolIntentRef: string
  hostToolIntentAliases?: string[]
  status: RuntimeHarnessToolResultStatus
  executed: boolean
  retryable: boolean
  userActionRequired: boolean
  payload?: unknown
  error?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  issueExplanation?: RuntimeIssueExplanation
  actualState?: RuntimeHarnessToolResultActualState
  source: RuntimeHarnessToolResultSource
  sourceStatus?: string
  idempotencyKey?: string
}

export type RuntimeHarnessToolResultProjection = {
  [Key in
    | 'id'
    | 'status'
    | 'executed'
    | 'retryable'
    | 'userActionRequired'
    | 'source'
    | 'sourceStatus'
    | 'hostToolIntentRef'
    | 'idempotencyKey'
    | 'error'
    | 'issueExplanation'
  ]-?: RuntimeHarnessToolResult[Key]
}

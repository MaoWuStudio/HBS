// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityActionKind } from './runtimeCapability'
import type { RuntimeRecoveryPolicy } from './recoveryPolicy'

export const RUNTIME_ISSUE_EXPLANATION_SCHEMA_VERSION = '2026-06-08.runtime-issue-explanation.v0' as const

export type RuntimeIssueExplanationSource =
  | 'stale'
  | 'drift'
  | 'evidence'
  | 'coverage'
  | 'surface'
  | 'structured_domain'
  | 'source_provenance'
  | 'background_task'
  | 'command'
  | 'generic'

export type RuntimeIssueExplanationSeverity =
  | 'info'
  | 'waiting'
  | 'needs_user'
  | 'blocked'
  | 'failed'

export type RuntimeIssueSuggestedActionKind =
  | 'wait'
  | 'retry'
  | 'refresh'
  | 'switch_mode'
  | 'check_tool_settings'
  | 'open_debug_details'
  | 'stop_task'
  | 'review_changes'
  | 'run_tests'

export interface RuntimeIssueSuggestedAction {
  kind: RuntimeIssueSuggestedActionKind
  label: string
}

export interface RuntimeIssueExplanationInput {
  reasonCode?: unknown
  status?: unknown
  source?: RuntimeIssueExplanationSource | null
  capabilityName?: unknown
  actionKind?: RuntimeCapabilityActionKind | string | null
  mode?: unknown
  domain?: unknown
  recoveryPolicy?: Pick<
    RuntimeRecoveryPolicy,
    'code' | 'kind' | 'scope' | 'retryable' | 'destructive'
  > | null
  debugRefs?: readonly unknown[]
  details?: Record<string, unknown> | null
}

export interface RuntimeIssueExplanation {
  schemaVersion: typeof RUNTIME_ISSUE_EXPLANATION_SCHEMA_VERSION
  source: 'runtime-issue-explanation'
  issueKey: string
  severity: RuntimeIssueExplanationSeverity
  title: string
  message: string
  suggestedActions: RuntimeIssueSuggestedAction[]
  canRetry: boolean
  needsUserDecision: boolean
  needsWait: boolean
  debugRefs: string[]
}

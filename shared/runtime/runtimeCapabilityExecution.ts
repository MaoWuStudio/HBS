// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from './runtimeCapability'
import type { RuntimeRecoveryPolicy } from './recoveryPolicy'
import type { RuntimeIssueExplanation } from './runtimeIssueExplanation'
import type { HbsCommandApprovalEvidence } from '../permissions/commandApprovalEvidence'

export type RuntimeRunCommandDecisionOutcome =
  | 'blocked'
  | 'unavailable'
export interface RuntimeRunCommandDecision {
  toolName: 'run_command'
  outcome: RuntimeRunCommandDecisionOutcome
  reasonCode?: string
  reason?: string
}
export type RuntimeCapabilityExecutionStatus =
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'unsupported'
export type RuntimeCapabilityDispatchTarget =
  | 'local-workspace'
  | 'runtime-host'
  | 'mcp-managed-runtime'
  | 'unsupported'
export interface RuntimeCapabilityAuditEvent {
  id: string
  capabilityId: string
  capabilityName: string
  phase:
    | 'requested'
    | 'gate.blocked'
    | 'tool.started'
    | 'tool.completed'
    | 'tool.failed'
  timestamp: string
  severity: 'info' | 'warn' | 'error'
  reason?: string
  data?: Record<string, unknown>
}

export interface RuntimeDestructiveActionCandidateReadback {
  schemaVersion: '2026-06-09.destructive-action-candidate-readback.v1'
  candidateRef: string
  actionKind?: string
  risk?: string
  reversibility?: string
  freshness: 'fresh' | 'stale' | 'not-evaluated'
  targetKind?: string
  targetPresent?: boolean
  targetHash?: string
  targetRefPresent?: boolean
  targetRefHash?: string
  destinationPresent?: boolean
  destinationHash?: string
  destinationRefPresent?: boolean
  destinationRefHash?: string
  includedTargetCount?: number
  excludedTargetCount?: number
  evidence: Array<{
    source?: string
    summaryPresent?: boolean
    summaryHash?: string
    sizeBytes?: number
    mtimeMs?: number
    observedAt?: string
  }>
}

export interface RuntimeCapabilityExecutionRequest {
  capability: RuntimeCapabilityEntry
  args?: Record<string, unknown>
  sessionId?: string
  backendType?: string
  apiProvider?: string
  /** Main-captured model metadata for HBS MCP request attribution. */
  model?: string
  reasoningEffort?: string
  workspacePath?: string | null
  emitTrace?: boolean
  timeoutMs?: number
}

/**
 * Renderer-to-Main selector for the manual workbench execution surface.
 *
 * Capability metadata is deliberately absent: Main resolves the id against a
 * Host-owned registry and owns every authority-bearing field.
 */
export interface ManualRuntimeCapabilityExecutionSelector {
  capabilityId: string
  args?: Record<string, unknown>
  sessionId: string
  workspacePath: string | null
  timeoutMs?: number
}

export function projectManualRuntimeCapabilityExecutionSelector(
  request: RuntimeCapabilityExecutionRequest,
): ManualRuntimeCapabilityExecutionSelector {
  return {
    capabilityId: request.capability.id,
    ...(request.args !== undefined ? { args: request.args } : {}),
    sessionId: request.sessionId ?? '',
    workspacePath: request.workspacePath ?? null,
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
  }
}

export interface RuntimeCapabilityExecutionResult {
  ok: boolean
  status: RuntimeCapabilityExecutionStatus
  capabilityId: string
  capabilityName: string
  startedAt: string
  completedAt: string
  durationMs: number
  output?: unknown
  error?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  issueExplanation?: RuntimeIssueExplanation
  destructiveActionCandidate?: RuntimeDestructiveActionCandidateReadback
  runtimeDecision?: RuntimeRunCommandDecision
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
  dispatch?: {
    target: RuntimeCapabilityDispatchTarget
    handler: string
    command?: string
    toolName?: string
    serverId?: string
    workspacePath?: string
  }
  auditEvents: RuntimeCapabilityAuditEvent[]
}

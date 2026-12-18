// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '../runtimeCapabilityExecution'
import type { ProviderToolCallReference } from '../../providers/providerToolCallReferenceContract'
import type {
  RuntimeHarnessToolResultProjection,
} from '../runtimeHarnessToolResult'
import type { RuntimeEventDraft } from '../runtimeEventEnvelope'

export interface RuntimeCapabilityDiagnosticOrderAnchor {
  /** Index among non-runtime assistant segments at execution time. */
  readonly segmentIndex: number
  /** Split offset when execution occurred inside the current text segment. */
  readonly textOffset?: number
  /** Stable tie-breaker for multiple executions at the same boundary. */
  readonly ordinal: number
}

export interface RuntimeCapabilityExecutionBridgePayload extends Record<string, unknown> {
  type: 'runtime_capability_execution'
  sessionId: string | undefined
  capability_id: string
  capability_name: string
  capability_kind: RuntimeCapabilityExecutionRequest['capability']['kind']
  status: RuntimeCapabilityExecutionResult['status']
  ok: boolean
  duration_ms: number
  error: RuntimeCapabilityExecutionResult['error']
  audit_events: RuntimeCapabilityExecutionResult['auditEvents']
  output: RuntimeCapabilityExecutionResult['output']
  dispatch: RuntimeCapabilityExecutionResult['dispatch']
  recovery_policy: RuntimeCapabilityExecutionResult['recoveryPolicy']
  issue_explanation: RuntimeCapabilityExecutionResult['issueExplanation']
  approval_evidence: RuntimeCapabilityExecutionResult['approvalEvidence']
  harness_tool_result: RuntimeHarnessToolResultProjection
  runtime_event_draft: RuntimeEventDraft
  risk: RuntimeCapabilityExecutionRequest['capability']['risk']
  source_ref: RuntimeCapabilityExecutionRequest['capability']['sourceRef']
  arg_keys: string[]
  display_input?: {
    command?: string
  }
  input_refs: Array<{ kind: 'tool' | 'mcp-server'; id: string; label?: string }>
  provider_tool_call_ref?: ProviderToolCallReference
  timestamp: number | string | Date
}

export interface RuntimeCapabilityExecutionLiveBridgePayload
extends RuntimeCapabilityExecutionBridgePayload {
  /** Main-authored durable carrier identity for live ephemeral projection. */
  lineage_message_id: string
  /** Existing assistant carrier, when this execution belongs to a visible turn. */
  attached_to_message_id?: string
  order_anchor?: RuntimeCapabilityDiagnosticOrderAnchor
  /** Stable execution time; bridge transport may replace `timestamp` on delivery. */
  execution_timestamp: RuntimeCapabilityExecutionBridgePayload['timestamp']
}

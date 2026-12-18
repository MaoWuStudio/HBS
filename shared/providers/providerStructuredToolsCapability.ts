// SPDX-License-Identifier: MPL-2.0
export type ProviderStructuredToolsAvailability =
  | 'unknown'
  | 'available'
  | 'unavailable'
  | 'probing'

export type ProviderStructuredToolsEvidence =
  | 'structured_tool_calls_success'
  | 'tools_rejected'
  | 'schema_incompatible'
  | 'finish_reason_payload_mismatch'
  | 'malformed_tool_call'
  | 'tool_result_replay_rejected'
  | 'textual_pseudo_tool_call'
  /** @deprecated Compatibility evidence emitted by the legacy health facade. */
  | 'provider_structured_tool_call'
  /** @deprecated Compatibility evidence emitted by the legacy DSML guard. */
  | 'provider_textual_tool_call_unsupported'

export const PROVIDER_STRUCTURED_TOOLS_EVIDENCE = [
  'structured_tool_calls_success',
  'tools_rejected',
  'schema_incompatible',
  'finish_reason_payload_mismatch',
  'malformed_tool_call',
  'tool_result_replay_rejected',
  'textual_pseudo_tool_call',
  'provider_structured_tool_call',
  'provider_textual_tool_call_unsupported',
] as const satisfies readonly ProviderStructuredToolsEvidence[]

export function isProviderStructuredToolsEvidence(
  value: unknown,
): value is ProviderStructuredToolsEvidence {
  return typeof value === 'string'
    && (PROVIDER_STRUCTURED_TOOLS_EVIDENCE as readonly string[]).includes(value)
}

export interface ProviderStructuredToolsCapabilityProjection {
  provider: string
  model: string
  endpointFingerprint: string
  protocolProfile: string
  protocolVersion: string
  transportAvailability: 'available'
  structuredToolsAvailability: ProviderStructuredToolsAvailability
  evidence?: ProviderStructuredToolsEvidence
  observedAt?: number
  reprobeAfter?: number
}

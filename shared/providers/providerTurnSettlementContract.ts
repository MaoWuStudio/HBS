// SPDX-License-Identifier: MPL-2.0
export type ProviderTurnSettlementContractId = 'provider-neutral-turn-settlement'
export type ProviderTurnSettlementContractVersion = 'provider-turn-settlement.contract.v0'
export type ProviderTurnSettlementProjectionSchemaVersion = 'provider-turn-settlement.projection.v0'
export type ProviderTurnSettlementProjectionSource = 'provider-turn-settlement'

export type ProviderTurnEventKind =
  | 'text'
  | 'reasoning'
  | 'provider-tool-call'
  | 'provider-tool-result'
  | 'runtime-capability-execution'
  | 'provider-native-tool-activity'
  | 'usage'
  | 'diagnostic'
  | 'error'

export type ProviderTurnSourceChunkType =
  | 'attempt_started'
  | 'attempt_reset'
  | 'tool_progress'
  | 'text'
  | 'thinking'
  | 'metadata'
  | 'tool_call'
  | 'tool_call_delta'
  | 'provider_activity'
  | 'tool_result'
  | 'runtime_capability_execution'
  | 'done'
  | 'error'

export type ProviderTurnFinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'end_turn_false'
  | 'cancelled'
  | 'error'
  | 'unknown'

export type ProviderTurnContinuationState =
  | 'complete'
  | 'incomplete'
  | 'requires-tool-followup'
  | 'requires-provider-followup'
  | 'failed'
  | 'cancelled'
  | 'unknown'

export type ProviderTurnToolFactAuthority =
  | 'hbs-typed-runtime'
  | 'external-provider-claim'
  | 'none'

export interface ProviderTurnToolFactPolicy {
  authority: ProviderTurnToolFactAuthority
  canCreateHbsToolFact: boolean
  description: string
}

export interface ProviderTurnEventSourceRule {
  kind: ProviderTurnEventKind
  sourceChunkTypes: readonly ProviderTurnSourceChunkType[]
}

export type ProviderTurnSettlementEventField =
  | 'contentHash'
  | 'errorCode'
  | 'finishReason'
  | 'httpStatus'
  | 'textLength'
  | 'providerCallId'
  | 'toolName'
  | 'runtimeStatus'

export interface ProviderTurnEventFieldRule {
  kind: ProviderTurnEventKind
  requiredFields: readonly ProviderTurnSettlementEventField[]
  allowedFields: readonly ProviderTurnSettlementEventField[]
}

export interface ProviderTurnEventAuthorityRule {
  kind: ProviderTurnEventKind
  toolFactAuthorities: readonly ProviderTurnToolFactAuthority[]
}

export interface ProviderTurnSettlementContract {
  id: ProviderTurnSettlementContractId
  version: ProviderTurnSettlementContractVersion
  eventKinds: readonly ProviderTurnEventKind[]
  sourceChunkTypes: readonly ProviderTurnSourceChunkType[]
  eventSourceRules: readonly ProviderTurnEventSourceRule[]
  eventFieldRules: readonly ProviderTurnEventFieldRule[]
  eventAuthorityRules: readonly ProviderTurnEventAuthorityRule[]
  finishReasons: readonly ProviderTurnFinishReason[]
  continuationStates: readonly ProviderTurnContinuationState[]
  toolFactPolicies: readonly ProviderTurnToolFactPolicy[]
}

export interface ProviderTurnSettlementEvent {
  kind: ProviderTurnEventKind
  sourceChunkType: ProviderTurnSourceChunkType
  toolFactAuthority: ProviderTurnToolFactAuthority
  canCreateHbsToolFact: boolean
  textLength?: number
  contentHash?: string
  providerCallId?: string
  toolName?: string
  runtimeStatus?: string
  finishReason?: ProviderTurnFinishReason
  errorCode?: string
  httpStatus?: number
}

export interface ProviderTurnSettlementSummary {
  finishReason: ProviderTurnFinishReason
  continuationState: ProviderTurnContinuationState
  hasHbsToolFacts: boolean
  hasExternalProviderClaims: boolean
}

export interface ProviderTurnSettlementProjection {
  schemaVersion: ProviderTurnSettlementProjectionSchemaVersion
  source: ProviderTurnSettlementProjectionSource
  events: ProviderTurnSettlementEvent[]
  settlement: ProviderTurnSettlementSummary
}

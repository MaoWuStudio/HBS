// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderTurnContinuationState,
  ProviderTurnEventAuthorityRule,
  ProviderTurnEventFieldRule,
  ProviderTurnEventSourceRule,
  ProviderTurnFinishReason,
  ProviderTurnSettlementContract,
  ProviderTurnSettlementEvent,
  ProviderTurnSettlementEventField,
  ProviderTurnSettlementProjection,
  ProviderTurnSettlementSummary,
  ProviderTurnSourceChunkType,
  ProviderTurnToolFactAuthority,
  ProviderTurnToolFactPolicy,
} from '@shared/providers/providerTurnSettlementContract'

export const PROVIDER_TURN_SETTLEMENT_CONTRACT_ID = 'provider-neutral-turn-settlement' as const
export const PROVIDER_TURN_SETTLEMENT_CONTRACT_VERSION = 'provider-turn-settlement.contract.v0' as const
export const PROVIDER_TURN_SETTLEMENT_PROJECTION_SCHEMA_VERSION = 'provider-turn-settlement.projection.v0' as const

const PROVIDER_TURN_TOOL_FACT_POLICIES = [
  {
    authority: 'hbs-typed-runtime',
    canCreateHbsToolFact: true,
    description: 'A typed HBS runtime capability execution result may create HBS runtime tool facts.',
  },
  {
    authority: 'external-provider-claim',
    canCreateHbsToolFact: false,
    description: 'Provider-native or CLI-native tool activity is an external claim until re-observed by HBS.',
  },
  {
    authority: 'none',
    canCreateHbsToolFact: false,
    description: 'This turn-settlement path carries no tool fact authority.',
  },
] as const satisfies readonly ProviderTurnToolFactPolicy[]

const PROVIDER_TURN_EVENT_SOURCE_RULES = [
  { kind: 'text', sourceChunkTypes: ['text'] },
  { kind: 'reasoning', sourceChunkTypes: ['thinking'] },
  { kind: 'provider-tool-call', sourceChunkTypes: ['tool_call'] },
  { kind: 'provider-tool-result', sourceChunkTypes: ['tool_result'] },
  { kind: 'runtime-capability-execution', sourceChunkTypes: ['runtime_capability_execution'] },
  { kind: 'provider-native-tool-activity', sourceChunkTypes: ['metadata', 'provider_activity'] },
  { kind: 'usage', sourceChunkTypes: ['metadata'] },
  { kind: 'diagnostic', sourceChunkTypes: ['attempt_started', 'attempt_reset', 'metadata', 'tool_call_delta', 'tool_progress', 'done'] },
  { kind: 'error', sourceChunkTypes: ['error'] },
] as const satisfies readonly ProviderTurnEventSourceRule[]

const PROVIDER_TURN_EVENT_FIELD_RULES = [
  { kind: 'text', requiredFields: ['contentHash', 'textLength'], allowedFields: ['contentHash', 'textLength'] },
  { kind: 'reasoning', requiredFields: ['contentHash', 'textLength'], allowedFields: ['contentHash', 'textLength'] },
  { kind: 'provider-tool-call', requiredFields: ['providerCallId', 'toolName'], allowedFields: ['providerCallId', 'toolName'] },
  { kind: 'provider-tool-result', requiredFields: ['providerCallId'], allowedFields: ['providerCallId'] },
  { kind: 'runtime-capability-execution', requiredFields: ['runtimeStatus', 'toolName'], allowedFields: ['runtimeStatus', 'toolName'] },
  { kind: 'provider-native-tool-activity', requiredFields: [], allowedFields: ['providerCallId', 'toolName', 'runtimeStatus'] },
  { kind: 'usage', requiredFields: [], allowedFields: [] },
  { kind: 'diagnostic', requiredFields: [], allowedFields: ['finishReason', 'runtimeStatus'] },
  { kind: 'error', requiredFields: ['finishReason'], allowedFields: ['errorCode', 'finishReason', 'httpStatus'] },
] as const satisfies readonly ProviderTurnEventFieldRule[]

const PROVIDER_TURN_EVENT_AUTHORITY_RULES = [
  { kind: 'text', toolFactAuthorities: ['none'] },
  { kind: 'reasoning', toolFactAuthorities: ['none'] },
  { kind: 'provider-tool-call', toolFactAuthorities: ['external-provider-claim'] },
  { kind: 'provider-tool-result', toolFactAuthorities: ['external-provider-claim'] },
  { kind: 'runtime-capability-execution', toolFactAuthorities: ['hbs-typed-runtime'] },
  { kind: 'provider-native-tool-activity', toolFactAuthorities: ['external-provider-claim'] },
  { kind: 'usage', toolFactAuthorities: ['none'] },
  { kind: 'diagnostic', toolFactAuthorities: ['none'] },
  { kind: 'error', toolFactAuthorities: ['none'] },
] as const satisfies readonly ProviderTurnEventAuthorityRule[]

const PROVIDER_TURN_SETTLEMENT_EVENT_FIELDS = [
  'contentHash',
  'errorCode',
  'finishReason',
  'httpStatus',
  'providerCallId',
  'runtimeStatus',
  'textLength',
  'toolName',
] as const satisfies readonly ProviderTurnSettlementEventField[]

const PROVIDER_TURN_SETTLEMENT_EVENT_BASE_FIELDS = [
  'canCreateHbsToolFact',
  'kind',
  'sourceChunkType',
  'toolFactAuthority',
] as const

const PROVIDER_TURN_SETTLEMENT_SUMMARY_FIELDS = [
  'continuationState',
  'finishReason',
  'hasExternalProviderClaims',
  'hasHbsToolFacts',
] as const

const PROVIDER_TURN_SETTLEMENT_PROJECTION_FIELDS = [
  'events',
  'schemaVersion',
  'settlement',
  'source',
] as const

export const PROVIDER_TURN_SETTLEMENT_CONTRACT = {
  id: PROVIDER_TURN_SETTLEMENT_CONTRACT_ID,
  version: PROVIDER_TURN_SETTLEMENT_CONTRACT_VERSION,
  eventKinds: [
    'text',
    'reasoning',
    'provider-tool-call',
    'provider-tool-result',
    'runtime-capability-execution',
    'provider-native-tool-activity',
    'usage',
    'diagnostic',
    'error',
  ],
  sourceChunkTypes: [
    'text',
    'thinking',
    'metadata',
    'tool_call',
    'tool_call_delta',
    'tool_progress',
    'provider_activity',
    'tool_result',
    'runtime_capability_execution',
    'done',
    'error',
  ],
  eventSourceRules: PROVIDER_TURN_EVENT_SOURCE_RULES,
  eventFieldRules: PROVIDER_TURN_EVENT_FIELD_RULES,
  eventAuthorityRules: PROVIDER_TURN_EVENT_AUTHORITY_RULES,
  finishReasons: [
    'stop',
    'tool_calls',
    'length',
    'end_turn_false',
    'cancelled',
    'error',
    'unknown',
  ],
  continuationStates: [
    'complete',
    'incomplete',
    'requires-tool-followup',
    'requires-provider-followup',
    'failed',
    'cancelled',
    'unknown',
  ],
  toolFactPolicies: PROVIDER_TURN_TOOL_FACT_POLICIES,
} as const satisfies ProviderTurnSettlementContract

export function getProviderTurnToolFactPolicy(
  authority: ProviderTurnToolFactAuthority,
): ProviderTurnToolFactPolicy {
  const policy = PROVIDER_TURN_TOOL_FACT_POLICIES.find((item) => item.authority === authority)
  if (!policy) {
    throw new Error(`Unknown provider turn tool fact authority: ${authority}`)
  }
  return policy
}

export function isProviderTurnEventSourceAllowed(kind: string, sourceChunkType: string): boolean {
  const rule = PROVIDER_TURN_EVENT_SOURCE_RULES.find((item) => item.kind === kind)
  const sourceChunkTypes: readonly ProviderTurnSourceChunkType[] = rule?.sourceChunkTypes ?? []
  return sourceChunkTypes.includes(sourceChunkType as ProviderTurnSourceChunkType)
}

export function isProviderTurnEventAuthorityAllowed(
  kind: string,
  toolFactAuthority: string,
): toolFactAuthority is ProviderTurnToolFactAuthority {
  const rule = PROVIDER_TURN_EVENT_AUTHORITY_RULES.find((item) => item.kind === kind)
  const toolFactAuthorities: readonly ProviderTurnToolFactAuthority[] = rule?.toolFactAuthorities ?? []
  return toolFactAuthorities.includes(toolFactAuthority as ProviderTurnToolFactAuthority)
}

export function hasRequiredProviderTurnEventFields(event: ProviderTurnSettlementEvent): boolean {
  const rule = PROVIDER_TURN_EVENT_FIELD_RULES.find((item) => item.kind === event.kind)
  if (!rule) {
    return false
  }
  return hasOnlyAllowedProviderTurnEventFields(event, rule.allowedFields)
    && rule.requiredFields.every((field) => {
      if (field === 'textLength') {
        return typeof event[field] === 'number'
      }
      return typeof event[field] === 'string' && event[field].length > 0
    })
}

export function hasOnlyProviderTurnSettlementSummaryFields(
  summary: ProviderTurnSettlementSummary | null | undefined,
): summary is ProviderTurnSettlementSummary {
  if (!summary || typeof summary !== 'object') {
    return false
  }
  const knownFields = new Set<string>(PROVIDER_TURN_SETTLEMENT_SUMMARY_FIELDS)
  const record = summary as unknown as Record<string, unknown>
  return Object.keys(record).every((field) => knownFields.has(field))
    && PROVIDER_TURN_SETTLEMENT_CONTRACT.finishReasons.includes(record.finishReason as ProviderTurnFinishReason)
    && PROVIDER_TURN_SETTLEMENT_CONTRACT.continuationStates.includes(record.continuationState as ProviderTurnContinuationState)
    && typeof record.hasHbsToolFacts === 'boolean'
    && typeof record.hasExternalProviderClaims === 'boolean'
}

export function hasOnlyProviderTurnSettlementProjectionFields(
  projection: ProviderTurnSettlementProjection | null | undefined,
): projection is ProviderTurnSettlementProjection {
  if (!projection || typeof projection !== 'object') {
    return false
  }
  const knownFields = new Set<string>(PROVIDER_TURN_SETTLEMENT_PROJECTION_FIELDS)
  return Object.keys(projection).every((field) => knownFields.has(field))
}

function hasOnlyAllowedProviderTurnEventFields(
  event: ProviderTurnSettlementEvent,
  allowedFields: readonly ProviderTurnSettlementEventField[],
): boolean {
  const allowed = new Set<ProviderTurnSettlementEventField>(allowedFields)
  const knownFields = new Set<string>([
    ...PROVIDER_TURN_SETTLEMENT_EVENT_BASE_FIELDS,
    ...PROVIDER_TURN_SETTLEMENT_EVENT_FIELDS,
  ])
  if (Object.keys(event).some((field) => !knownFields.has(field))) {
    return false
  }
  return PROVIDER_TURN_SETTLEMENT_EVENT_FIELDS.every((field) => {
    if (event[field] === undefined) {
      return true
    }
    if (field === 'textLength') {
      return allowed.has(field) && typeof event.textLength === 'number'
    }
    if (field === 'httpStatus') {
      return allowed.has(field) && typeof event.httpStatus === 'number'
    }
    return allowed.has(field) && typeof event[field] === 'string'
  })
}

// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEventLedgerAppendSourceId } from './runtime-event-ledger-append-inventory'

export type RuntimeCapabilityExecutionEventAppendSourceId =
  | 'chat-provider-runtime-capability-chunk'

export type RuntimeCapabilityExecutionEventAppendBoundary = 'main-process-direct-append'

export interface RuntimeCapabilityExecutionEventAppendSourceDescriptor {
  id: RuntimeCapabilityExecutionEventAppendSourceId
  source: string
  producerSource: string
  bridgeSource: string | null
  bridgeBuilderSource: string | null
  centralLedgerAppendSourceId: RuntimeEventLedgerAppendSourceId | null
  carrier: 'bridge-runtime-capability-execution'
  boundary: RuntimeCapabilityExecutionEventAppendBoundary
  diagnosticPersistence: 'bridge-chunk-and-direct-ledger'
  typedAuthority: 'main-authored-runtime-capability-execution-direct-append'
  mainProcessOwned: boolean
  providerPayload: boolean
  modelVisible: boolean
  canAppendRuntimeEventsNow: boolean
  canCreateExecutionFact: boolean
  notes: string
}

export type RuntimeCapabilityExecutionEventAppendHelperId =
  | 'runtime-capability-execution-event-record-builder'

export interface RuntimeCapabilityExecutionEventAppendHelperDescriptor {
  id: RuntimeCapabilityExecutionEventAppendHelperId
  source: string
  helperKind: 'pure-record-builder'
  consumes: 'runtime-capability-execution-bridge-payload'
  produces: 'runtime-event-draft-record'
  canonicalDraftSource: 'bridge-payload-runtime-event-draft'
  canonicalDraftField: 'runtime_event_draft'
  futureDirectAppendSourceId: RuntimeEventLedgerAppendSourceId
  immediateSyncDraftField: 'runtimeCapabilityExecution.runtimeEventDraft'
  rebuildCompatibilityDraftFields: readonly [
    'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
    'RuntimeEventDraftRecord.draft',
  ]
  sharedCarrierDraftFields: readonly [
    'runtimeCapabilityExecution.runtimeEventDraft',
    'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
    'RuntimeEventDraftRecord.draft',
  ]
  sharedCarrierSources: readonly [
    'electron/services/harness/runtime-events/runtime-capability-execution-bridge-payload.ts:buildRuntimeCapabilityExecutionBridgePayload',
    'shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic.ts:buildRuntimeCapabilitySystemDiagnostic',
    'shared/runtime/capabilities/runtimeCapabilityTraceProjection.ts:createRuntimeCapabilityTraceSnapshot',
  ]
  requiresPersistedSystemDiagnosticLineage: boolean
  providerPayload: boolean
  modelVisible: boolean
  canAppendRuntimeEvents: boolean
  canCreateExecutionFact: boolean
  notes: string
}

export const RUNTIME_CAPABILITY_EXECUTION_EVENT_APPEND_SOURCES = [
  {
    id: 'chat-provider-runtime-capability-chunk',
    source: 'electron/services/chat/dispatch/chat-dispatch-support.ts:emitRuntimeCapabilityExecutionChunk',
    producerSource: 'electron/services/harness/chat/hbs-harness-workspace-runtime-tools.ts:recordRuntimeExecution',
    bridgeSource: 'electron/services/chat/dispatch/chat-dispatch-support.ts:emitRuntimeCapabilityExecutionChunk',
    bridgeBuilderSource: 'electron/services/harness/runtime-events/runtime-capability-execution-recorder.ts:recordRuntimeCapabilityExecution',
    centralLedgerAppendSourceId: 'runtime-capability-execution-live-record',
    carrier: 'bridge-runtime-capability-execution',
    boundary: 'main-process-direct-append',
    diagnosticPersistence: 'bridge-chunk-and-direct-ledger',
    typedAuthority: 'main-authored-runtime-capability-execution-direct-append',
    mainProcessOwned: true,
    providerPayload: false,
    modelVisible: false,
    canAppendRuntimeEventsNow: true,
    canCreateExecutionFact: true,
    notes: 'Provider native tool loop emits a typed bridge chunk. Chat handler appends the canonical bridge runtime_event_draft through the main-only live ledger API; session sync remains a duplicate-safe recovery path for durable trace carriers.',
  },
] as const satisfies readonly RuntimeCapabilityExecutionEventAppendSourceDescriptor[]

export const RUNTIME_CAPABILITY_EXECUTION_EVENT_APPEND_HELPERS = [
  {
    id: 'runtime-capability-execution-event-record-builder',
    source: 'electron/services/harness/runtime-events/runtime-capability-execution-event-record.ts:buildRuntimeCapabilityExecutionEventDraftRecord',
    helperKind: 'pure-record-builder',
    consumes: 'runtime-capability-execution-bridge-payload',
    produces: 'runtime-event-draft-record',
    canonicalDraftSource: 'bridge-payload-runtime-event-draft',
    canonicalDraftField: 'runtime_event_draft',
    futureDirectAppendSourceId: 'runtime-capability-execution-live-record',
    immediateSyncDraftField: 'runtimeCapabilityExecution.runtimeEventDraft',
    rebuildCompatibilityDraftFields: [
      'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
      'RuntimeEventDraftRecord.draft',
    ],
    sharedCarrierDraftFields: [
      'runtimeCapabilityExecution.runtimeEventDraft',
      'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
      'RuntimeEventDraftRecord.draft',
    ],
    sharedCarrierSources: [
      'electron/services/harness/runtime-events/runtime-capability-execution-bridge-payload.ts:buildRuntimeCapabilityExecutionBridgePayload',
      'shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic.ts:buildRuntimeCapabilitySystemDiagnostic',
      'shared/runtime/capabilities/runtimeCapabilityTraceProjection.ts:createRuntimeCapabilityTraceSnapshot',
    ],
    requiresPersistedSystemDiagnosticLineage: false,
    providerPayload: false,
    modelVisible: false,
    canAppendRuntimeEvents: true,
    canCreateExecutionFact: true,
    notes: 'Pure record builder used by the main-owned runtime capability execution recorder. It reuses the bridge payload runtime_event_draft; durable trace carriers remain the rebuild compatibility path.',
  },
] as const satisfies readonly RuntimeCapabilityExecutionEventAppendHelperDescriptor[]

export function getRuntimeCapabilityExecutionEventAppendSource(
  id: RuntimeCapabilityExecutionEventAppendSourceId,
): RuntimeCapabilityExecutionEventAppendSourceDescriptor {
  const source = RUNTIME_CAPABILITY_EXECUTION_EVENT_APPEND_SOURCES.find((item) => item.id === id)
  if (!source) {
    throw new Error(`Unknown runtime capability execution event append source: ${id}`)
  }
  return source
}

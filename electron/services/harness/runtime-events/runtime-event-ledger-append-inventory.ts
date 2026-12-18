// SPDX-License-Identifier: MPL-2.0
export type RuntimeEventLedgerAppendSourceId =
  | 'runtime-event-ledger-store-append-records'
  | 'runtime-capability-execution-record'
  | 'runtime-capability-execution-live-record'
  | 'runtime-command-outbox-lifecycle'
  | 'runtime-durable-execution-outbox'
  | 'runtime-event-ledger-session-sync'
  | 'recovery-card-action-request'
  | 'public-npmjs-release-governance-action-request'
  | 'public-npmjs-revocation-operation-action-request'
  | 'recovery-card-execution-decision'
  | 'public-npmjs-release-governance-decision'
  | 'public-npmjs-revocation-operation-decision'

export type RuntimeEventLedgerAppendStoreMethod =
  | 'appendRecords'
  | 'appendRuntimeCapabilityExecutionRecord'
  | 'appendLiveRuntimeCapabilityExecution'
  | 'appendRuntimeCommandLifecycleRecord'
  | 'appendRuntimeDurableExecutionRecord'
  | 'syncSession'
  | 'requestRecoveryCardAction'
  | 'requestPublicNpmjsReleaseGovernanceAction'
  | 'requestPublicNpmjsRevocationOperationAction'
  | 'recordRecoveryCardExecutionDecisionForMain'
  | 'recordPublicNpmjsReleaseGovernanceDecisionForMain'
  | 'recordPublicNpmjsRevocationOperationDecisionForMain'

export type RuntimeEventLedgerAppendCategory =
  | 'store-primitive'
  | 'main-authored-direct-draft'
  | 'direct-runtime-capability-record'
  | 'durable-command-outbox'
  | 'durable-execution-outbox'
  | 'session-message-resync'
  | 'ledger-derived-action-request'
  | 'main-authored-action-decision'

export type RuntimeEventLedgerAppendAuthority =
  | 'typed-runtime-event-draft-record'
  | 'main-authored-runtime-capability-execution-chunk'
  | 'durable-runtime-command-outbox'
  | 'durable-runtime-execution-outbox'
  | 'persisted-session-message-scan'
  | 'existing-runtime-event'
  | 'existing-runtime-event-and-main-authored-decision'
export type RuntimeEventLedgerImmediateSyncDraftCarrier =
  | 'runtimeCapabilityExecution.runtimeEventDraft'
  | 'runtimeCapabilityExecutionBridgePayload.runtime_event_draft'
  | 'none'
export type RuntimeEventLedgerRebuildCompatibilityDraftCarrier =
  | 'runtimeTraceSnapshot.events[].data.runtimeEventDraft'
  | 'runtimeEventDrafts[]'

export interface RuntimeEventLedgerAppendSourceDescriptor {
  id: RuntimeEventLedgerAppendSourceId
  source: string
  storeMethod: RuntimeEventLedgerAppendStoreMethod
  category: RuntimeEventLedgerAppendCategory
  authority: RuntimeEventLedgerAppendAuthority
  providerPayload: boolean
  modelVisible: boolean
  requiresSuccessfulDatabaseWriteBeforeSync: boolean
  immediateSyncDraftCarrier: RuntimeEventLedgerImmediateSyncDraftCarrier
  rebuildCompatibilityDraftCarriers: readonly RuntimeEventLedgerRebuildCompatibilityDraftCarrier[]
  requiresExistingRuntimeEvent: boolean
  requiresMainAuthoredDecision: boolean
  productionMounted: boolean
  canAppendRuntimeEvents: boolean
  createsProviderToolFact: boolean
  notes: string
}

export const RUNTIME_EVENT_LEDGER_APPEND_SOURCES = [
  {
    id: 'runtime-event-ledger-store-append-records',
    source: 'electron/services/harness/runtime-events/runtime-event-ledger-store.ts:appendRecords',
    storeMethod: 'appendRecords',
    category: 'store-primitive',
    authority: 'typed-runtime-event-draft-record',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: false,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Central sqlite append primitive. Production callers must be separately inventoried instead of treating this method as a general model/provider channel.',
  },
  {
    id: 'runtime-capability-execution-record',
    source: 'electron/services/harness/runtime-events/runtime-event-ledger-store.ts:appendRuntimeCapabilityExecutionRecord',
    storeMethod: 'appendRuntimeCapabilityExecutionRecord',
    category: 'direct-runtime-capability-record',
    authority: 'typed-runtime-event-draft-record',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: false,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Store-level runtime capability execution wrapper. It is not production-mounted and accepts only system-role runtime-capability-execution lineage records; live chat/provider paths use the Main recorder, while syncSession can rebuild from durable trace carriers.',
  },
  {
    id: 'runtime-capability-execution-live-record',
    source: 'electron/services/harness/runtime-events/runtime-capability-execution-recorder.ts:recordRuntimeCapabilityExecution',
    storeMethod: 'appendLiveRuntimeCapabilityExecution',
    category: 'direct-runtime-capability-record',
    authority: 'main-authored-runtime-capability-execution-chunk',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'runtimeCapabilityExecutionBridgePayload.runtime_event_draft',
    rebuildCompatibilityDraftCarriers: [
      'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
      'runtimeEventDrafts[]',
    ],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'The Main-owned chat/provider recorder appends the bridge payload runtime_event_draft through the central ledger sanitizer and dedupe path; syncSession remains the duplicate-safe recovery path for durable trace carriers.',
  },
  {
    id: 'runtime-command-outbox-lifecycle',
    source: 'electron/services/tools/runtime-command/runtime-command-outbox-projector.ts:appendRuntimeCommandLifecycleRecord',
    storeMethod: 'appendRuntimeCommandLifecycleRecord',
    category: 'durable-command-outbox',
    authority: 'durable-runtime-command-outbox',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: true,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Projects a committed Command journal/outbox fact through the strict Host-only runtime.command.lifecycle append boundary.',
  },
  {
    id: 'runtime-durable-execution-outbox',
    source: 'electron/services/harness/runtime-events/runtime-durable-execution-outbox-projector.ts:appendRuntimeDurableExecutionRecord',
    storeMethod: 'appendRuntimeDurableExecutionRecord',
    category: 'durable-execution-outbox',
    authority: 'durable-runtime-execution-outbox',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: true,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Projects committed durable capability-execution transitions through the production-mounted, strict Host-only runtime.capability.execution append boundary owned by the runtime durable execution control plane.',
  },
  {
    id: 'runtime-event-ledger-session-sync',
    source: 'electron/ipc/runtime/runtime-event-ledger-handler.ts:syncSession',
    storeMethod: 'syncSession',
    category: 'session-message-resync',
    authority: 'persisted-session-message-scan',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: true,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [
      'runtimeTraceSnapshot.events[].data.runtimeEventDraft',
      'runtimeEventDrafts[]',
    ],
    requiresExistingRuntimeEvent: false,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Manual/session readback sync scans persisted messages and replays accepted runtime event drafts through the central ledger.',
  },
  {
    id: 'recovery-card-action-request',
    source: 'electron/ipc/runtime/runtime-event-ledger-handler.ts:requestRecoveryCardAction',
    storeMethod: 'requestRecoveryCardAction',
    category: 'ledger-derived-action-request',
    authority: 'existing-runtime-event',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Recovery card action requests derive a new event from an existing actionable runtime event.',
  },
  {
    id: 'public-npmjs-release-governance-action-request',
    source: 'electron/ipc/runtime/runtime-event-ledger-handler.ts:requestPublicNpmjsReleaseGovernanceAction',
    storeMethod: 'requestPublicNpmjsReleaseGovernanceAction',
    category: 'ledger-derived-action-request',
    authority: 'existing-runtime-event',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Public npm release governance action requests derive from an existing publication event.',
  },
  {
    id: 'public-npmjs-revocation-operation-action-request',
    source: 'electron/ipc/runtime/runtime-event-ledger-handler.ts:requestPublicNpmjsRevocationOperationAction',
    storeMethod: 'requestPublicNpmjsRevocationOperationAction',
    category: 'ledger-derived-action-request',
    authority: 'existing-runtime-event',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: false,
    productionMounted: true,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Public npm revocation operation action requests derive from an existing governance event.',
  },
  {
    id: 'recovery-card-execution-decision',
    source: 'electron/services/harness/runtime-events/runtime-event-ledger-store.ts:recordRecoveryCardExecutionDecisionForMain',
    storeMethod: 'recordRecoveryCardExecutionDecisionForMain',
    category: 'main-authored-action-decision',
    authority: 'existing-runtime-event-and-main-authored-decision',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: true,
    productionMounted: false,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Recovery card execution decisions require a bound action event and main-authored execution decision.',
  },
  {
    id: 'public-npmjs-release-governance-decision',
    source: 'electron/services/harness/runtime-events/runtime-event-ledger-store.ts:recordPublicNpmjsReleaseGovernanceDecisionForMain',
    storeMethod: 'recordPublicNpmjsReleaseGovernanceDecisionForMain',
    category: 'main-authored-action-decision',
    authority: 'existing-runtime-event-and-main-authored-decision',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: true,
    productionMounted: false,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Public npm governance decisions require a bound action event, governance refs, and main-authored decision.',
  },
  {
    id: 'public-npmjs-revocation-operation-decision',
    source: 'electron/services/harness/runtime-events/runtime-event-ledger-store.ts:recordPublicNpmjsRevocationOperationDecisionForMain',
    storeMethod: 'recordPublicNpmjsRevocationOperationDecisionForMain',
    category: 'main-authored-action-decision',
    authority: 'existing-runtime-event-and-main-authored-decision',
    providerPayload: false,
    modelVisible: false,
    requiresSuccessfulDatabaseWriteBeforeSync: false,
    immediateSyncDraftCarrier: 'none',
    rebuildCompatibilityDraftCarriers: [],
    requiresExistingRuntimeEvent: true,
    requiresMainAuthoredDecision: true,
    productionMounted: false,
    canAppendRuntimeEvents: true,
    createsProviderToolFact: false,
    notes: 'Public npm revocation operation decisions require a bound action event, operation refs, and main-authored decision.',
  },
] as const satisfies readonly RuntimeEventLedgerAppendSourceDescriptor[]

export function getRuntimeEventLedgerAppendSource(
  id: RuntimeEventLedgerAppendSourceId,
): RuntimeEventLedgerAppendSourceDescriptor {
  const source = RUNTIME_EVENT_LEDGER_APPEND_SOURCES.find((item) => item.id === id)
  if (!source) {
    throw new Error(`Unknown runtime event ledger append source: ${id}`)
  }
  return source
}

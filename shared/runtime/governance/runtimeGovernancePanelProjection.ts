// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from '../runtimeCapability'
import type {
  RuntimeCapabilityMetadataCoverageEnforcementResult,
  RuntimeCapabilityMetadataCoverageItem,
} from '../runtimeCapabilityMetadataCoverage'
import type {
  RuntimeCommandSurfaceResult,
  RuntimeCommandSurfaceState,
} from '../../tools/runtimeCommandSurface'
import type { RuntimeEvent } from '../events/runtimeEventLedger'
import type { StorageLineageRecord } from './storageLineage'
import type {
  RuntimeTodoList,
  RuntimeTodoSummary,
} from '../runtimeTodos'
import type {
  RuntimeVerificationPolicy,
  RuntimeVerificationPolicySummary,
} from './runtimeQualityGate'

export const RUNTIME_GOVERNANCE_PANEL_SCHEMA_VERSION = '2026-06-07.runtime-governance-panel.v0' as const

export type RuntimeGovernancePanelStatus = 'ready' | 'attention' | 'empty'

export interface RuntimeGovernanceDenialLike {
  id: string
  reason: string
  createdAt: string
  draftId?: string
  sessionId?: string
  ingestionSource?: string
  messageId?: string
  traceId?: string
  traceEventId?: string
}

export interface RuntimeGovernancePanelBuildInput {
  sessionId?: string | null
  workspacePath?: string | null
  generatedAt?: Date | number | string
  capabilities: readonly RuntimeCapabilityEntry[]
  commandSurface: Pick<RuntimeCommandSurfaceResult, 'items' | 'total' | 'visible' | 'executable' | 'states'>
  denials?: readonly RuntimeGovernanceDenialLike[]
  denialTotal?: number
  runtimeEvents?: readonly RuntimeEvent[]
  runtimeEventSkippedCount?: number
  storageLineage?: {
    records?: readonly StorageLineageRecord[]
    total?: number
    sourceEventScanned?: number
    sourceEventTotal?: number
    sourceEventCapped?: boolean
    skipped?: readonly unknown[]
  }
  todoList?: RuntimeTodoList | null
  qualityGate?: RuntimeVerificationPolicy | null
  limit?: number
}

export interface RuntimeGovernanceMetadataRow {
  capabilityId: string
  capabilityName: string
  capabilityKind: RuntimeCapabilityMetadataCoverageItem['capabilityKind']
  risk: RuntimeCapabilityMetadataCoverageItem['risk']
  status: RuntimeCapabilityMetadataCoverageItem['status']
  actionKind: RuntimeCapabilityMetadataCoverageItem['actionKind']
  destructive: boolean
}

export interface RuntimeGovernanceCoverageSummary {
  registryTotal: number
  visible: number
  executable: number
  mcpTools: number
  toolPresetTools: number
  builtinTools: number
  states: Record<RuntimeCommandSurfaceState, number>
}

export interface RuntimeGovernanceEvidenceSummary {
  events: number
  eventsWithEvidence: number
  evidenceRefs: number
  artifactRefs: number
  storageRefs: number
  deniedWrites: number
  skippedRuntimeRows: number
  storageLineageRecords: number
  storageLineageDisplayed: number
  storageLineageSkipped: number
  storageLineageSourceCapped: boolean
  todo: RuntimeTodoSummary | null
  qualityGate: RuntimeVerificationPolicySummary | null
}

export interface RuntimeGovernanceEvidenceRow {
  id: string
  time: string
  type: string
  status: string
  source: string
  evidenceRefs: number
  artifactRefs: number
  storageRefs: number
  lineage: string
}

export interface RuntimeGovernancePanelProjection {
  schemaVersion: typeof RUNTIME_GOVERNANCE_PANEL_SCHEMA_VERSION
  source: 'main-authored-runtime-governance-panel'
  generatedAt: string
  sessionId?: string
  workspacePath?: string
  status: RuntimeGovernancePanelStatus
  warnings: string[]
  metadata: {
    enforcement: RuntimeCapabilityMetadataCoverageEnforcementResult
    rows: RuntimeGovernanceMetadataRow[]
  }
  coverage: RuntimeGovernanceCoverageSummary
  evidence: RuntimeGovernanceEvidenceSummary & {
    rows: RuntimeGovernanceEvidenceRow[]
  }
}

export interface RuntimeGovernancePanelRequest {
  sessionId?: string | null
  workspacePath?: string | null
  limit?: number
}

export type RuntimeGovernancePanelResult =
  | { ok: true; projection: RuntimeGovernancePanelProjection }
  | { ok: false; error: string; projection: RuntimeGovernancePanelProjection }

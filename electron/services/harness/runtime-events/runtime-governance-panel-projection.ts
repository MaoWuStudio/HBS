// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  evaluateRuntimeCapabilityMetadataCoverageEnforcement,
  summarizeRuntimeCapabilityMetadataCoverage,
} from '../runtime-control/runtime-capability-metadata-coverage'
import type {
  RuntimeCapabilityMetadataCoverageEnforcementResult,
  RuntimeCapabilityMetadataCoverageItem,
} from '@shared/runtime/runtimeCapabilityMetadataCoverage'
import type {
  RuntimeCommandSurfaceResult,
  RuntimeCommandSurfaceState,
} from '@shared/tools/runtimeCommandSurface'
import type { RuntimeEvent } from '@shared/runtime/events/runtimeEventLedger'
import type { StorageLineageRecord } from '@shared/runtime/governance/storageLineage'
import {
  summarizeRuntimeTodoList,
  type RuntimeTodoList,
  type RuntimeTodoSummary,
} from '@shared/runtime/runtimeTodos'
import {
  summarizeRuntimeVerificationPolicy,
  type RuntimeVerificationPolicy,
  type RuntimeVerificationPolicySummary,
} from '@shared/runtime/governance/runtimeQualityGate'
import {
  RUNTIME_GOVERNANCE_PANEL_SCHEMA_VERSION,
  type RuntimeGovernanceCoverageSummary,
  type RuntimeGovernanceDenialLike,
  type RuntimeGovernanceEvidenceRow,
  type RuntimeGovernanceEvidenceSummary,
  type RuntimeGovernanceMetadataRow,
  type RuntimeGovernancePanelBuildInput,
  type RuntimeGovernancePanelProjection,
  type RuntimeGovernancePanelStatus,
} from '@shared/runtime/governance/runtimeGovernancePanelProjection'


















export function buildRuntimeGovernancePanelProjection(
  input: RuntimeGovernancePanelBuildInput,
): RuntimeGovernancePanelProjection {
  const generatedAt = normalizeNowIso(input.generatedAt)
  const limit = normalizeLimit(input.limit)
  const capabilities = input.capabilities
  const commandSurfaceItems = input.commandSurface.items
  const denials = input.denials ?? []
  const runtimeEvents = input.runtimeEvents ?? []
  const metadataCoverage = summarizeRuntimeCapabilityMetadataCoverage(capabilities)
  const metadataEnforcement = evaluateRuntimeCapabilityMetadataCoverageEnforcement(metadataCoverage, {
    scope: input.sessionId
      ? `runtime-governance-panel:session:${input.sessionId}`
      : 'runtime-governance-panel:no-session',
    maxLegacyFallback: 0,
    maxHighRiskLegacyFallback: 0,
    allowInvalidActionKindDeclaration: false,
  })
  const metadataRows = metadataCoverage.items
    .slice()
    .sort(compareMetadataCoverageItems)
    .slice(0, limit)
    .map(toMetadataRow)
  const evidenceSummary = summarizeEvidence({
    runtimeEvents,
    denials,
    denialTotal: input.denialTotal,
    runtimeEventSkippedCount: input.runtimeEventSkippedCount,
    storageLineage: input.storageLineage,
    todoList: input.todoList ?? null,
    qualityGate: input.qualityGate ?? null,
  })
  const evidenceRows = runtimeEvents.slice(0, limit).map(toEvidenceRow)
  const coverage = summarizeCoverage(capabilities, input.commandSurface)
  const warnings = buildGovernanceWarnings({
    capabilities,
    metadataEnforcement,
    evidenceSummary,
  })
  const status = resolveGovernanceStatus({
    capabilities,
    commandSurfaceItems,
    runtimeEvents,
    denials,
    storageLineageRecords: input.storageLineage?.records ?? [],
    todoList: input.todoList ?? null,
    qualityGate: input.qualityGate ?? null,
    warnings,
  })

  return withoutUndefined({
    schemaVersion: RUNTIME_GOVERNANCE_PANEL_SCHEMA_VERSION,
    source: 'main-authored-runtime-governance-panel' as const,
    generatedAt,
    sessionId: normalizeString(input.sessionId) ?? undefined,
    workspacePath: normalizeString(input.workspacePath) ?? undefined,
    status,
    warnings,
    metadata: {
      enforcement: metadataEnforcement,
      rows: metadataRows,
    },
    coverage,
    evidence: {
      ...evidenceSummary,
      rows: evidenceRows,
    },
  })
}

export function createEmptyRuntimeGovernancePanelProjection(input: {
  sessionId?: string | null
  workspacePath?: string | null
  generatedAt?: Date | number | string
} = {}): RuntimeGovernancePanelProjection {
  return buildRuntimeGovernancePanelProjection({
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    generatedAt: input.generatedAt,
    capabilities: [],
    commandSurface: {
      items: [],
      total: 0,
      visible: 0,
      executable: 0,
      states: {
        discoverable: 0,
        mounted: 0,
        denied: 0,
        unavailable: 0,
      },
    },
    denials: [],
    runtimeEvents: [],
  })
}

function summarizeCoverage(
  capabilities: readonly RuntimeCapabilityEntry[],
  commandSurface: RuntimeGovernancePanelBuildInput['commandSurface'],
): RuntimeGovernanceCoverageSummary {
  return {
    registryTotal: commandSurface.total,
    visible: commandSurface.visible,
    executable: commandSurface.executable,
    mcpTools: capabilities.filter((entry) => entry.kind === 'mcp.tool').length,
    toolPresetTools: capabilities.filter((entry) => entry.kind === 'tool-preset.tool').length,
    builtinTools: capabilities.filter((entry) => entry.kind === 'builtin.tool').length,
    states: normalizeCommandSurfaceStates(commandSurface.states),
  }
}

function summarizeEvidence(input: {
  runtimeEvents: readonly RuntimeEvent[]
  denials: readonly RuntimeGovernanceDenialLike[]
  denialTotal?: number
  runtimeEventSkippedCount?: number
  storageLineage?: RuntimeGovernancePanelBuildInput['storageLineage']
  todoList: RuntimeTodoList | null
  qualityGate: RuntimeVerificationPolicy | null
}): RuntimeGovernanceEvidenceSummary {
  const eventsWithEvidence = input.runtimeEvents.filter((event) =>
    event.evidenceRefs.length > 0 || event.artifactRefs.length > 0 || event.storageRefs.length > 0)
  const storageRecords = input.storageLineage?.records ?? []
  return {
    events: input.runtimeEvents.length,
    eventsWithEvidence: eventsWithEvidence.length,
    evidenceRefs: sumBy(input.runtimeEvents, (event) => event.evidenceRefs.length),
    artifactRefs: sumBy(input.runtimeEvents, (event) => event.artifactRefs.length),
    storageRefs: sumBy(input.runtimeEvents, (event) => event.storageRefs.length),
    deniedWrites: normalizeCount(input.denialTotal, input.denials.length),
    skippedRuntimeRows: normalizeCount(input.runtimeEventSkippedCount, 0),
    storageLineageRecords: normalizeCount(input.storageLineage?.total, storageRecords.length),
    storageLineageDisplayed: storageRecords.length,
    storageLineageSkipped: input.storageLineage?.skipped?.length ?? 0,
    storageLineageSourceCapped: input.storageLineage?.sourceEventCapped === true,
    todo: summarizeRuntimeTodoList(input.todoList),
    qualityGate: summarizeRuntimeVerificationPolicy(input.qualityGate),
  }
}

function toMetadataRow(item: RuntimeCapabilityMetadataCoverageItem): RuntimeGovernanceMetadataRow {
  return {
    capabilityId: item.capabilityId,
    capabilityName: item.capabilityName,
    capabilityKind: item.capabilityKind,
    risk: item.risk,
    status: item.status,
    actionKind: item.actionKind,
    destructive: item.destructive === true,
  }
}

function toEvidenceRow(event: RuntimeEvent): RuntimeGovernanceEvidenceRow {
  return {
    id: event.id,
    time: formatTime(event.timestamp),
    type: event.type,
    status: typeof event.facts.status === 'string' ? event.facts.status : 'unknown',
    source: event.attribution.source,
    evidenceRefs: event.evidenceRefs.length,
    artifactRefs: event.artifactRefs.length,
    storageRefs: event.storageRefs.length,
    lineage: formatLineage([
      event.lineage.traceId,
      event.lineage.traceEventId,
      event.lineage.messageId,
      event.draftId,
    ]),
  }
}

function buildGovernanceWarnings(input: {
  capabilities: readonly RuntimeCapabilityEntry[]
  metadataEnforcement: RuntimeCapabilityMetadataCoverageEnforcementResult
  evidenceSummary: RuntimeGovernanceEvidenceSummary
}): string[] {
  const warnings: string[] = []
  if (input.capabilities.length === 0) {
    warnings.push('No main-authored runtime capability registry entries are available for this session.')
  }
  if (input.metadataEnforcement.status === 'failed') {
    warnings.push(`Metadata coverage enforcement failed: ${input.metadataEnforcement.reasonCode}.`)
  }
  if (input.evidenceSummary.deniedWrites > 0) {
    warnings.push('RuntimeEvent write gate has denied rows.')
  }
  if (input.evidenceSummary.skippedRuntimeRows > 0 || input.evidenceSummary.storageLineageSkipped > 0) {
    warnings.push('Some RuntimeEvent or StorageLineage rows were skipped by safe readers.')
  }
  if (input.evidenceSummary.storageLineageSourceCapped) {
    warnings.push('StorageLineage source event scan is capped.')
  }
  if (input.evidenceSummary.todo?.failed || input.evidenceSummary.todo?.blocked) {
    warnings.push('RuntimeTodo evidence contains failed or blocked items.')
  }
  if (
    input.evidenceSummary.qualityGate?.status === 'failed'
    || input.evidenceSummary.qualityGate?.status === 'blocked'
  ) {
    warnings.push(`QualityGate status is ${input.evidenceSummary.qualityGate.status}.`)
  }
  return warnings
}

function resolveGovernanceStatus(input: {
  capabilities: readonly RuntimeCapabilityEntry[]
  commandSurfaceItems: RuntimeGovernancePanelBuildInput['commandSurface']['items']
  runtimeEvents: readonly RuntimeEvent[]
  denials: readonly RuntimeGovernanceDenialLike[]
  storageLineageRecords: readonly StorageLineageRecord[]
  todoList: RuntimeTodoList | null
  qualityGate: RuntimeVerificationPolicy | null
  warnings: readonly string[]
}): RuntimeGovernancePanelStatus {
  const hasAnyData = input.capabilities.length > 0
    || input.commandSurfaceItems.length > 0
    || input.runtimeEvents.length > 0
    || input.denials.length > 0
    || input.storageLineageRecords.length > 0
    || Boolean(input.todoList)
    || Boolean(input.qualityGate)
  if (!hasAnyData) return 'empty'
  return input.warnings.length > 0 ? 'attention' : 'ready'
}

function compareMetadataCoverageItems(
  left: RuntimeCapabilityMetadataCoverageItem,
  right: RuntimeCapabilityMetadataCoverageItem,
): number {
  const statusDelta = metadataCoverageStatusOrder(left.status) - metadataCoverageStatusOrder(right.status)
  if (statusDelta !== 0) return statusDelta
  if (left.risk !== right.risk) return riskOrder(right.risk) - riskOrder(left.risk)
  return compareCodeUnit(left.capabilityName, right.capabilityName)
}

function metadataCoverageStatusOrder(status: RuntimeCapabilityMetadataCoverageItem['status']): number {
  if (status === 'invalid_declaration') return 0
  if (status === 'legacy_fallback') return 1
  return 2
}

function riskOrder(risk: RuntimeCapabilityMetadataCoverageItem['risk']): number {
  if (risk === 'high') return 2
  if (risk === 'medium') return 1
  return 0
}

function normalizeCommandSurfaceStates(
  value: Partial<Record<RuntimeCommandSurfaceState, number>>,
): Record<RuntimeCommandSurfaceState, number> {
  return {
    discoverable: normalizeCount(value.discoverable, 0),
    mounted: normalizeCount(value.mounted, 0),
    denied: normalizeCount(value.denied, 0),
    unavailable: normalizeCount(value.unavailable, 0),
  }
}

function normalizeCount(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

function normalizeLimit(value: unknown): number {
  return Math.max(1, Math.min(40, typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : 12))
}

function normalizeNowIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

function formatTime(value: string): string {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return value || 'N/A'
  return new Date(parsed).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatLineage(values: Array<string | undefined>): string {
  return values
    .map(normalizeString)
    .filter((value): value is string => Boolean(value))
    .join(' / ') || 'main-readback'
}

function sumBy<T>(values: readonly T[], mapper: (value: T) => number): number {
  return values.reduce((total, value) => total + mapper(value), 0)
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function compareCodeUnit(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (child !== undefined) {
      result[key] = child
    }
  }
  return result as T
}

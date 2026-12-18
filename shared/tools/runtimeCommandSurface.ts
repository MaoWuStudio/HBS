// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityAudit, RuntimeCapabilityAuditState, RuntimeCapabilityEntry, RuntimeCapabilityKind, RuntimeCapabilityProvenance, RuntimeCapabilityRisk, RuntimeCapabilitySourceRef } from '../runtime/runtimeCapability'
import {
  checkRuntimeTaintedControlPlaneAction,
  type RuntimeTaintFlowDecision,
  type RuntimeTaintRef,
} from '../runtime/runtimeTaintRef'
import {
  classifyRuntimeCapabilityActionKind,
  type RuntimeCapabilityActionKind,
} from './runtimeCapabilityActionClassifier'
import { normalizeRuntimeCapabilityActionKind } from '../runtime/capabilities/runtimeCapabilityActionKind'
import {
  evaluateRuntimeCapabilityAuthenticity,
  type RuntimeCapabilityAuthenticityDecision,
} from '../runtime/capabilities/runtimeCapabilityAuthenticity'
import {
  normalizeRuntimeCapabilitySchemaSignature,
  resolveRuntimeCapabilitySchemaSignature,
} from '../runtime/runtimeCapabilitySchemaSignature'

export const RUNTIME_COMMAND_SURFACE_SCHEMA_VERSION = '2026-06-01.runtime-command-surface.v1' as const

export type RuntimeCommandSurfaceState =
  | 'discoverable'
  | 'mounted'
  | 'denied'
  | 'unavailable'

export type RuntimeCommandSurfaceSuggestedAction =
  | 'inspect'
  | 'stop'

export interface RuntimeCommandSurfaceScope {
  sessionId?: string
  workspacePath?: string
  taskId?: string
  turnId?: string
  domain?: string
}

export interface RuntimeCommandSurfaceSource {
  kind: RuntimeCapabilityKind
  sourceKind: RuntimeCapabilitySourceRef['kind'] | 'builtin'
  sourceId: string
  sourceName: string
  trust: RuntimeCapabilityEntry['trust']
}

export interface RuntimeCommandSurfaceProvenance {
  source: RuntimeCapabilityProvenance['source']
  revision?: string
  signatureState: RuntimeCapabilityProvenance['signatureState']
  trustLevel: RuntimeCapabilityProvenance['trustLevel']
  manifestRef?: string
  manifestHashRef?: string
  signatureRef?: string
  keyRef?: string
  issuerRef?: string
  verifiedAt?: string
  verifierRef?: string
  sourceId?: string
  discoveredAt?: string
}

export type RuntimeCommandSurfaceAuthenticity = RuntimeCapabilityAuthenticityDecision

export interface RuntimeCommandSurfaceTaint {
  state: 'clear' | 'blocked'
  deniedRefs: string[]
  reasons: string[]
}

export interface RuntimeCommandSurfaceItem {
  schemaVersion: typeof RUNTIME_COMMAND_SURFACE_SCHEMA_VERSION
  id: string
  capabilityId: string
  capabilityName: string
  description?: string
  source: RuntimeCommandSurfaceSource
  provenance?: RuntimeCommandSurfaceProvenance
  authenticity: RuntimeCommandSurfaceAuthenticity
  taint: RuntimeCommandSurfaceTaint
  commandState: RuntimeCommandSurfaceState
  visible: boolean
  executable: boolean
  enabled: boolean
  mounted: boolean
  risk: RuntimeCapabilityRisk
  actionKind: RuntimeCapabilityActionKind
  scopeSummary: string
  schemaState: 'present' | 'absent'
  schemaSignature?: string
  suggestedActions: RuntimeCommandSurfaceSuggestedAction[]
  reason: string
}

export interface RuntimeCommandSurfaceResult {
  schemaVersion: typeof RUNTIME_COMMAND_SURFACE_SCHEMA_VERSION
  generatedAt: string
  scope: RuntimeCommandSurfaceScope
  items: RuntimeCommandSurfaceItem[]
  total: number
  states: Record<RuntimeCommandSurfaceState, number>
  visible: number
  executable: number
}

export interface RuntimeCommandSurfaceInput {
  capabilities: readonly RuntimeCapabilityEntry[]
  scope?: RuntimeCommandSurfaceScope
  now?: Date | number | string
  limit?: number
}

export function buildRuntimeCommandSurface(input: RuntimeCommandSurfaceInput): RuntimeCommandSurfaceResult {
  const scope = normalizeRuntimeCommandSurfaceScope(input.scope)
  const generatedAt = normalizeNowIso(input.now)
  const items = input.capabilities
    .map((capability) => runtimeCapabilityToCommandSurfaceItem({
      capability,
      scope,
    }))
    .sort(compareCommandSurfaceItems)
    .slice(0, normalizeRuntimeCommandSurfaceLimit(input.limit))

  return {
    schemaVersion: RUNTIME_COMMAND_SURFACE_SCHEMA_VERSION,
    generatedAt,
    scope,
    items,
    total: input.capabilities.length,
    states: countRuntimeCommandSurfaceStates(items),
    visible: items.filter((item) => item.visible).length,
    executable: items.filter((item) => item.executable).length,
  }
}

export function runtimeCapabilityToCommandSurfaceItem(input: {
  capability: RuntimeCapabilityEntry
  scope?: RuntimeCommandSurfaceScope
}): RuntimeCommandSurfaceItem {
  const capability = sanitizeRuntimeCommandSurfaceCapabilityEntry(input.capability) ?? input.capability
  const scope = normalizeRuntimeCommandSurfaceScope(input.scope)
  const actionKind = classifyRuntimeCapabilityActionKind(capability)
  const authenticity = evaluateRuntimeCapabilityAuthenticity(capability)
  const commandState = resolveRuntimeCommandSurfaceState(capability, authenticity)
  const executable = commandState === 'mounted'
  const suggestedActions = suggestedActionsForCommandSurfaceState(commandState)
  const schemaSignature = resolveRuntimeCapabilitySchemaSignature(capability)
  const taint = evaluateRuntimeCommandSurfaceTaint(capability.taintRefs ?? [])
  return withoutUndefined({
    schemaVersion: RUNTIME_COMMAND_SURFACE_SCHEMA_VERSION,
    id: `runtime-command-surface:${safeIdPart(capability.id)}`,
    capabilityId: capability.id,
    capabilityName: capability.name,
    description: capability.description,
    source: {
      kind: capability.kind,
      sourceKind: capability.sourceRef.kind,
      sourceId: capability.sourceRef.id,
      sourceName: capability.sourceRef.name,
      trust: capability.trust,
    },
    provenance: sanitizeRuntimeCommandSurfaceProvenance(capability.provenance),
    authenticity,
    taint,
    commandState,
    visible: commandState !== 'unavailable',
    executable,
    enabled: capability.enabled,
    mounted: capability.mounted,
    risk: capability.risk,
    actionKind,
    scopeSummary: formatRuntimeCommandSurfaceScope(scope),
    schemaState: schemaSignature.state,
    schemaSignature: schemaSignature.signature,
    suggestedActions,
    reason: commandSurfaceReason(capability, commandState, authenticity),
  })
}

export function readRuntimeCommandSurfaceCapabilitiesFromMetadata(value: unknown): RuntimeCapabilityEntry[] {
  const registry = readRecord(value)
  const entries = Array.isArray(registry?.entries)
    ? registry.entries
    : Array.isArray(value)
      ? value
      : []
  return entries
    .map(sanitizeRuntimeCommandSurfaceCapabilityEntry)
    .filter((entry): entry is RuntimeCapabilityEntry => Boolean(entry))
}

export function sanitizeRuntimeCommandSurfaceCapabilityEntry(value: unknown): RuntimeCapabilityEntry | null {
  const record = readRecord(value)
  if (!record) return null
  const id = normalizeString(record.id)
  const name = normalizeString(record.name)
  const kind = normalizeRuntimeCapabilityKind(record.kind)
  const sourceRef = sanitizeSourceRef(record.sourceRef)
  const audit = sanitizeAudit(record.audit)
  if (!id || !name || !kind || !sourceRef || !audit) return null
  const sanitized = withoutUndefined({
    id,
    kind,
    name,
    description: normalizeString(record.description),
    actionKind: normalizeRuntimeCapabilityActionKind(record.actionKind) ?? undefined,
    destructive: normalizeOptionalBoolean(record.destructive),
    concurrencySafe: normalizeOptionalBoolean(record.concurrencySafe),
    sourceRef,
    enabled: record.enabled === true,
    mounted: record.mounted === true,
    risk: normalizeRuntimeCapabilityRisk(record.risk),
    trust: normalizeRuntimeCapabilityTrust(record.trust),
    workspaceScoped: record.workspaceScoped === true,
    inputSchema: record.inputSchema === undefined ? undefined : { present: true },
    schemaSignature: normalizeRuntimeCapabilitySchemaSignature(record.schemaSignature),
    provenance: sanitizeRuntimeCommandSurfaceProvenance(record.provenance),
    taintRefs: sanitizeRuntimeTaintRefs(record.taintRefs),
    labels: Array.isArray(record.labels)
      ? record.labels.map(normalizeString).filter((item): item is string => Boolean(item)).slice(0, 16)
      : [],
    audit,
  })
  return {
    ...sanitized,
    schemaSignature: sanitized.schemaSignature ?? resolveRuntimeCapabilitySchemaSignature(sanitized),
  }
}

function evaluateRuntimeCommandSurfaceTaint(
  taintRefs: readonly RuntimeTaintRef[],
): RuntimeCommandSurfaceTaint {
  const decisions: RuntimeTaintFlowDecision[] = [
    checkRuntimeTaintedControlPlaneAction([...taintRefs], 'enable_extension'),
    checkRuntimeTaintedControlPlaneAction([...taintRefs], 'write_file'),
    checkRuntimeTaintedControlPlaneAction([...taintRefs], 'set_path'),
  ].map((decision) => decision.decision === 'deny'
    ? {
        decision: 'deny' as const,
        deniedRefs: decision.deniedRefs,
        reasons: decision.reasons,
      }
    : {
        decision: 'allow' as const,
        deniedRefs: [],
        reasons: [],
      })
  const deniedRefs = uniqueStrings(decisions.flatMap((decision) => decision.deniedRefs))
  const reasons = uniqueStrings(decisions.flatMap((decision) => decision.reasons))
  return {
    state: deniedRefs.length > 0 ? 'blocked' : 'clear',
    deniedRefs,
    reasons,
  }
}

export function countRuntimeCommandSurfaceStates(
  items: readonly RuntimeCommandSurfaceItem[],
): Record<RuntimeCommandSurfaceState, number> {
  const states: Record<RuntimeCommandSurfaceState, number> = {
    discoverable: 0,
    mounted: 0,
    denied: 0,
    unavailable: 0,
  }
  for (const item of items) {
    states[item.commandState] += 1
  }
  return states
}

function resolveRuntimeCommandSurfaceState(
  capability: RuntimeCapabilityEntry,
  authenticity: RuntimeCapabilityAuthenticityDecision,
): RuntimeCommandSurfaceState {
  if (authenticity.execution === 'deny' || authenticity.execution === 'needs_user') return 'denied'
  if (capability.audit.executable !== true) {
    if (!capability.enabled || isUnavailableAuditState(capability.audit.state)) return 'unavailable'
    if (!capability.mounted || isDiscoverableAuditState(capability.audit.state)) return 'discoverable'
    return 'unavailable'
  }
  if (!capability.enabled || isUnavailableAuditState(capability.audit.state)) return 'unavailable'
  if (!capability.mounted || isDiscoverableAuditState(capability.audit.state)) return 'discoverable'
  return 'mounted'
}

function commandSurfaceReason(
  capability: RuntimeCapabilityEntry,
  state: RuntimeCommandSurfaceState,
  authenticity: RuntimeCapabilityAuthenticityDecision,
): string {
  if (state === 'denied') return authenticity.reason
  if (state === 'unavailable') return capability.audit.reason || 'Capability is unavailable in the current runtime.'
  if (state === 'discoverable') return capability.audit.reason || 'Capability is visible but not mounted for execution.'
  return capability.audit.reason || 'Capability is mounted and executable under current policy.'
}

function suggestedActionsForCommandSurfaceState(
  state: RuntimeCommandSurfaceState,
): RuntimeCommandSurfaceSuggestedAction[] {
  switch (state) {
    case 'denied':
      return ['stop']
    case 'discoverable':
    case 'unavailable':
      return ['inspect', 'stop']
    case 'mounted':
      return ['inspect']
  }
}

function compareCommandSurfaceItems(left: RuntimeCommandSurfaceItem, right: RuntimeCommandSurfaceItem): number {
  const stateDelta = commandStateOrder(left.commandState) - commandStateOrder(right.commandState)
  if (stateDelta !== 0) return stateDelta
  const riskDelta = riskOrder(right.risk) - riskOrder(left.risk)
  if (riskDelta !== 0) return riskDelta
  return compareCodeUnit(left.capabilityName, right.capabilityName)
}

function compareCodeUnit(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function commandStateOrder(state: RuntimeCommandSurfaceState): number {
  switch (state) {
    case 'denied': return 0
    case 'unavailable': return 1
    case 'discoverable': return 2
    case 'mounted': return 3
  }
}

function riskOrder(risk: RuntimeCapabilityRisk): number {
  if (risk === 'high') return 2
  if (risk === 'medium') return 1
  return 0
}

function isUnavailableAuditState(state: RuntimeCapabilityAuditState): boolean {
  return state === 'disabled'
    || state === 'inspection_failed'
    || state === 'unsupported'
    || state === 'unresolved'
}

function isDiscoverableAuditState(state: RuntimeCapabilityAuditState): boolean {
  return state === 'unmounted' || state === 'not_inspected'
}

function normalizeRuntimeCommandSurfaceLimit(value: unknown): number {
  return Math.max(1, Math.min(200, typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : 80))
}

function normalizeRuntimeCommandSurfaceScope(
  value: RuntimeCommandSurfaceScope | null | undefined,
): RuntimeCommandSurfaceScope {
  return withoutUndefined({
    sessionId: normalizeString(value?.sessionId),
    workspacePath: normalizeString(value?.workspacePath),
    taskId: normalizeString(value?.taskId),
    turnId: normalizeString(value?.turnId),
    domain: normalizeString(value?.domain)?.toLowerCase(),
  })
}

function formatRuntimeCommandSurfaceScope(scope: RuntimeCommandSurfaceScope): string {
  const parts = [
    scope.sessionId ? `session:${scope.sessionId}` : undefined,
    scope.workspacePath ? `workspace:${scope.workspacePath}` : undefined,
    scope.taskId ? `task:${scope.taskId}` : undefined,
    scope.turnId ? `turn:${scope.turnId}` : undefined,
    scope.domain ? `domain:${scope.domain}` : undefined,
  ].filter((value): value is string => Boolean(value))
  return parts.length > 0 ? parts.join(' | ') : 'global'
}

function normalizeNowIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const time = Date.parse(value)
    if (Number.isFinite(time)) return new Date(time).toISOString()
  }
  return new Date().toISOString()
}

function sanitizeSourceRef(value: unknown): RuntimeCapabilitySourceRef | null {
  const record = readRecord(value)
  if (!record) return null
  const kind = normalizeString(record.kind) as RuntimeCapabilitySourceRef['kind'] | undefined
  const id = normalizeString(record.id)
  const name = normalizeString(record.name)
  if (!kind || !id || !name) return null
  const source = normalizeRuntimeCapabilityTrust(record.source)
  return withoutUndefined({
    kind,
    id,
    name,
    source: source === 'unknown' ? undefined : source,
    scope: normalizeString(record.scope) as RuntimeCapabilitySourceRef['scope'] | undefined,
  })
}

function sanitizeRuntimeCommandSurfaceProvenance(
  value: unknown,
): RuntimeCommandSurfaceProvenance | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const source = normalizeRuntimeCapabilityProvenanceSource(record.source)
  const signatureState = normalizeRuntimeCapabilityProvenanceSignatureState(record.signatureState)
  const trustLevel = normalizeRuntimeCapabilityTrustLevel(record.trustLevel)
  if (!source || !signatureState || !trustLevel) return undefined
  return withoutUndefined({
    source,
    revision: normalizeSafeToken(record.revision),
    signatureState,
    trustLevel,
    manifestRef: normalizeManifestRef(record.manifestRef),
    manifestHashRef: normalizeManifestRef(record.manifestHashRef),
    signatureRef: normalizeSafeRef(record.signatureRef, 'signature'),
    keyRef: normalizeSafeRef(record.keyRef, 'key'),
    issuerRef: normalizeSafeRef(record.issuerRef, 'issuer'),
    verifiedAt: normalizeIsoLikeString(record.verifiedAt),
    verifierRef: normalizeVerifierRef(record.verifierRef),
    sourceId: normalizeSafeToken(record.sourceId),
    discoveredAt: normalizeIsoLikeString(record.discoveredAt),
  })
}

function sanitizeRuntimeTaintRefs(value: unknown): RuntimeTaintRef[] | undefined {
  if (!Array.isArray(value)) return undefined
  const refs: RuntimeTaintRef[] = []
  for (const item of value) {
    const record = readRecord(item)
    if (!record) continue
    const id = normalizeSafeToken(record.id)
    const source = normalizeRuntimeTaintSource(record.source)
    const trust = normalizeRuntimeTaintTrust(record.trust)
    if (!id || !source || !trust) continue
    refs.push(withoutUndefined({
      id,
      source,
      trust,
      allowedFlows: normalizeRuntimeTaintFlows(record.allowedFlows),
      deniedFlows: normalizeRuntimeTaintFlows(record.deniedFlows),
    }))
    if (refs.length >= 24) break
  }
  return refs.length > 0 ? refs : undefined
}

function sanitizeAudit(value: unknown): RuntimeCapabilityAudit | null {
  const record = readRecord(value)
  if (!record) return null
  const state = normalizeRuntimeCapabilityAuditState(record.state)
  if (!state) return null
  return {
    inspectable: record.inspectable === true,
    executable: record.executable === true,
    state,
    reason: normalizeString(record.reason) ?? 'No audit reason recorded.',
    warnings: Array.isArray(record.warnings)
      ? record.warnings.map(normalizeString).filter((item): item is string => Boolean(item)).slice(0, 8)
      : [],
  }
}

function normalizeRuntimeCapabilityKind(value: unknown): RuntimeCapabilityKind | null {
  return value === 'builtin.tool' || value === 'tool-preset.tool' || value === 'mcp.tool'
    ? value
    : null
}

function normalizeOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function normalizeRuntimeCapabilityRisk(value: unknown): RuntimeCapabilityRisk {
  return value === 'low' || value === 'medium' || value === 'high' ? value : 'high'
}

function normalizeRuntimeCapabilityTrust(value: unknown): RuntimeCapabilityEntry['trust'] {
  if (value === 'builtin' || value === 'local' || value === 'official' || value === 'community' || value === 'imported' || value === 'unknown') {
    return value
  }
  return 'unknown'
}

function normalizeRuntimeCapabilityProvenanceSource(
  value: unknown,
): RuntimeCapabilityProvenance['source'] | null {
  return typeof value === 'string' && [
    'builtin',
    'tool-preset',
    'mcp-runtime',
    'mcp-inspection',
    'mcp-hint',
    'extension-manifest',
    'unknown',
  ].includes(value)
    ? value as RuntimeCapabilityProvenance['source']
    : null
}

function normalizeRuntimeCapabilityProvenanceSignatureState(
  value: unknown,
): RuntimeCapabilityProvenance['signatureState'] | null {
  return typeof value === 'string' && [
    'verified',
    'valid-signature',
    'invalid-signature',
    'unknown-key',
    'hash-only',
    'self-reported',
    'unsigned',
    'mismatch',
    'unknown',
  ].includes(value)
    ? value as RuntimeCapabilityProvenance['signatureState']
    : null
}

function normalizeRuntimeCapabilityTrustLevel(
  value: unknown,
): RuntimeCapabilityProvenance['trustLevel'] | null {
  return typeof value === 'string' && [
    'builtin',
    'official',
    'local',
    'workspace',
    'community',
    'imported',
    'external',
    'untrusted',
    'unknown',
  ].includes(value)
    ? value as RuntimeCapabilityProvenance['trustLevel']
    : null
}

function normalizeRuntimeTaintSource(value: unknown): RuntimeTaintRef['source'] | null {
  return typeof value === 'string' && [
    'browser',
    'mcp',
    'clipboard',
    'document',
    'download',
    'extension',
    'external',
    'unknown',
  ].includes(value)
    ? value as RuntimeTaintRef['source']
    : null
}

function normalizeRuntimeTaintTrust(value: unknown): RuntimeTaintRef['trust'] | null {
  return typeof value === 'string' && [
    'trusted',
    'workspace',
    'user',
    'external',
    'untrusted',
  ].includes(value)
    ? value as RuntimeTaintRef['trust']
    : null
}

function normalizeRuntimeTaintFlows(value: unknown): RuntimeTaintRef['allowedFlows'] | undefined {
  if (!Array.isArray(value)) return undefined
  const flows = uniqueStrings(value.map((item) => typeof item === 'string' ? item : null))
    .filter((item): item is NonNullable<RuntimeTaintRef['allowedFlows']>[number] => [
      'summary',
      'evidence',
      'artifact',
      'tool_args',
      'path',
      'plugin_enable',
      'control',
    ].includes(item))
    .slice(0, 12)
  return flows.length > 0 ? flows : undefined
}

function normalizeRuntimeCapabilityAuditState(value: unknown): RuntimeCapabilityAuditState | null {
  return typeof value === 'string' && [
    'ready',
    'disabled',
    'unmounted',
    'not_inspected',
    'inspection_failed',
    'unsupported',
    'unresolved',
  ].includes(value)
    ? value as RuntimeCapabilityAuditState
    : null
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function normalizeSafeToken(value: unknown): string | undefined {
  const normalized = normalizeString(value)
  if (!normalized) return undefined
  return normalized.replace(/[^a-zA-Z0-9_.:@-]+/g, '-').slice(0, 160)
}

function normalizeManifestRef(value: unknown): string | undefined {
  const normalized = normalizeString(value)
  if (!normalized || !/^manifest-[a-z0-9-]+:[a-f0-9]{8,64}$/i.test(normalized)) {
    return undefined
  }
  return normalized
}

function normalizeSafeRef(value: unknown, prefix: 'signature' | 'key' | 'issuer'): string | undefined {
  const normalized = normalizeString(value)
  if (!normalized) return undefined
  if (new RegExp(`^${prefix}:[a-zA-Z0-9_.:-]{1,120}$`).test(normalized)) return normalized
  if (new RegExp(`^${prefix}-[a-zA-Z0-9_-]+:[0-9a-f]{8,64}$`).test(normalized)) return normalized
  return undefined
}

function normalizeVerifierRef(value: unknown): string | undefined {
  const normalized = normalizeString(value)
  return normalized && /^verifier:[0-9a-f]{16}$/.test(normalized)
    ? normalized
    : undefined
}

function normalizeIsoLikeString(value: unknown): string | undefined {
  const normalized = normalizeString(value)
  if (!normalized) return undefined
  const time = Date.parse(normalized)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = normalizeString(value)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function safeIdPart(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_.:-]+/g, '-').slice(0, 160) || 'unknown'
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}

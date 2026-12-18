// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  RUNTIME_CAPABILITY_METADATA_COVERAGE_ENFORCEMENT_VERSION,
} from '@shared/runtime/runtimeCapabilityMetadataCoverage'
import type {
  RuntimeCapabilityMetadataCoverageEnforcementPolicy,
  RuntimeCapabilityMetadataCoverageEnforcementResult,
  RuntimeCapabilityMetadataCoverageItem,
  RuntimeCapabilityMetadataCoverageSummary,
} from '@shared/runtime/runtimeCapabilityMetadataCoverage'
import {
  classifyRuntimeCapabilityActionKind,
} from '@shared/tools/runtimeCapabilityActionClassifier'
import {
  hasRuntimeCapabilityActionKindDeclaration,
  readRuntimeCapabilityActionKindDeclaration,
} from '@shared/runtime/capabilities/runtimeCapabilityActionKind'

export function summarizeRuntimeCapabilityMetadataCoverage(
  entries: readonly RuntimeCapabilityEntry[],
): RuntimeCapabilityMetadataCoverageSummary {
  const items = entries.map((entry): RuntimeCapabilityMetadataCoverageItem => {
    const declaredActionKind = readRuntimeCapabilityActionKindDeclaration(entry)
    const hasDeclaration = hasRuntimeCapabilityActionKindDeclaration(entry)
    const actionKind = classifyRuntimeCapabilityActionKind(entry)
    const status = declaredActionKind
      ? 'declared'
      : hasDeclaration
        ? 'invalid_declaration'
        : 'legacy_fallback'
    return {
      capabilityId: entry.id,
      capabilityName: entry.name,
      capabilityKind: entry.kind,
      risk: entry.risk,
      status,
      actionKind,
      ...(entry.destructive === true ? { destructive: true } : {}),
    }
  })
  return {
    total: items.length,
    declaredActionKind: items.filter((item) => item.status === 'declared').length,
    legacyFallback: items.filter((item) => item.status === 'legacy_fallback').length,
    invalidActionKindDeclaration: items.filter((item) => item.status === 'invalid_declaration').length,
    highRiskLegacyFallback: items.filter((item) => item.status === 'legacy_fallback' && item.risk === 'high').length,
    items,
  }
}

export function evaluateRuntimeCapabilityMetadataCoverageEnforcement(
  summary: RuntimeCapabilityMetadataCoverageSummary,
  policy: RuntimeCapabilityMetadataCoverageEnforcementPolicy,
): RuntimeCapabilityMetadataCoverageEnforcementResult {
  const normalizedPolicy = normalizeCoverageEnforcementPolicy(policy)
  const coverageRef = createCoverageRef(summary)
  const invalidItems = summary.items.filter((item) => item.status === 'invalid_declaration')
  const legacyItems = summary.items.filter((item) => item.status === 'legacy_fallback')
  const highRiskLegacyItems = legacyItems.filter((item) => item.risk === 'high')
  const reasonCode: RuntimeCapabilityMetadataCoverageEnforcementResult['reasonCode'] = !normalizedPolicy.allowInvalidActionKindDeclaration && invalidItems.length > 0
    ? 'invalid_action_kind_declaration'
    : highRiskLegacyItems.length > normalizedPolicy.maxHighRiskLegacyFallback
      ? 'high_risk_legacy_fallback_exceeded'
      : legacyItems.length > normalizedPolicy.maxLegacyFallback
        ? 'legacy_fallback_exceeded'
        : 'coverage_within_policy'
  const violations = reasonCode === 'invalid_action_kind_declaration'
    ? invalidItems
    : reasonCode === 'high_risk_legacy_fallback_exceeded'
      ? highRiskLegacyItems
      : reasonCode === 'legacy_fallback_exceeded'
        ? legacyItems
        : []
  const policyRef = normalizedPolicy.policyRef || createPolicyRef(normalizedPolicy)
  const status: RuntimeCapabilityMetadataCoverageEnforcementResult['status'] = reasonCode === 'coverage_within_policy' ? 'passed' : 'failed'
  const baseResult = {
    schemaVersion: RUNTIME_CAPABILITY_METADATA_COVERAGE_ENFORCEMENT_VERSION,
    policyRef,
    coverageRef,
    scope: normalizedPolicy.scope,
    status,
    reasonCode,
    total: summary.total,
    declaredActionKind: summary.declaredActionKind,
    legacyFallback: summary.legacyFallback,
    invalidActionKindDeclaration: summary.invalidActionKindDeclaration,
    highRiskLegacyFallback: summary.highRiskLegacyFallback,
    maxLegacyFallback: normalizedPolicy.maxLegacyFallback,
    maxHighRiskLegacyFallback: normalizedPolicy.maxHighRiskLegacyFallback,
    allowInvalidActionKindDeclaration: normalizedPolicy.allowInvalidActionKindDeclaration,
    violations,
  }
  return {
    ...baseResult,
    enforcementRef: `runtime-capability-metadata-coverage-enforcement-fnv1a64:${stableHash64(stableStringify(baseResult))}`,
  }
}

function normalizeCoverageEnforcementPolicy(
  policy: RuntimeCapabilityMetadataCoverageEnforcementPolicy,
): Required<RuntimeCapabilityMetadataCoverageEnforcementPolicy> {
  const scope = policy.scope.trim() || 'runtime-capability-metadata:unspecified-scope'
  const maxLegacyFallback = normalizeNonNegativeInteger(policy.maxLegacyFallback, 0)
  const maxHighRiskLegacyFallback = normalizeNonNegativeInteger(policy.maxHighRiskLegacyFallback, 0)
  const allowInvalidActionKindDeclaration = policy.allowInvalidActionKindDeclaration === true
  return {
    scope,
    policyRef: policy.policyRef?.trim() || '',
    maxLegacyFallback,
    maxHighRiskLegacyFallback,
    allowInvalidActionKindDeclaration,
  }
}

function normalizeNonNegativeInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

function createPolicyRef(policy: Required<RuntimeCapabilityMetadataCoverageEnforcementPolicy>): string {
  return `runtime-capability-metadata-coverage-policy-fnv1a64:${stableHash64(stableStringify({
    scope: policy.scope,
    maxLegacyFallback: policy.maxLegacyFallback,
    maxHighRiskLegacyFallback: policy.maxHighRiskLegacyFallback,
    allowInvalidActionKindDeclaration: policy.allowInvalidActionKindDeclaration,
  }))}`
}

function createCoverageRef(summary: RuntimeCapabilityMetadataCoverageSummary): string {
  return `runtime-capability-metadata-coverage-fnv1a64:${stableHash64(stableStringify({
    total: summary.total,
    declaredActionKind: summary.declaredActionKind,
    legacyFallback: summary.legacyFallback,
    invalidActionKindDeclaration: summary.invalidActionKindDeclaration,
    highRiskLegacyFallback: summary.highRiskLegacyFallback,
    items: summary.items.map((item) => ({
      capabilityId: item.capabilityId,
      capabilityName: item.capabilityName,
      capabilityKind: item.capabilityKind,
      risk: item.risk,
      status: item.status,
      actionKind: item.actionKind,
      ...(item.destructive === true ? { destructive: true } : {}),
    })),
  }))}`
}

function stableStringify(value: unknown): string {
  return JSON.stringify(toStableJson(value))
}

function toStableJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'undefined') {
    return { $undefined: true }
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStableJson(item, seen))
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return { $cycle: true }
    }
    seen.add(value)
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort(compareCodeUnit)) {
      result[key] = toStableJson(record[key], seen)
    }
    seen.delete(value)
    return result
  }
  return String(value)
}

function stableHash(value: string, seed: number): string {
  let hash = seed >>> 0
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function stableHash64(value: string): string {
  return `${stableHash(value, 0x811c9dc5)}${stableHash(value, 0xcbf29ce4)}`
}

function compareCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityActionKind, RuntimeCapabilityKind, RuntimeCapabilityRisk } from './runtimeCapability'

export interface RuntimeCapabilityMetadataCoverageItem {
  capabilityId: string
  capabilityName: string
  capabilityKind: RuntimeCapabilityKind
  risk: RuntimeCapabilityRisk
  status: 'declared' | 'legacy_fallback' | 'invalid_declaration'
  actionKind: RuntimeCapabilityActionKind
  destructive?: boolean
}

export interface RuntimeCapabilityMetadataCoverageSummary {
  total: number
  declaredActionKind: number
  legacyFallback: number
  invalidActionKindDeclaration: number
  highRiskLegacyFallback: number
  items: RuntimeCapabilityMetadataCoverageItem[]
}

export const RUNTIME_CAPABILITY_METADATA_COVERAGE_ENFORCEMENT_VERSION = '2026-06-07.runtime-capability-metadata-coverage-enforcement.v0' as const

export interface RuntimeCapabilityMetadataCoverageEnforcementPolicy {
  scope: string
  policyRef?: string
  maxLegacyFallback?: number
  maxHighRiskLegacyFallback?: number
  allowInvalidActionKindDeclaration?: boolean
}

export interface RuntimeCapabilityMetadataCoverageEnforcementResult {
  schemaVersion: typeof RUNTIME_CAPABILITY_METADATA_COVERAGE_ENFORCEMENT_VERSION
  policyRef: string
  coverageRef: string
  enforcementRef: string
  scope: string
  status: 'passed' | 'failed'
  reasonCode:
    | 'coverage_within_policy'
    | 'invalid_action_kind_declaration'
    | 'high_risk_legacy_fallback_exceeded'
    | 'legacy_fallback_exceeded'
  total: number
  declaredActionKind: number
  legacyFallback: number
  invalidActionKindDeclaration: number
  highRiskLegacyFallback: number
  maxLegacyFallback: number
  maxHighRiskLegacyFallback: number
  allowInvalidActionKindDeclaration: boolean
  violations: RuntimeCapabilityMetadataCoverageItem[]
}

// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry, RuntimeCapabilityProvenance, RuntimeCapabilityProvenanceSignatureState, RuntimeCapabilitySourceRef, RuntimeCapabilityTrustLevel } from '../runtimeCapability'

export const RUNTIME_CAPABILITY_AUTHENTICITY_POLICY_VERSION = '2026-06-02.runtime-capability-authenticity.v1' as const

export type RuntimeCapabilityAuthenticityStatus =
  | 'verified'
  | 'evidence_only'
  | 'needs_user'
  | 'blocked'

export type RuntimeCapabilityAuthenticityAuthority =
  | 'verified-authority'
  | 'signature-evidence'
  | 'hash-evidence'
  | 'self-reported-evidence'
  | 'unsigned-evidence'
  | 'unknown'
  | 'rejected'

export type RuntimeCapabilityAuthenticityExecution =
  | 'allow'
  | 'needs_user'
  | 'deny'

export interface RuntimeCapabilityAuthenticityDecision {
  schemaVersion: typeof RUNTIME_CAPABILITY_AUTHENTICITY_POLICY_VERSION
  status: RuntimeCapabilityAuthenticityStatus
  authority: RuntimeCapabilityAuthenticityAuthority
  execution: RuntimeCapabilityAuthenticityExecution
  signatureState: RuntimeCapabilityProvenanceSignatureState
  trustLevel: RuntimeCapabilityTrustLevel
  manifestRef?: string
  manifestHashRef?: string
  signatureRef?: string
  keyRef?: string
  issuerRef?: string
  verifiedAt?: string
  verifierRef?: string
  reason: string
}

export type RuntimeCapabilityAuthenticityInput = Pick<
  Partial<RuntimeCapabilityEntry>,
  'kind' | 'provenance'
> & {
  sourceRef?: Partial<RuntimeCapabilitySourceRef> | null
}

export function evaluateRuntimeCapabilityAuthenticity(
  input: RuntimeCapabilityAuthenticityInput,
): RuntimeCapabilityAuthenticityDecision {
  const provenance = normalizeRuntimeCapabilityProvenance(input.provenance)
  if (!provenance) {
    if (input.kind === 'builtin.tool' || input.sourceRef?.kind === 'builtin') {
      return createAuthenticityDecision({
        status: 'verified',
        authority: 'verified-authority',
        execution: 'allow',
        signatureState: 'verified',
        trustLevel: 'builtin',
        reason: 'Built-in capability is trusted by the runtime registry.',
      })
    }
    return createAuthenticityDecision({
      status: 'blocked',
      authority: 'unknown',
      execution: 'deny',
      signatureState: 'unknown',
      trustLevel: 'unknown',
      reason: 'Runtime capability authenticity is unavailable in the main-authored registry.',
    })
  }

  if (provenance.signatureState === 'invalid-signature' || provenance.signatureState === 'mismatch') {
    return createAuthenticityDecision({
      status: 'blocked',
      authority: 'rejected',
      execution: 'deny',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: provenance.signatureState === 'invalid-signature'
        ? 'Runtime capability manifest signature failed main-side verifier validation.'
        : 'Runtime capability provenance signature mismatch blocks execution.',
    })
  }

  if (provenance.signatureState === 'unknown-key') {
    return createAuthenticityDecision({
      status: 'blocked',
      authority: 'unknown',
      execution: 'deny',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Runtime capability manifest signature key is unknown to the main-side verifier.',
    })
  }

  if (provenance.trustLevel === 'untrusted') {
    return createAuthenticityDecision({
      status: 'blocked',
      authority: 'rejected',
      execution: 'deny',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Runtime capability provenance is explicitly untrusted.',
    })
  }

  if (provenance.signatureState === 'unknown' || provenance.trustLevel === 'unknown') {
    return createAuthenticityDecision({
      status: 'blocked',
      authority: 'unknown',
      execution: 'deny',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Runtime capability authenticity is unknown and must fail closed.',
    })
  }

  if (provenance.signatureState === 'verified') {
    if (!hasMainVerifierProof(input, provenance)) {
      return createAuthenticityDecision({
        status: 'blocked',
        authority: 'unknown',
        execution: 'deny',
        signatureState: provenance.signatureState,
        trustLevel: provenance.trustLevel,
        manifestRef: provenance.manifestRef,
        manifestHashRef: provenance.manifestHashRef,
        signatureRef: provenance.signatureRef,
        keyRef: provenance.keyRef,
        issuerRef: provenance.issuerRef,
        verifiedAt: provenance.verifiedAt,
        verifierRef: provenance.verifierRef,
        reason: 'Runtime capability verified state lacks a main-side verifier proof.',
      })
    }
    return createAuthenticityDecision({
      status: 'verified',
      authority: 'verified-authority',
      execution: 'allow',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Runtime capability provenance is verified by the main-side crypto verifier.',
    })
  }

  if (provenance.signatureState === 'valid-signature') {
    return createAuthenticityDecision({
      status: 'evidence_only',
      authority: 'signature-evidence',
      execution: 'needs_user',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Valid manifest signature metadata is evidence until the main-side crypto verifier proves the manifest binding.',
    })
  }

  if (provenance.signatureState === 'hash-only') {
    return createAuthenticityDecision({
      status: 'evidence_only',
      authority: 'hash-evidence',
      execution: 'needs_user',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Hash-only provenance is evidence, not verified authority.',
    })
  }

  if (provenance.signatureState === 'self-reported') {
    return createAuthenticityDecision({
      status: 'evidence_only',
      authority: 'self-reported-evidence',
      execution: 'needs_user',
      signatureState: provenance.signatureState,
      trustLevel: provenance.trustLevel,
      manifestRef: provenance.manifestRef,
      manifestHashRef: provenance.manifestHashRef,
      signatureRef: provenance.signatureRef,
      keyRef: provenance.keyRef,
      issuerRef: provenance.issuerRef,
      verifiedAt: provenance.verifiedAt,
      verifierRef: provenance.verifierRef,
      reason: 'Self-reported provenance is evidence, not verified authority.',
    })
  }

  return createAuthenticityDecision({
    status: 'needs_user',
    authority: 'unsigned-evidence',
    execution: 'needs_user',
    signatureState: provenance.signatureState,
    trustLevel: provenance.trustLevel,
    manifestRef: provenance.manifestRef,
    manifestHashRef: provenance.manifestHashRef,
    signatureRef: provenance.signatureRef,
    keyRef: provenance.keyRef,
    issuerRef: provenance.issuerRef,
    verifiedAt: provenance.verifiedAt,
    verifierRef: provenance.verifierRef,
    reason: 'Unsigned provenance requires a main-authored user decision before execution.',
  })
}

export function runtimeCapabilityAuthenticityBlocksExecution(
  decision: Pick<RuntimeCapabilityAuthenticityDecision, 'execution'>,
): boolean {
  return decision.execution === 'deny'
}

function createAuthenticityDecision(input: Omit<RuntimeCapabilityAuthenticityDecision, 'schemaVersion'>): RuntimeCapabilityAuthenticityDecision {
  return withoutUndefined({
    schemaVersion: RUNTIME_CAPABILITY_AUTHENTICITY_POLICY_VERSION,
    ...input,
  })
}

function normalizeRuntimeCapabilityProvenance(
  value: RuntimeCapabilityProvenance | null | undefined,
): RuntimeCapabilityProvenance | undefined {
  if (!value || typeof value !== 'object') return undefined
  const source = normalizeRuntimeCapabilityProvenanceSource(value.source)
  const signatureState = normalizeRuntimeCapabilityProvenanceSignatureState(value.signatureState)
  const trustLevel = normalizeRuntimeCapabilityTrustLevel(value.trustLevel)
  if (!source || !signatureState || !trustLevel) return undefined
  return withoutUndefined({
    source,
    revision: normalizeString(value.revision),
    signatureState,
    trustLevel,
    manifestRef: normalizeManifestRef(value.manifestRef),
    manifestHashRef: normalizeManifestRef(value.manifestHashRef),
    signatureRef: normalizeSafeRef(value.signatureRef, 'signature'),
    keyRef: normalizeSafeRef(value.keyRef, 'key'),
    issuerRef: normalizeSafeRef(value.issuerRef, 'issuer'),
    verifiedAt: normalizeIsoString(value.verifiedAt),
    verifierRef: normalizeVerifierRef(value.verifierRef),
    sourceId: normalizeString(value.sourceId),
    discoveredAt: normalizeString(value.discoveredAt),
  })
}

function normalizeRuntimeCapabilityProvenanceSource(value: unknown): RuntimeCapabilityProvenance['source'] | undefined {
  return value === 'builtin'
    || value === 'tool-preset'
    || value === 'mcp-runtime'
    || value === 'mcp-inspection'
    || value === 'mcp-hint'
    || value === 'extension-manifest'
    || value === 'unknown'
    ? value
    : undefined
}

function normalizeRuntimeCapabilityProvenanceSignatureState(
  value: unknown,
): RuntimeCapabilityProvenanceSignatureState | undefined {
  return value === 'verified'
    || value === 'valid-signature'
    || value === 'invalid-signature'
    || value === 'unknown-key'
    || value === 'hash-only'
    || value === 'self-reported'
    || value === 'unsigned'
    || value === 'mismatch'
    || value === 'unknown'
    ? value
    : undefined
}

function normalizeRuntimeCapabilityTrustLevel(value: unknown): RuntimeCapabilityTrustLevel | undefined {
  return value === 'builtin'
    || value === 'official'
    || value === 'local'
    || value === 'workspace'
    || value === 'community'
    || value === 'imported'
    || value === 'external'
    || value === 'untrusted'
    || value === 'unknown'
    ? value
    : undefined
}

function normalizeManifestRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^manifest-[a-zA-Z0-9_-]+:[0-9a-f]{8,64}$/.test(value)
    ? value
    : undefined
}

function normalizeSafeRef(value: unknown, prefix: 'signature' | 'key' | 'issuer'): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  if (!normalized) return undefined
  if (new RegExp(`^${prefix}:[a-zA-Z0-9_.:-]{1,120}$`).test(normalized)) return normalized
  if (new RegExp(`^${prefix}-[a-zA-Z0-9_-]+:[0-9a-f]{8,64}$`).test(normalized)) return normalized
  return undefined
}

function normalizeVerifierRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^verifier:[0-9a-f]{16}$/.test(value)
    ? value
    : undefined
}

function normalizeIsoString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function hasMainVerifierProof(
  input: RuntimeCapabilityAuthenticityInput,
  provenance: RuntimeCapabilityProvenance,
): boolean {
  if (input.kind === 'builtin.tool' || input.sourceRef?.kind === 'builtin' || provenance.source === 'builtin') {
    return true
  }
  return Boolean(
    provenance.verifiedAt
    && provenance.verifierRef
    && (provenance.keyRef || provenance.issuerRef || provenance.signatureRef),
  )
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim()
    : undefined
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}

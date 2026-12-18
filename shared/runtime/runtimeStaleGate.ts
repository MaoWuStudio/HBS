// SPDX-License-Identifier: MPL-2.0
export type RuntimeStaleGateVerdict = 'current' | 'stale' | 'interrupted'

export interface RuntimeObjectFingerprint {
  ref: string
  revision?: string | null
  fingerprint?: string | null
  locator?: string | null
  exists?: boolean | null
}

export interface RuntimeStaleGateMismatch {
  ref: string
  reason:
    | 'missing_observation'
    | 'object_not_found'
    | 'revision_mismatch'
    | 'fingerprint_mismatch'
    | 'locator_mismatch'
  expected?: string | null
  current?: string | null
}

export interface RuntimeStaleGateResult {
  verdict: RuntimeStaleGateVerdict
  mismatches: RuntimeStaleGateMismatch[]
  staleRefs: string[]
  interruptedRefs: string[]
}

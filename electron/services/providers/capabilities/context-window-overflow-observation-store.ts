// SPDX-License-Identifier: MPL-2.0
import type {
  ContextWindowCapabilityIdentity,
  ProviderContextWindowOverflowEvidence,
} from '@shared/providers/modelCapabilities'

const OBSERVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OBSERVATIONS = 2_048

export interface ContextWindowOverflowObservation {
  maximumTokens: number
  limitKind: ProviderContextWindowOverflowEvidence['limitKind']
  observedAt: number
  expiresAt: number
}

const observations = new Map<string, ContextWindowOverflowObservation>()

function observationKey(identity: ContextWindowCapabilityIdentity) {
  return [
    identity.provider,
    identity.backendType,
    identity.productRoute,
    identity.endpointFingerprint,
    identity.model,
    identity.modelVersion,
  ].join('\0')
}

function validMaximumTokens(value: unknown) {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 1
    ? value
    : undefined
}

function pruneExpired(now: number) {
  for (const [key, observation] of observations) {
    if (observation.expiresAt <= now) observations.delete(key)
  }
}

/**
 * Records only a Provider-declared maximum from a real overflow. Repeated
 * observations are monotonic: a later request can tighten this bound but can
 * never raise it.
 */
export function rememberContextWindowOverflowObservation(
  identity: ContextWindowCapabilityIdentity,
  evidence: ProviderContextWindowOverflowEvidence,
  now = Date.now(),
) {
  const maximumTokens = validMaximumTokens(evidence.maximumTokens)
  if (!maximumTokens || !Number.isFinite(now) || now < 0) return
  if (evidence.requestedTokens !== undefined && evidence.requestedTokens <= maximumTokens) return
  pruneExpired(now)

  const key = observationKey(identity)
  const existing = observations.get(key)
  if (!existing && observations.size >= MAX_OBSERVATIONS) {
    const oldestKey = [...observations.entries()]
      .sort((left, right) => left[1].observedAt - right[1].observedAt)[0]?.[0]
    if (oldestKey) observations.delete(oldestKey)
  }
  const nextMaximum = existing
    ? Math.min(existing.maximumTokens, maximumTokens)
    : maximumTokens
  const nextLimitKind = existing && existing.maximumTokens <= maximumTokens
    ? existing.limitKind
    : evidence.limitKind
  observations.set(key, {
    maximumTokens: nextMaximum,
    limitKind: nextLimitKind,
    observedAt: now,
    expiresAt: now + OBSERVATION_TTL_MS,
  })
}

export function resolveContextWindowOverflowObservation(
  identity: ContextWindowCapabilityIdentity | undefined,
  now = Date.now(),
): ContextWindowOverflowObservation | undefined {
  if (!identity || !Number.isFinite(now) || now < 0) return undefined
  const key = observationKey(identity)
  const observation = observations.get(key)
  if (!observation) return undefined
  if (observation.expiresAt <= now) {
    observations.delete(key)
    return undefined
  }
  return { ...observation }
}

export function removeContextWindowOverflowObservation(identity: ContextWindowCapabilityIdentity | undefined) {
  if (identity) observations.delete(observationKey(identity))
}

export function clearContextWindowOverflowObservationsForTest() {
  observations.clear()
}

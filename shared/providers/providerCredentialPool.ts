// SPDX-License-Identifier: MPL-2.0
import type { ProviderApiKeyRotationMode, ProviderCredentialPoolSettings } from '../contracts/providerConfig'

export interface CredentialCandidate {
  id: string
  enabled: boolean
  available: boolean
  /** A current upstream quota window, not a locally invented credential cooldown. */
  retryAt?: number
  /** Only current, applicable upstream observations may influence allocation. */
  remaining?: { kind: 'percent'; value: number } | { kind: 'balance'; value: number; currency: string }
}

export interface CredentialSelection {
  credentialId?: string
  reason: 'fixed' | 'sticky' | 'preferred' | 'round_robin' | 'low_quota' | 'all_low' | 'unavailable'
  retryAt?: number
}

export function normalizeCredentialPoolSettings(value: unknown): ProviderCredentialPoolSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('provider_credential_pool_invalid')
  const raw = value as Record<string, unknown>
  const result: ProviderCredentialPoolSettings = {}
  if (raw.lowQuotaAvoidance !== undefined) {
    if (typeof raw.lowQuotaAvoidance !== 'boolean') throw new Error('provider_credential_pool_avoidance_invalid')
    result.lowQuotaAvoidance = raw.lowQuotaAvoidance
  }
  if (raw.thresholdPercent !== undefined) {
    if (typeof raw.thresholdPercent !== 'number' || !Number.isFinite(raw.thresholdPercent) || raw.thresholdPercent < 0 || raw.thresholdPercent > 100) throw new Error('provider_credential_pool_threshold_invalid')
    result.thresholdPercent = raw.thresholdPercent
  }
  if (raw.balanceThresholds !== undefined) {
    if (!raw.balanceThresholds || typeof raw.balanceThresholds !== 'object' || Array.isArray(raw.balanceThresholds)) throw new Error('provider_credential_pool_balances_invalid')
    result.balanceThresholds = Object.fromEntries(Object.entries(raw.balanceThresholds).map(([currency, amount]) => {
      if (!currency.trim() || typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) throw new Error('provider_credential_pool_balance_invalid')
      return [currency, amount]
    }))
  }
  return result
}

export function isCredentialLow(candidate: CredentialCandidate, settings: ProviderCredentialPoolSettings = {}): boolean {
  if (settings.lowQuotaAvoidance === false || !candidate.remaining) return false
  const threshold = candidate.remaining.kind === 'percent' ? settings.thresholdPercent ?? 5 : settings.balanceThresholds?.[candidate.remaining.currency]
  return threshold !== undefined && candidate.remaining.value < threshold
}

/** Pure allocation policy. The Host owns observations, session bindings and request boundaries. */
export function selectPoolCredential(input: {
  candidates: readonly CredentialCandidate[]
  mode: ProviderApiKeyRotationMode
  preferredId?: string
  previousId?: string
  lastAllocatedId?: string
  settings?: ProviderCredentialPoolSettings
}): CredentialSelection {
  const { candidates, mode, preferredId, previousId, settings } = input
  const usable = candidates.filter(candidate => candidate.enabled && candidate.available)
  const unavailable = (items: readonly CredentialCandidate[]): CredentialSelection => {
    const deadlines = items.filter(candidate => candidate.enabled && candidate.retryAt !== undefined).map(candidate => candidate.retryAt!)
    return { reason: 'unavailable', ...(deadlines.length ? { retryAt: Math.min(...deadlines) } : {}) }
  }
  if (mode === 'manual') {
    const fixed = preferredId === undefined ? usable[0] : candidates.find(candidate => candidate.id === preferredId)
    return fixed?.enabled && fixed.available ? { credentialId: fixed.id, reason: 'fixed' } : unavailable(fixed ? [fixed] : [])
  }
  if (!usable.length) return unavailable(candidates)
  const ordinary = usable.filter(candidate => !isCredentialLow(candidate, settings))
  const previous = ordinary.find(candidate => candidate.id === previousId)
  if (previous) return { credentialId: previous.id, reason: 'sticky' }
  if (!ordinary.length) {
    // All remaining candidates have comparable known low readings; otherwise keep policy order.
    const first = usable[0].remaining
    const comparable = first && usable.every(candidate => candidate.remaining?.kind === first.kind
      && (first.kind === 'percent' || (candidate.remaining?.kind === 'balance' && candidate.remaining.currency === first.currency)))
    const selected = comparable ? usable.reduce((best, candidate) => candidate.remaining!.value > best.remaining!.value ? candidate : best) : usable[0]
    return { credentialId: selected.id, reason: 'all_low' }
  }
  let selected: CredentialCandidate
  if (mode === 'failover') selected = ordinary[0]
  else {
    const after = candidates.findIndex(candidate => candidate.id === (previousId ?? input.lastAllocatedId))
    const rotated = [...candidates.slice(after + 1), ...candidates.slice(0, after + 1)]
    selected = rotated.find(candidate => ordinary.some(item => item.id === candidate.id)) ?? ordinary[0]
  }
  return { credentialId: selected.id, reason: previousId && usable.some(candidate => candidate.id === previousId && isCredentialLow(candidate, settings)) ? 'low_quota' : mode === 'round_robin' ? 'round_robin' : 'preferred' }
}

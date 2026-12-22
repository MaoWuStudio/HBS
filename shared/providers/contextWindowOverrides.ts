// SPDX-License-Identifier: MPL-2.0
import { deriveContextWindowCapacity, EFFECTIVE_CONTEXT_WINDOW_RATIO, type DerivedContextWindowCapacity, type CanonicalContextWindowSource } from './modelCapabilities'

/** Numeric entries retain the previously saved effective-capacity semantics. */
export type ContextWindowOverride = number | { mode: 'maximum' } | { mode: 'custom'; tokens: number }
export type EndpointScopedContextWindowOverrides = Record<string, Record<string, ContextWindowOverride>>

/** Provider defaults survive user selection so returning to default is lossless. */
export interface ModelContextWindowOptions {
  defaultTokens?: number
  defaultEffectiveTokens?: number
  maximumTokens?: number
  defaultAutoCompactTriggerTokens?: number
  /** Standard input price boundary for the official route, used only without a user selection. */
  longContextThresholdTokens?: number
  defaultSource?: CanonicalContextWindowSource
  selection?: ContextWindowOverride
}

/** Shared quick choices; callers supply the capacity relevant to their setting. */
export function contextWindowPresets(maximumTokens: number | undefined): number[] {
  return [500_000, 1_000_000].filter(tokens => maximumTokens !== undefined && tokens <= maximumTokens)
}

export function parseContextWindowOverride(value: unknown): ContextWindowOverride | undefined {
  if (typeof value === 'number' || typeof value === 'string') return normalizeContextWindowTokens(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  if (entry.mode === 'maximum' && Object.keys(entry).every(key => key === 'mode')) return { mode: 'maximum' }
  const tokens = normalizeContextWindowTokens(entry.tokens)
  return entry.mode === 'custom' && tokens && Object.keys(entry).every(key => key === 'mode' || key === 'tokens')
    ? { mode: 'custom', tokens } : undefined
}

/** Same capacity calculation is used by discovery, dispatch and the settings preview. */
export function resolveModelContextWindow(options: ModelContextWindowOptions): DerivedContextWindowCapacity | undefined {
  const { selection, defaultTokens, defaultEffectiveTokens, maximumTokens } = options
  if (typeof selection === 'number') return deriveContextWindowCapacity({ effectiveTokens: selection })
  if (selection?.mode === 'maximum' && maximumTokens === undefined) return undefined
  const requested = selection?.mode === 'maximum' ? maximumTokens : selection?.tokens ?? options.longContextThresholdTokens
  if (requested !== undefined) {
    const baseTokens = maximumTokens === undefined ? requested : Math.min(requested, maximumTokens)
    // Scaling an already rounded 1,048,576-token window can lose another token at 200K.
    const standard = selection === undefined && deriveContextWindowCapacity({ baseTokens: defaultTokens })
    if (standard && (!defaultEffectiveTokens || defaultEffectiveTokens === standard.effectiveTokens)
      && (!options.defaultAutoCompactTriggerTokens || options.defaultAutoCompactTriggerTokens === standard.autoCompactTriggerTokens)) {
      return deriveContextWindowCapacity({ baseTokens })
    }
    const ratio = defaultTokens && defaultEffectiveTokens ? Math.min(1, defaultEffectiveTokens / defaultTokens) : EFFECTIVE_CONTEXT_WINDOW_RATIO
    const capacity = deriveContextWindowCapacity({ baseTokens, effectiveTokens: Math.max(1, Math.floor(baseTokens * ratio)) })!
    if (defaultTokens && options.defaultAutoCompactTriggerTokens) capacity.autoCompactTriggerTokens = Math.min(capacity.effectiveTokens, Math.floor(baseTokens * options.defaultAutoCompactTriggerTokens / defaultTokens))
    capacity.autoCompactTriggerTokens = Math.max(1, capacity.autoCompactTriggerTokens)
    return capacity
  }
  const capacity = deriveContextWindowCapacity({ baseTokens: defaultTokens, effectiveTokens: defaultEffectiveTokens })
  if (capacity && options.defaultAutoCompactTriggerTokens) capacity.autoCompactTriggerTokens = Math.min(capacity.effectiveTokens, options.defaultAutoCompactTriggerTokens)
  return capacity
}

const ENDPOINT_FINGERPRINT_PATTERN = /^ep_[0-9a-f]{16}$/
const MAX_MODEL_KEY_LENGTH = 512
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeModelKey(value: string) {
  return value.length > 0
    && value.length <= MAX_MODEL_KEY_LENGTH
    && !value.includes('\0')
    && !UNSAFE_RECORD_KEYS.has(value)
}

function normalizeContextWindowTokens(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined
  const rounded = Math.round(numeric)
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : undefined
}

/**
 * Normalizes the renderer-to-Main configuration boundary. An override is only
 * meaningful when both its endpoint fingerprint and exact model key survive
 * validation; legacy provider-wide maps are deliberately not accepted here.
 */
export function normalizeEndpointScopedContextWindowOverrides(
  value: unknown,
): EndpointScopedContextWindowOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}

  const normalized: EndpointScopedContextWindowOverrides = Object.create(null)
  for (const endpointFingerprint in value) {
    if (!Object.hasOwn(value, endpointFingerprint)) continue
    if (!ENDPOINT_FINGERPRINT_PATTERN.test(endpointFingerprint)) continue
    const rawModels = (value as Record<string, unknown>)[endpointFingerprint]
    if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) continue

    const models: Record<string, ContextWindowOverride> = Object.create(null)
    let normalizedModelCount = 0
    for (const rawModelKey in rawModels) {
      if (!Object.hasOwn(rawModels, rawModelKey)) continue
      const modelKey = rawModelKey.trim()
      if (!isSafeModelKey(modelKey)) continue
      const raw = (rawModels as Record<string, unknown>)[rawModelKey]
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const selection = raw as Record<string, unknown>
        if (!['maximum', 'custom'].includes(String(selection.mode))
          || Object.keys(selection).some(key => key !== 'mode' && !(selection.mode === 'custom' && key === 'tokens'))) {
          continue
        }
      }
      const tokens = parseContextWindowOverride(raw)
      if (tokens !== undefined) {
        if (!Object.hasOwn(models, modelKey)) normalizedModelCount += 1
        models[modelKey] = tokens
      }
    }
    if (normalizedModelCount > 0) {
      normalized[endpointFingerprint] = models
    }
  }
  return normalized
}

export function setEndpointScopedContextWindowOverride(input: {
  overrides: EndpointScopedContextWindowOverrides
  endpointFingerprint: string
  modelKey: string
  tokens: ContextWindowOverride | undefined
}): EndpointScopedContextWindowOverrides {
  const normalized = normalizeEndpointScopedContextWindowOverrides(input.overrides)
  if (!ENDPOINT_FINGERPRINT_PATTERN.test(input.endpointFingerprint)) return normalized
  const modelKey = input.modelKey.trim()
  if (!isSafeModelKey(modelKey)) return normalized

  const nextModels = { ...(normalized[input.endpointFingerprint] ?? {}) }
  const tokens = parseContextWindowOverride(input.tokens)
  if (tokens === undefined) delete nextModels[modelKey]
  else nextModels[modelKey] = tokens

  const next = { ...normalized }
  if (Object.keys(nextModels).length > 0) next[input.endpointFingerprint] = nextModels
  else delete next[input.endpointFingerprint]
  return next
}

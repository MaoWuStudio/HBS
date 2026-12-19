// SPDX-License-Identifier: MPL-2.0
import { isModelSpeedTier, type ModelSpeedTier } from '../providers/openaiServiceTier'
import type { ConfigurableReasoningTier, ReasoningTier } from '../runtime/reasoningRuntime'

export const ORCHESTRATOR_SETTINGS_CHANNELS = Object.freeze({
  get: 'config:orchestrator-settings:get',
  set: 'config:orchestrator-settings:set',
  changed: 'config:orchestrator-settings:changed',
} as const)

export const SESSION_ORCHESTRATOR_METADATA_KEY = 'orchestratorConfigV1' as const

export type OrchestratorPhase = 'planning' | 'executing' | 'review'

export type OrchestratorReasoningPreference = 'default' | ReasoningTier

export interface OrchestratorModelSlot {
  readonly provider: string
  readonly model: string
  readonly thinkingTier?: OrchestratorReasoningPreference
  readonly speedTier?: ModelSpeedTier
}

export interface OrchestratorSettings {
  readonly version: 1
  readonly orchestratorModel?: OrchestratorModelSlot | null
  readonly executorModel?: OrchestratorModelSlot | null
}

export interface OrchestratorSettingsUpdate {
  readonly orchestratorModel?: OrchestratorModelSlot | null
  readonly executorModel?: OrchestratorModelSlot | null
}

export interface SessionOrchestratorConfig {
  readonly version: 1
  readonly enabled: boolean
  readonly orchestratorModel?: OrchestratorModelSlot | null
}

export const DEFAULT_ORCHESTRATOR_SETTINGS: Readonly<OrchestratorSettings> = Object.freeze({
  version: 1,
  orchestratorModel: null,
  executorModel: null,
})

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeOrchestratorReasoningPreference(
  value: unknown,
): OrchestratorReasoningPreference | undefined {
  if (value === 'default') return 'default'
  return value === 'off'
    || value === 'low'
    || value === 'mid'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
    ? value
    : undefined
}

export function normalizeOrchestratorSpeedTier(
  value: unknown,
): ModelSpeedTier | undefined {
  return isModelSpeedTier(value) ? value : undefined
}

export function normalizeOrchestratorModelSlot(raw: unknown): OrchestratorModelSlot | null {
  if (!isPlainRecord(raw)) return null
  const provider = readTrimmedString(raw.provider)
  const model = readTrimmedString(raw.model)
  if (!provider || !model) return null
  const thinkingTier = normalizeOrchestratorReasoningPreference(raw.thinkingTier)
  const speedTier = normalizeOrchestratorSpeedTier(raw.speedTier)
  return Object.freeze({
    provider,
    model,
    ...(thinkingTier !== undefined ? { thinkingTier } : {}),
    ...(speedTier !== undefined ? { speedTier } : {}),
  })
}

export function normalizeOrchestratorSettings(raw: unknown): OrchestratorSettings {
  if (!isPlainRecord(raw)) {
    return DEFAULT_ORCHESTRATOR_SETTINGS
  }
  const orchestratorModel = raw.orchestratorModel === null || raw.orchestratorModel === undefined
    ? null
    : normalizeOrchestratorModelSlot(raw.orchestratorModel)
  const executorModel = raw.executorModel === null || raw.executorModel === undefined
    ? null
    : normalizeOrchestratorModelSlot(raw.executorModel)
  return Object.freeze({
    version: 1,
    orchestratorModel,
    executorModel,
  })
}

export function applyOrchestratorSettingsUpdate(
  current: Readonly<OrchestratorSettings>,
  rawPatch: unknown,
): OrchestratorSettings {
  const base = normalizeOrchestratorSettings(current)
  if (!isPlainRecord(rawPatch)) {
    throw new TypeError('orchestrator_settings_update_invalid')
  }
  for (const key of Object.keys(rawPatch)) {
    if (key !== 'orchestratorModel' && key !== 'executorModel') {
      throw new TypeError('orchestrator_settings_update_invalid')
    }
  }
  const nextOrchestrator = Object.prototype.hasOwnProperty.call(rawPatch, 'orchestratorModel')
    ? (rawPatch.orchestratorModel === null || rawPatch.orchestratorModel === undefined
        ? null
        : (() => {
            const normalized = normalizeOrchestratorModelSlot(rawPatch.orchestratorModel)
            if (!normalized) throw new TypeError('orchestrator_model_slot_invalid')
            return normalized
          })())
    : (base.orchestratorModel ?? null)

  const nextExecutor = Object.prototype.hasOwnProperty.call(rawPatch, 'executorModel')
    ? (rawPatch.executorModel === null || rawPatch.executorModel === undefined
        ? null
        : (() => {
            const normalized = normalizeOrchestratorModelSlot(rawPatch.executorModel)
            if (!normalized) throw new TypeError('executor_model_slot_invalid')
            return normalized
          })())
    : (base.executorModel ?? null)

  return Object.freeze({
    version: 1,
    orchestratorModel: nextOrchestrator,
    executorModel: nextExecutor,
  })
}

export function normalizeSessionOrchestratorConfig(raw: unknown): SessionOrchestratorConfig | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.enabled !== 'boolean') return null
  const orchestratorModel = raw.orchestratorModel === null || raw.orchestratorModel === undefined
    ? null
    : normalizeOrchestratorModelSlot(raw.orchestratorModel)
  return Object.freeze({
    version: 1,
    enabled: raw.enabled,
    ...(orchestratorModel !== null ? { orchestratorModel } : { orchestratorModel: null }),
  })
}

export function readSessionOrchestratorConfig(
  metadata: Record<string, unknown> | null | undefined,
): SessionOrchestratorConfig | null {
  if (!metadata) return null
  return normalizeSessionOrchestratorConfig(metadata[SESSION_ORCHESTRATOR_METADATA_KEY])
}

export interface OrchestratorModelCandidate {
  readonly provider: string
  readonly model: string
  readonly supportedThinkingTiers?: readonly ConfigurableReasoningTier[]
}

const ORCHESTRATOR_TOP_TIER_MODEL_PATTERN =
  /\b(opus|carbon|pro)\b|gpt-5(?!.*(mini|nano))|gpt-6(?!.*(mini|nano))|\bo3\b|reasoner|\br1\b/i

const EXECUTOR_FAST_MODEL_PATTERN =
  /\b(helium|hydrogen|neon|flash|sonnet|mini|haiku|lite|coder|argon)\b|deepseek-chat/i

export function resolveDefaultOrchestratorModelSlot(
  role: 'orchestrator' | 'executor',
  candidates: readonly OrchestratorModelCandidate[],
  preferredFallback?: Readonly<{ provider?: string; model?: string }>,
): OrchestratorModelSlot | null {
  const validCandidates = candidates.filter((candidate) => (
    Boolean(readTrimmedString(candidate.provider)) && Boolean(readTrimmedString(candidate.model))
  ))
  const fallbackProvider = readTrimmedString(preferredFallback?.provider)
  const fallbackModel = readTrimmedString(preferredFallback?.model)

  if (validCandidates.length === 0) {
    if (fallbackProvider && fallbackModel) {
      return Object.freeze({
        provider: fallbackProvider,
        model: fallbackModel,
      })
    }
    return null
  }

  const fallbackMatch = fallbackProvider && fallbackModel
    ? validCandidates.find((candidate) => (
        candidate.provider.trim() === fallbackProvider && candidate.model.trim() === fallbackModel
      ))
    : undefined

  if (role === 'orchestrator') {
    const picked = validCandidates.find((candidate) => ORCHESTRATOR_TOP_TIER_MODEL_PATTERN.test(candidate.model))
      ?? fallbackMatch
      ?? validCandidates[0]!
    const supportsHigh = !picked.supportedThinkingTiers || picked.supportedThinkingTiers.includes('high')
    return Object.freeze({
      provider: picked.provider.trim(),
      model: picked.model.trim(),
      thinkingTier: supportsHigh ? 'high' : 'default',
    })
  }

  const picked = validCandidates.find((candidate) => EXECUTOR_FAST_MODEL_PATTERN.test(candidate.model))
    ?? fallbackMatch
    ?? validCandidates[0]!
  return Object.freeze({
    provider: picked.provider.trim(),
    model: picked.model.trim(),
    thinkingTier: 'default',
  })
}

// SPDX-License-Identifier: MPL-2.0
import { isRuntimePromptImageMediaType, type RuntimePromptImageMediaType } from '../runtime/context/runtimePromptImage'
import type { ProviderVisionCapability } from './providerVisionCapability'

export const adjustableCapabilities = ['image', 'audio', 'video', 'tools', 'strictJson'] as const
export type AdjustableCapability = typeof adjustableCapabilities[number]
export type ModelCapabilityOverrides = Partial<Record<AdjustableCapability, ProviderVisionCapability>> & {
  mediaTypes?: RuntimePromptImageMediaType[]
  imageRequestMaxBytes?: number
}
export const modelProbeItems = ['tools', 'inference', 'strictJson', 'image/png', 'image/jpeg', 'audio/wav', 'video/mp4'] as const
export type ModelProbe = typeof modelProbeItems[number]
export interface ModelProbePolicy {
  item: ModelProbe
  trigger: 'added' | 'changed'
  localOnly: boolean
  /** Maximum real samples across matching events, including retries and continuations. */
  requests: number
}
export interface ModelObservation {
  item: string
  status: 'accepted' | 'verified' | 'rejected' | 'inconclusive' | 'cancelled' | 'temporary'
  reason?: string
  source: 'manual' | 'automatic' | 'observed'
  observedAt: number
  expired: boolean
}
export interface ModelCapabilitySnapshot {
  revision: string
  endpoint: string
  protocol: string
  local: boolean
  account?: string
  modelVersion?: string
  overrides: ModelCapabilityOverrides
  contextWindow?: number
  contextOverride?: number
  contextSource: string
  automatic: Record<AdjustableCapability, ProviderVisionCapability>
  sources: Record<AdjustableCapability, 'protocol' | 'provider_metadata' | 'maintained_catalog' | 'official_reference' | 'unknown'>
  effective: Record<AdjustableCapability, ProviderVisionCapability>
  evidence: ModelObservation[]
  observing: boolean
  policy?: ModelProbePolicy
  spent: number
  testing: boolean
  blocked?: string
}
export type ModelGovernanceRequest = { provider: string; model: string; keyId?: string } & (
  | { action: 'inspect' }
  | { action: 'stop' | 'clear'; revision: string }
  | { action: 'observe'; enabled: boolean; revision: string }
  | { action: 'schedule'; policy: ModelProbePolicy | null; revision: string }
  | { action: 'verify'; item: ModelProbe; revision: string }
  | { action: 'save'; overrides: ModelCapabilityOverrides; contextWindow?: number | null; revision: string }
)

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function readModelOverrides(value: unknown, strict = true): ModelCapabilityOverrides {
  const result: ModelCapabilityOverrides = {}
  if (!record(value)) {
    if (strict) throw new Error('provider_capabilities_invalid')
    return result
  }
  for (const key of adjustableCapabilities) {
    const mode = value[key]
    if (mode === 'supported' || mode === 'unsupported' || mode === 'unknown') result[key] = mode
    else if (strict && mode != null && mode !== 'auto') throw new Error('provider_capabilities_invalid')
  }
  if (value.mediaTypes != null) {
    if (!Array.isArray(value.mediaTypes) || !value.mediaTypes.every(isRuntimePromptImageMediaType)) {
      if (strict) throw new Error('provider_image_types_invalid')
    } else result.mediaTypes = [...new Set(value.mediaTypes)]
  }
  if (positiveInteger(value.imageRequestMaxBytes)) result.imageRequestMaxBytes = value.imageRequestMaxBytes
  else if (strict && value.imageRequestMaxBytes != null) throw new Error('provider_image_limit_invalid')
  if (strict && Object.keys(value).some(key => ![...adjustableCapabilities, 'imageRequestMaxBytes', 'mediaTypes'].includes(key))) {
    throw new Error('provider_capabilities_invalid')
  }
  return result
}

function readProbe(value: unknown): ModelProbe {
  const item = modelProbeItems.find(key => key === value)
  if (!item) throw new Error('provider_test_item_invalid')
  return item
}

export function readProbePolicy(value: unknown): ModelProbePolicy {
  if (!record(value) || !positiveInteger(value.requests) || typeof value.localOnly !== 'boolean'
    || value.trigger !== 'added' && value.trigger !== 'changed') throw new Error('provider_test_policy_invalid')
  return { item: readProbe(value.item), trigger: value.trigger, requests: value.requests, localOnly: value.localOnly }
}

export function readModelGovernanceRequest(value: unknown): ModelGovernanceRequest {
  if (!record(value)) throw new Error('provider_arguments_invalid')
  const identifier = (input: unknown) => {
    if (typeof input !== 'string' || !input.trim() || /[\0\r\n]/u.test(input)
      || ['__proto__', 'constructor', 'prototype'].includes(input.trim())) throw new Error('provider_arguments_invalid')
    return input.trim()
  }
  const target = { provider: identifier(value.provider), model: identifier(value.model), ...(value.keyId != null && { keyId: identifier(value.keyId) }) }
  const { action } = value
  if (action === 'inspect') return { ...target, action }
  const revision = identifier(value.revision)
  if (action === 'stop' || action === 'clear') return { ...target, action, revision }
  if (action === 'verify') return { ...target, action, revision, item: readProbe(value.item) }
  if (action === 'observe' && typeof value.enabled === 'boolean') return { ...target, action, revision, enabled: value.enabled }
  if (action === 'schedule') return { ...target, action, revision, policy: value.policy === null ? null : readProbePolicy(value.policy) }
  if (action === 'save') {
    const { contextWindow } = value
    if (contextWindow != null && !positiveInteger(contextWindow)) throw new Error('provider_context_window_invalid')
    return { ...target, action, revision, overrides: readModelOverrides(value.overrides), ...(contextWindow !== undefined && { contextWindow }) }
  }
  throw new Error('provider_arguments_invalid')
}

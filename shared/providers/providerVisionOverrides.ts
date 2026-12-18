// SPDX-License-Identifier: MPL-2.0
import type { ProviderVisionCapability } from './providerVisionCapability'
import {
  RUNTIME_PROMPT_IMAGE_MEDIA_TYPES,
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '../runtime/context/runtimePromptImage'

export interface ProviderVisionOverride {
  capability: ProviderVisionCapability
  mediaTypes?: RuntimePromptImageMediaType[]
}

export type EndpointScopedProviderVisionOverrides = Record<
  string,
  Record<string, ProviderVisionOverride>
>

const ENDPOINT_FINGERPRINT_PATTERN = /^ep_[0-9a-f]{16}$/
const MAX_MODEL_KEY_LENGTH = 512
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function normalizeModelKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const model = value.trim()
  return model
    && model.length <= MAX_MODEL_KEY_LENGTH
    && !model.includes('\0')
    && !UNSAFE_RECORD_KEYS.has(model)
    ? model
    : undefined
}

function normalizeCapability(value: unknown): ProviderVisionCapability | undefined {
  return value === 'supported' || value === 'unsupported' || value === 'unknown'
    ? value
    : undefined
}

function normalizeOverride(value: unknown): ProviderVisionOverride | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const capability = normalizeCapability(record.capability)
  if (!capability) return undefined
  if (capability === 'unsupported') return { capability }

  const hasMediaTypes = Object.prototype.hasOwnProperty.call(record, 'mediaTypes')
  if (!hasMediaTypes) return { capability }
  if (!Array.isArray(record.mediaTypes)) return undefined
  const requested = new Set(record.mediaTypes.filter(isRuntimePromptImageMediaType))
  return {
    capability,
    mediaTypes: RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.filter((mediaType) => requested.has(mediaType)),
  }
}

/**
 * Normalizes endpoint + exact-model scoped overrides. Provider-wide or malformed
 * declarations are never accepted as image-input authority.
 */
export function normalizeEndpointScopedProviderVisionOverrides(
  value: unknown,
): EndpointScopedProviderVisionOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}

  const normalized: EndpointScopedProviderVisionOverrides = Object.create(null)
  for (const [endpointFingerprint, rawModels] of Object.entries(value)) {
    if (!ENDPOINT_FINGERPRINT_PATTERN.test(endpointFingerprint)) continue
    if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) continue

    const models: Record<string, ProviderVisionOverride> = Object.create(null)
    for (const [rawModel, rawOverride] of Object.entries(rawModels)) {
      const model = normalizeModelKey(rawModel)
      const override = normalizeOverride(rawOverride)
      if (model && override) models[model] = override
    }
    if (Object.keys(models).length > 0) normalized[endpointFingerprint] = models
  }
  return normalized
}

export function resolveEndpointScopedProviderVisionOverride(input: Readonly<{
  overrides: unknown
  endpointFingerprint: string
  model: unknown
}>): ProviderVisionOverride | undefined {
  if (!ENDPOINT_FINGERPRINT_PATTERN.test(input.endpointFingerprint)) return undefined
  const model = normalizeModelKey(input.model)
  if (!model) return undefined
  const override = normalizeEndpointScopedProviderVisionOverrides(input.overrides)
    [input.endpointFingerprint]?.[model]
  return override
    ? {
        capability: override.capability,
        ...(override.mediaTypes !== undefined ? { mediaTypes: [...override.mediaTypes] } : {}),
      }
    : undefined
}

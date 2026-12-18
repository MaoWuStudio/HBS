// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { normalizeEndpointScopedContextWindowOverrides, parseContextWindowOverride, setEndpointScopedContextWindowOverride, type ContextWindowOverride } from '@shared/providers/contextWindowOverrides'
import type { ApiProviderConfig } from './config-store'

/** Legacy unscoped overrides are intentionally ignored: endpoint identity is mandatory. */
export function resolveEndpointScopedContextWindowOverrides(
  providerConfig: ApiProviderConfig | null | undefined,
  canonicalBaseUrl: string | undefined,
): Readonly<Record<string, ContextWindowOverride>> | undefined {
  const endpointFingerprint = fingerprintProviderEndpoint(canonicalBaseUrl)
  const scoped = normalizeEndpointScopedContextWindowOverrides(
    providerConfig?.contextWindowOverridesByEndpoint,
  )[endpointFingerprint]
  return scoped && Object.keys(scoped).length > 0 ? scoped : undefined
}

/** One selector mutation must not replace preferences saved by another composer. */
export function updateEndpointScopedContextWindowOverride(providerConfig: ApiProviderConfig, canonicalBaseUrl: string | undefined, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('context_window_selection_invalid')
  const value = input as Record<string, unknown>
  const tokens = value.value === null ? undefined : parseContextWindowOverride(value.value)
  if (typeof value.model !== 'string' || !value.model.trim() || value.model.length > 512
    || ['__proto__', 'constructor', 'prototype'].includes(value.model) || value.model.includes('\0')
    || value.value !== null && tokens === undefined) throw new Error('context_window_selection_invalid')
  if (value.endpointFingerprint !== fingerprintProviderEndpoint(canonicalBaseUrl)) throw new Error('context_window_endpoint_changed')
  if (value.modelVersion !== undefined && (typeof value.modelVersion !== 'string' || !value.modelVersion.trim() || value.modelVersion.length > 512 || value.modelVersion.includes('\0'))) throw new Error('context_window_selection_invalid')
  const next = setEndpointScopedContextWindowOverride({ overrides: providerConfig.contextWindowOverridesByEndpoint ?? {},
    endpointFingerprint: value.endpointFingerprint as string, modelKey: value.model, tokens })
  // The selector sets the model preference, including future catalog refreshes.
  // An older exact-version override must not shadow this explicit selection.
  return typeof value.modelVersion === 'string' ? setEndpointScopedContextWindowOverride({ overrides: next,
    endpointFingerprint: value.endpointFingerprint as string, modelKey: `${value.model}@${value.modelVersion}`, tokens: undefined }) : next
}

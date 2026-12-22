// SPDX-License-Identifier: MPL-2.0
import type { ModelOption } from '@/store'
import { resolveModelContextWindow, type ModelContextWindowOptions } from '@shared/providers/contextWindowOverrides'

export function contextWindowCount(tokens: number | null | undefined): string {
  if (tokens == null) return '—'
  return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(3))}M`
    : tokens >= 1_000 ? `${Number((tokens / 1_000).toFixed(2))}K` : String(tokens)
}

export function modelWindowLimit(options: ModelContextWindowOptions): number | undefined {
  const capacity = resolveModelContextWindow(options)
  return capacity?.baseTokens ?? capacity?.effectiveTokens
}

/** Refreshing a catalog may return a new object for the same route. Keep drafts on that route only. */
export function modelContextKey(model: ModelOption): string {
  return JSON.stringify([model.providerId, model.id, model.modelId, model.endpointFingerprint,
    model.contextWindowIdentity?.modelVersion ?? model.modelVersion, model.contextWindowIdentity?.productRoute ?? model.productRoute])
}

export function modelContextWindowControl(model: ModelOption | undefined): ModelContextWindowOptions | null {
  if (model?.channelType !== 'api' || model.backendType !== 'native_agent' || !model.providerId || !model.endpointFingerprint) return null
  const options = model.contextWindowOptions ?? {
    defaultTokens: model.advertisedContextWindow,
    defaultEffectiveTokens: model.contextWindow,
  }
  const defaultTokens = options.defaultTokens ?? options.defaultEffectiveTokens
  return options.selection !== undefined || options.longContextThresholdTokens !== undefined
    || defaultTokens === undefined || defaultTokens >= 256_000 ? options : null
}

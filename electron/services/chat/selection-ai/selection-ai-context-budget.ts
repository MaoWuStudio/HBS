// SPDX-License-Identifier: MPL-2.0
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'

import type { AppConfig } from '../../config/config-store'
import type { ProviderConfig } from '../../ai/types'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { resolveMainDispatchContextWindowCapability } from '../../providers/capabilities/main-context-capability-resolution'
import { resolveProviderMaxOutputTokensForDispatch } from '../../providers/protocol/provider-tool-result-budget'

export interface SelectionAiContextBudget {
  readonly contextWindowCapability: Readonly<ContextWindowCapability>
  readonly maxOutputTokens?: number
}

/**
 * Selection AI keeps context capacity separate from the optional Provider wire
 * output limit. Only an explicit caller or Provider setting creates that limit.
 */
export function resolveSelectionAiContextBudget(input: {
  readonly contextWindowCapability: Readonly<ContextWindowCapability>
  readonly configuredMaxOutputTokens?: number
}): SelectionAiContextBudget {
  const capability = input.contextWindowCapability
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    configuredMaxTokens: input.configuredMaxOutputTokens,
    contextWindowCapability: capability,
  })
  return Object.freeze({
    contextWindowCapability: capability,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  })
}

export function resolveSelectionAiDispatchContextBudget(input: {
  readonly executionRoute: Extract<ExecutionRoute, { kind: 'direct_model' }>
  readonly appProviderConfig?: AppConfig['providers'][string]
  readonly actualProductRoute?: string
  readonly providerConfig: ProviderConfig
  readonly modelId?: string
}) {
  const canonicalBaseUrl = resolveProviderRouteBaseUrl(
    input.executionRoute.providerId,
    input.providerConfig.baseUrl ?? input.appProviderConfig?.baseUrl,
  )
  const contextWindowCapability = resolveMainDispatchContextWindowCapability({
    protocolConfig: input.providerConfig.credentialRouting ? input.appProviderConfig : input.providerConfig,
    executionRoute: input.executionRoute,
    modelId: input.executionRoute.modelId ?? input.modelId,
    canonicalBaseUrl,
    actualProductRoute: input.actualProductRoute,
    endpointScopedOverrides: resolveEndpointScopedContextWindowOverrides(
      input.appProviderConfig,
      canonicalBaseUrl,
    ),
  })
  return resolveSelectionAiContextBudget({
    contextWindowCapability,
    configuredMaxOutputTokens: input.providerConfig.maxTokens,
  })
}

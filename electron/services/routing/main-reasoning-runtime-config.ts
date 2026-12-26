// SPDX-License-Identifier: MPL-2.0
import type { ExternalAgentRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import {
  createReasoningRuntimeConfig,
  type ModelReasoningCapability,
  type ReasoningRuntimeConfigPayload,
  type ReasoningTier,
} from '@shared/runtime/reasoningRuntime'
import { resolveMainModelReasoningCapability } from '../providers/capabilities/main-context-capability-registry'
import type { DispatchChatParams } from '../chat/dispatch/chat-dispatch-support'

export interface MainReasoningRuntimeRouteRequest {
  readonly backendType?: string | null
  readonly apiProvider?: string | null
  readonly model?: string | null
  readonly endpoint?: string | null
  readonly thinkingTier: ReasoningTier
}

export interface MainReasoningRuntimeConfig {
  readonly reasoningConfig: ReasoningRuntimeConfigPayload
  readonly externalAgentConfig?: ExternalAgentRuntimeConfig
}

/** Main-owned translation from a small public route intent to Provider config. */
export function projectMainReasoningRuntimeConfig(
  routeRequest: Readonly<MainReasoningRuntimeRouteRequest>,
  options: Readonly<{
    modelReasoningCapability?: Readonly<ModelReasoningCapability>
  }> = {},
): Readonly<MainReasoningRuntimeConfig> {
  const apiProvider = routeRequest.apiProvider?.trim()
    || (routeRequest.backendType === 'grok_build' ? 'xai' : undefined)
  const reasoningConfig = createReasoningRuntimeConfig({
    backendType: routeRequest.backendType,
    apiProvider,
    model: routeRequest.model,
    endpoint: routeRequest.endpoint,
    modelCapability: options.modelReasoningCapability,
    tier: routeRequest.thinkingTier,
  })
  const model = routeRequest.model?.trim() || undefined

  switch (routeRequest.backendType) {
    case 'claude_code':
      return {
        reasoningConfig,
        externalAgentConfig: {
          runtimeId: 'claude_code',
          ...(model ? { model } : {}),
          extendedThinking: reasoningConfig.enabled,
          thinkingBudget: reasoningConfig.budgetTokens ?? 10_000,
          ...(reasoningConfig.claudeEffort ? { effort: reasoningConfig.claudeEffort } : {}),
        },
      }
    case 'codex':
      return {
        reasoningConfig,
        externalAgentConfig: {
          runtimeId: 'codex',
          ...(model ? { model } : {}),
          reasoningLevel: reasoningConfig.codexReasoningLevel ?? 'medium',
        },
      }
    case 'grok_build':
      return {
        reasoningConfig,
        externalAgentConfig: {
          runtimeId: 'grok_build',
          ...(model ? { model } : {}),
        },
      }
    case 'native_agent':
    default:
      return { reasoningConfig }
  }
}

export function bindMainOwnedReasoningRuntime(
  params: DispatchChatParams,
  executionRoute: ExecutionRoute,
  resolvedDirectModelId?: string | null,
  resolvedDirectEndpoint?: string | null,
): DispatchChatParams {
  const {
    reasoningConfig: _untrustedReasoningConfig,
    externalAgentConfig: _untrustedExternalAgentConfig,
    ...hostParams
  } = params
  // Omission must reach the provider. Explicit off still uses its protocol-specific projection.
  if (params.thinkingTier === undefined) return hostParams
  const model = executionRoute.kind === 'direct_model'
    ? executionRoute.modelId ?? resolvedDirectModelId ?? undefined
    : executionRoute.modelId
  const routeRequest: MainReasoningRuntimeRouteRequest = {
    backendType: executionRoute.backendType,
    ...(executionRoute.kind === 'direct_model' ? { apiProvider: executionRoute.providerId } : {}),
    ...(model ? { model } : {}),
    endpoint: resolvedDirectEndpoint,
    thinkingTier: params.thinkingTier,
  }
  const runtimeConfig = projectMainReasoningRuntimeConfig(routeRequest, {
    modelReasoningCapability: resolveMainModelReasoningCapability(routeRequest),
  })
  return {
    ...hostParams,
    reasoningConfig: runtimeConfig.reasoningConfig,
    ...(runtimeConfig.externalAgentConfig
      ? { externalAgentConfig: runtimeConfig.externalAgentConfig }
      : {}),
  }
}

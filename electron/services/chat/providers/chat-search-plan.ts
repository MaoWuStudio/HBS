// SPDX-License-Identifier: MPL-2.0
import type { JsonObject } from '@hongbaoshu/harness-core'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import { resolveProviderHostedToolCandidate, resolveProviderHostedToolProtocol } from '@shared/providers/providerHostedTools'
import { compileToolExecutionPlan, HOSTED_SEARCH_AUTO_SELECTION, resolveWebSearchExecutionPreference, type ToolExecutionPlanInput } from '@shared/tools/toolExecutionPlan'
import { resolveProviderRuntimeConfigIdentity } from '../../providers/auth/provider-config-identity'
import { resolveMainArkWebSearch, resolveMainClaudeCapabilities } from '../../providers/capabilities/main-context-capability-registry'
import type { ProviderConfig } from '../../ai/types'
import type { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import { isProviderHostedSearchAdmissionReady } from '../../harness/model-adapters/provider-hosted-search-authorization'
import { planProviderHostedSearchUnsupportedFallback } from '../../harness/model-adapters/provider-hosted-search-fallback'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'

/** Choose exactly one search route. Revalidate authorization when replaying a failed hosted choice. */
export function resolveChatSearchPlan(input: Readonly<{
  params: Pick<DispatchChatParams, 'model' | 'samplingRetry'>
  executionRoute: ExecutionRoute
  providerName?: string
  apiProviderConfig: ProviderConfig | null
  canonicalProviderBaseUrl?: string
  plannedReasoning: ReturnType<typeof projectHbsHarnessReasoningOptions>
  hostedSearchAdmission: Parameters<typeof isProviderHostedSearchAdmissionReady>[0]
  webSearchExecution: unknown
  searchPermitted: boolean
  hostSearchExecutable: boolean
}>) {
  const { params, executionRoute, providerName, apiProviderConfig, canonicalProviderBaseUrl,
    plannedReasoning, hostedSearchAdmission } = input
  const model = executionRoute.kind === 'direct_model' ? executionRoute.modelId ?? params.model : params.model
  const toolExecutionPlanInput: ToolExecutionPlanInput = {
    preference: resolveWebSearchExecutionPreference(input.webSearchExecution),
    searchPermitted: input.searchPermitted,
    hostedSearchAuthorized: isProviderHostedSearchAdmissionReady(hostedSearchAdmission),
    hostSearchExecutable: input.hostSearchExecutable,
    autoHostedSelection: HOSTED_SEARCH_AUTO_SELECTION,
    ...(executionRoute.kind === 'direct_model' && apiProviderConfig
      ? {
          hostedCandidate: resolveProviderHostedToolCandidate({
            protocol: resolveProviderHostedToolProtocol(providerName),
            provider: apiProviderConfig.provider,
            endpoint: canonicalProviderBaseUrl,
            protocolAdapterId: apiProviderConfig.protocolAdapterId,
            oauth: Boolean(apiProviderConfig.oauthCredentials),
            arkWebSearch: apiProviderConfig.provider === 'volcengine' ? resolveMainArkWebSearch(model, canonicalProviderBaseUrl) : undefined,
            anthropicWebSearch: apiProviderConfig.provider === 'anthropic' && !apiProviderConfig.protocolAdapterId
              ? resolveMainClaudeCapabilities(model, canonicalProviderBaseUrl)?.anthropicTools?.webSearch : undefined,
            model,
            // 与 Responses adapter 落地规则一致：关闭 reasoning 时发 none，未配置时不发。
            reasoningEffort: plannedReasoning === undefined
              ? undefined
              : plannedReasoning.enabled ? plannedReasoning.effort : 'none',
            capability: 'web.search',
          }),
        }
      : {}),
    identity: {
      provider: apiProviderConfig?.provider,
      model,
      endpoint: canonicalProviderBaseUrl,
    },
  }
  let toolExecutionPlan = compileToolExecutionPlan(toolExecutionPlanInput)
  const searchProviderIdentity = apiProviderConfig ? resolveProviderRuntimeConfigIdentity(apiProviderConfig, 'same_principal') : undefined
  const automaticFallback = params.samplingRetry?.automaticFallback
  if (automaticFallback && params.samplingRetry) {
    const previousIdentity = automaticFallback.identity
    const currentIdentity = toolExecutionPlanInput.identity
    const fallback = planProviderHostedSearchUnsupportedFallback({
      previousPlan: automaticFallback.previousPlan, currentInput: toolExecutionPlanInput,
      failedRequestId: params.samplingRetry.requestId,
      outcome: { status: 'incomplete', reason: 'provider_hosted_search_unsupported', retryable: true },
      failedSamplingHasOutput: false,
      hostSearchAuthorized: isProviderHostedSearchAdmissionReady(hostedSearchAdmission),
      sameProviderRoute: previousIdentity.provider === currentIdentity.provider
        && previousIdentity.model === currentIdentity.model
        && previousIdentity.endpoint === currentIdentity.endpoint
        && searchProviderIdentity !== undefined
        && automaticFallback.providerIdentity.principalIdentity === searchProviderIdentity.principalIdentity
        && automaticFallback.providerIdentity.transportIdentity === searchProviderIdentity.transportIdentity,
    })
    if (!fallback) throw new Error('The automatic Host search retry is no longer available under the current model, account, settings or permissions.')
    toolExecutionPlan = fallback.plan
  }
  const hostedTools = toolExecutionPlan.hostedSelections.map((selection) => ({
    capability: selection.capability,
    profileId: selection.profileId,
    ...(Object.keys(selection.options).length === 0 ? {} : { options: { ...selection.options } as JsonObject }),
  }))
  return { toolExecutionPlan, toolExecutionPlanInput, searchProviderIdentity, hostedTools }
}

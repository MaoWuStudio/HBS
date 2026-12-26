// SPDX-License-Identifier: MPL-2.0
import {
  resolveExecutionRoute,
  resolveHarnessCoreMigrationScope,
} from '@shared/providers/executionRoute'
import type { ReasoningTier } from '@shared/runtime/reasoningRuntime'
import {
  createProviderErrorRecoveryPolicy,
  createProviderNotConfiguredRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'

import { bindChatParamsToExecutionRoute } from '../../ai/routed-chat-params'
import { issueSelectionAiProviderNativeToolPolicy } from '../../providers/protocol/provider-native-tool-policy'
import { loadConfig } from '../../config/config-store'
import type { UsageContext } from '../../persistence/agent-usage-observer'
import type { ChatChunk, ProviderConfig } from '../../ai/types'
import { resolveMainModelReasoningCapability } from '../../providers/capabilities/main-context-capability-registry'
import { projectProviderPromptPayload } from '../../providers/protocol/provider-prompt-payload'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import { projectMainReasoningRuntimeConfig } from '../../routing/main-reasoning-runtime-config'
import {
  resolveSelectionAiDispatchContextBudget,
} from './selection-ai-context-budget'
import {
  admitSelectionAiHarnessCoreDispatch,
  type SelectionSampling,
  streamSelectionAiHarnessCoreCompletion,
} from './selection-ai-harness-core-completion'
import { createSelectionAiProviderManager, type SelectionAiProviderManager } from './selection-ai-provider-manager'
import {
  createSelectionAiProviderSessionId,
  registerSelectionAiProviderSession,
  type SelectionAiProviderSessionScope,
} from './selection-ai-provider-session'

export type SelectionAiCompleteParams = {
  requestId: string
  systemPrompt: string
  userPrompt: string
  backendType?: string | null
  apiProvider?: string
  model?: string
  thinkingTier: ReasoningTier
}

export type SelectionAiCompleteResult = {
  ok?: boolean
  assistantResponseText?: string
  completed?: boolean
  errorCode?: string
  errorMessage?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  rawOutputSha256?: string
  rawOutputBytes?: number
}

export async function handleSelectionAiComplete(
  params: SelectionAiCompleteParams,
  providerManagerFactory: () => SelectionAiProviderManager = createSelectionAiProviderManager,
  providerSessionScope: SelectionAiProviderSessionScope = 'transient',
  hooks: Readonly<{
    signal?: AbortSignal
    usageContext?: UsageContext
    sampling?: SelectionSampling & { admit(config: ProviderConfig): ProviderConfig }
    onMetadata?: (metadata: import('@shared/providers/messageMetadata').ProviderMessageMetadata) => void
  }> = {},
): Promise<SelectionAiCompleteResult> {
  const requestedExecutionRoute = resolveExecutionRoute(params)
  if (
    (params.backendType !== undefined
      && params.backendType !== null
      && params.backendType !== 'native_agent')
    || requestedExecutionRoute?.kind === 'external_agent'
  ) {
    const message = 'Selection AI accepts direct model transports only. External Agents must use the Backend delegation surface.'
    return {
      ok: false,
      errorCode: 'selection_ai_tool_free_backend_unsupported',
      errorMessage: message,
      recoveryPolicy: createProviderErrorRecoveryPolicy({
        provider: params.backendType ?? undefined,
        model: params.model,
        message,
        code: 'selection_ai_tool_free_backend_unsupported',
        retryable: false,
        requestScope: 'selection-ai',
      }),
      assistantResponseText: '',
    }
  }

  if (!requestedExecutionRoute || requestedExecutionRoute.kind !== 'direct_model') {
    const recoveryPolicy = createProviderNotConfiguredRecoveryPolicy({
      provider: params.apiProvider ?? params.backendType ?? undefined,
      model: params.model,
      reason: 'Selection AI requires an explicit direct model provider.',
      requestScope: 'selection-ai',
    })
    return {
      ok: false,
      errorCode: 'provider_not_configured',
      errorMessage: 'Selection AI requires an explicit direct model provider.',
      recoveryPolicy,
      assistantResponseText: '',
    }
  }

  const appConfig = loadConfig()
  const providerSessionId = createSelectionAiProviderSessionId()
  const apiProviderConfig = resolveApiProviderConfig(params.apiProvider, params.model, appConfig, providerSessionId)
  if (!apiProviderConfig) {
    const message = params.apiProvider
      ? `${params.apiProvider} API is not configured or is missing credentials.`
      : 'API Provider is not specified for the selection AI request.'
    const recoveryPolicy = createProviderNotConfiguredRecoveryPolicy({
      provider: params.apiProvider,
      model: params.model,
      reason: message,
      requestScope: 'selection-ai',
    })
    return {
      ok: false,
      errorCode: 'provider_not_configured',
      errorMessage: message,
      recoveryPolicy,
      assistantResponseText: '',
    }
  }

  const canonicalModel = apiProviderConfig.model?.trim() || requestedExecutionRoute.modelId
  if (hooks.sampling && resolveHarnessCoreMigrationScope(requestedExecutionRoute) !== 'core_required') {
    return { ok: false, errorCode: 'selection_ai_harness_core_required' }
  }
  const resolvedCanonicalExecutionRoute = resolveExecutionRoute({
    backendType: requestedExecutionRoute.backendType,
    apiProvider: requestedExecutionRoute.providerId,
    ...(canonicalModel ? { model: canonicalModel } : {}),
  })
  const executionRoute = resolvedCanonicalExecutionRoute?.kind === 'direct_model'
    ? resolvedCanonicalExecutionRoute
    : requestedExecutionRoute
  const runtimeRouteRequest = {
    backendType: executionRoute.backendType,
    apiProvider: executionRoute.providerId,
    ...(canonicalModel ? { model: canonicalModel } : {}),
    endpoint: apiProviderConfig.baseUrl,
    thinkingTier: params.thinkingTier,
  }
  const runtimeConfig = projectMainReasoningRuntimeConfig(runtimeRouteRequest, {
    modelReasoningCapability: resolveMainModelReasoningCapability(runtimeRouteRequest),
  })

  const selectionProviderManager = providerManagerFactory()
  const requestAbortController = new AbortController()
  const stopRequested = () => { requestAbortController.abort(); selectionProviderManager.stop(providerSessionId) }
  hooks.signal?.addEventListener('abort', stopRequested, { once: true })
  if (hooks.signal?.aborted) stopRequested()
  let registration: ReturnType<typeof registerSelectionAiProviderSession> = null
  let assistantResponseText = ''
  let samplingStartText = ''
  let completed = false

  try {
    requestAbortController.signal.throwIfAborted()
    const providerConfig = hooks.sampling?.admit(apiProviderConfig) ?? apiProviderConfig
    selectionProviderManager.configureForExecutionRoute(executionRoute, {
      providerConfig,
      sessionId: providerSessionId,
    })
    const selectionContextBudget = resolveSelectionAiDispatchContextBudget({
      executionRoute,
      providerConfig,
      appProviderConfig: appConfig.providers[executionRoute.providerId],
      actualProductRoute: selectionProviderManager
        .getSessionContextHistoryOwnership?.(providerSessionId) === 'provider_thread'
        ? selectionProviderManager.getSessionProviderName?.(providerSessionId)
        : undefined,
      modelId: canonicalModel,
    })
    registration = registerSelectionAiProviderSession({
      scope: providerSessionScope,
      externalRequestId: params.requestId,
      providerSessionId,
      stop: (sessionId) => {
        requestAbortController.abort()
        selectionProviderManager.stop(sessionId)
      },
    })
    if (!registration) {
      const message = 'A Selection AI request with this id is already active.'
      return {
        ok: false,
        errorCode: 'selection_ai_request_already_active',
        errorMessage: message,
        recoveryPolicy: createProviderErrorRecoveryPolicy({
          provider: params.apiProvider ?? params.backendType ?? undefined,
          model: canonicalModel,
          message,
          code: 'selection_ai_request_already_active',
          requestScope: 'selection-ai',
        }),
        assistantResponseText,
      }
    }
    const harnessCoreMigrationScope = resolveHarnessCoreMigrationScope(executionRoute)
    const harnessCoreAdmission = harnessCoreMigrationScope === 'core_required'
      ? admitSelectionAiHarnessCoreDispatch({
          executionRoute,
          providerManager: selectionProviderManager,
          providerSessionId,
          contextBudget: selectionContextBudget,
        })
      : null
    let providerStream: AsyncGenerator<ChatChunk>
    if (
      harnessCoreMigrationScope === 'core_required'
    ) {
      if (!harnessCoreAdmission || !selectionContextBudget) {
        const message = 'Selection AI requires an admitted Harness Core raw-model runtime for direct API providers.'
        return {
          ok: false,
          errorCode: 'selection_ai_harness_core_required',
          errorMessage: message,
          recoveryPolicy: createProviderErrorRecoveryPolicy({
            provider: executionRoute.providerId,
            model: canonicalModel,
            message,
            code: 'selection_ai_harness_core_required',
            retryable: false,
            requestScope: 'selection-ai',
          }),
          assistantResponseText,
        }
      }
      providerStream = streamSelectionAiHarnessCoreCompletion({
        sampling: hooks.sampling,
        usageContext: hooks.usageContext,
        admission: harnessCoreAdmission,
        providerSessionId,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        ...(canonicalModel === undefined ? {} : { model: canonicalModel }),
        contextBudget: selectionContextBudget,
        reasoningConfig: runtimeConfig.reasoningConfig,
        signal: requestAbortController.signal,
      })
    } else {
      providerStream = selectionProviderManager.sendRoutedMessage(
        bindChatParamsToExecutionRoute({
          messages: [{ role: 'user', content: params.userPrompt }],
          ...projectProviderPromptPayload({ systemPrompt: params.systemPrompt }),
          model: canonicalModel,
          sessionId: providerSessionId,
          allowedTools: [],
          hostProviderNativeToolPolicy: issueSelectionAiProviderNativeToolPolicy(),
          reasoningConfig: runtimeConfig.reasoningConfig,
          signal: requestAbortController.signal,
        }, executionRoute),
      )
    }
    for await (const chunk of providerStream) {
      if (chunk.type === 'attempt_started') {
        samplingStartText = assistantResponseText
      } else if (chunk.type === 'attempt_reset') {
        assistantResponseText = samplingStartText
      } else if (chunk.type === 'text') {
        assistantResponseText += chunk.content
      } else if (chunk.type === 'metadata') {
        hooks.onMetadata?.(chunk.meta)
      } else if (chunk.type === 'error') {
        const recoveryPolicy = chunk.recoveryPolicy ?? createProviderErrorRecoveryPolicy({
          provider: params.apiProvider ?? params.backendType ?? undefined,
          model: canonicalModel,
          message: chunk.content,
          code: 'provider_error',
          status: chunk.status,
          providerCode: chunk.code,
          requestScope: 'selection-ai',
        })
        return {
          ok: false,
          errorCode: 'provider_error',
          errorMessage: chunk.content,
          recoveryPolicy,
          assistantResponseText,
        }
      } else if (chunk.type === 'done') {
        completed = true
      }
    }

    if (!completed) {
      const message = 'Selection AI stream ended prematurely without emitting a terminal completion event.'
      const recoveryPolicy = createProviderErrorRecoveryPolicy({
        provider: params.apiProvider ?? params.backendType ?? undefined,
        model: canonicalModel,
        message,
        code: 'selection_ai_stream_incomplete',
        retryable: true,
        requestScope: 'selection-ai',
      })
      return {
        ok: false,
        completed: false,
        errorCode: 'selection_ai_stream_incomplete',
        errorMessage: message,
        recoveryPolicy,
        assistantResponseText,
      }
    }

    return {
      ok: true,
      assistantResponseText,
      completed: true,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const recoveryPolicy = createProviderErrorRecoveryPolicy({
      provider: params.apiProvider ?? params.backendType ?? undefined,
      model: canonicalModel,
      message,
      code: 'selection_ai_complete_failed',
      requestScope: 'selection-ai',
    })
    return {
      ok: false,
      errorCode: 'selection_ai_complete_failed',
      errorMessage: message,
      recoveryPolicy,
      assistantResponseText,
    }
  } finally {
    hooks.signal?.removeEventListener('abort', stopRequested)
    registration?.release()
    requestAbortController.abort()
    selectionProviderManager.destroyAll()
  }
}

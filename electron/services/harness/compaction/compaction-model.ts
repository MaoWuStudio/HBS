// SPDX-License-Identifier: MPL-2.0
import { isRemoteModelEndpoint, SessionRegexRuntime } from '../regex/session-regex-runtime'
import { randomUUID } from 'node:crypto'
import { summaryLanguageGuidance } from '@shared/prompts/modelTuning'
import { createModelCacheHint, type HarnessContentPart, type HarnessModel, type HarnessModelMessage, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { isSameExecutionRoute, resolveExecutionRoute, type DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import { ProviderManager } from '../../ai/provider-manager'
import { projectHistoricalToolImages } from '../../ai/provider-manager-image-preparation'
import { resolveProviderPromptImageSupport } from '../../providers/capabilities/provider-vision-capability'
import type { ProviderConfig } from '../../ai/types'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { createReasoningRuntimeConfig, type ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { resolveMainModelReasoningCapability } from '../../providers/capabilities/main-context-capability-registry'
import { projectHbsHarnessReasoningOptions } from '../model-adapters/harness-reasoning'
import { conversationRouting, inspectAuxiliaryTarget, routeStamp } from '../../providers/auxiliary-models'
import { guardAuxiliaryProvider } from '../../providers/auxiliary-admission'
import { summaryImageCompressionHint } from '../../providers/openai-responses/image-context-compression'

/** A selection names a channel and model. The existing answer lease owns its actual credential and transport. */
export function resolveHbsCompactionModelOverride(
  selection: RuntimeContextCompactionPolicy['summaryModel'],
  answerRoute: DirectModelExecutionRoute,
) {
  if (!selection) return undefined
  if (selection.auxiliary === true) return selection
  const route = resolveExecutionRoute(selection)
  return route && isSameExecutionRoute(route, answerRoute) ? undefined : selection
}

/** Summary-only override; the answer model and its settings retain their own owner. */
export function withHbsCompactionReasoning(
  model: HarnessModel,
  policy: RuntimeContextCompactionPolicy | undefined,
  sessionModel: { backendType?: string; apiProvider?: string; model?: string; thinkingTier?: ReasoningTier },
  tuningSettings?: unknown,
): HarnessModel {
  const mode = policy?.summaryReasoning ?? (policy?.summaryModel ? 'default' : 'inherit')
  const { thinkingTier, ...sessionRoute } = sessionModel
  const selection = policy?.summaryModel ?? sessionRoute
  const answerRoute = resolveExecutionRoute({ ...sessionRoute, backendType: sessionRoute.backendType ?? 'native_agent' })
  const sameModel = !policy?.summaryModel || (answerRoute?.kind === 'direct_model' && !resolveHbsCompactionModelOverride(policy.summaryModel, answerRoute))
  if (mode === 'inherit' && sameModel) return model
  // Inherit the product tier across models, then lower it using the target's
  // capability. A source budget or effort spelling is not a portable setting.
  const tier = mode === 'inherit' && thinkingTier === undefined ? 'default' : mode === 'inherit' ? createReasoningRuntimeConfig({
    ...sessionRoute, tier: thinkingTier, modelCapability: resolveMainModelReasoningCapability(sessionRoute),
  }).tier : mode
  if (sameModel) {
    return Object.freeze({
      get capabilities() { return model.capabilities },
      ...(model.releaseTurn ? { releaseTurn: model.releaseTurn.bind(model) } : {}),
      async *stream(request: Parameters<HarnessModel['stream']>[0]) {
        const { reasoning: _sessionReasoning, ...summaryRequest } = request
        const reasoning = tier === 'default' ? undefined : projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
          ...selection, tier, modelCapability: resolveMainModelReasoningCapability(selection),
        }))
        yield* model.stream({ ...summaryRequest, ...(reasoning === undefined ? {} : { reasoning }) })
      },
    })
  }
  const language = summaryLanguageGuidance(tuningSettings, selection)
  return Object.freeze({
    get capabilities() { return model.capabilities },
    ...(model.releaseTurn ? { releaseTurn: model.releaseTurn.bind(model) } : {}),
    async *stream(request: Parameters<HarnessModel['stream']>[0]) {
      const { reasoning: _sessionReasoning, systemPrompt: _persona, systemPromptCachePrefixLength: _prefix,
        hostedTools: _hosted, finalOutput: _output, ...summaryRequest } = request
      // Apply the same file/generated-image restrictions before converting
      // tool roles to ordinary messages for a different provider.
      const messages = projectHistoricalToolImages(request).messages.flatMap((message): HarnessModelMessage[] => {
        const content = message.content.flatMap((part): HarnessContentPart[] => {
          if (part.type === 'text') return part.text.trim().length > 0 ? [part] : []
          if (part.type === 'image') return [part]
          return [{ type: 'text', text: `[${part.type}: ${part.name ?? part.source.mediaType ?? part.type}]` }]
        })
        if (message.toolCalls?.length) content.push({ type: 'text', text: JSON.stringify(message.toolCalls) })
        if (message.toolResult) content.unshift({ type: 'text', text: JSON.stringify(message.toolResult) })
        if (content.length === 0) return []
        return [{ role: message.role === 'tool' || message.role === 'system' ? 'user' : message.role, content }]
      })
      const reasoning = tier === 'default' ? undefined : projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
        ...selection, tier, modelCapability: resolveMainModelReasoningCapability(selection),
      }))
      yield* model.stream({ ...summaryRequest, ...(language && { systemPrompt: language }), messages, turnStartMessageIndex: messages.length, context: [], tools: [],
        ...(selection.apiProvider === sessionRoute.apiProvider && selection.model === sessionRoute.model
          ? summaryImageCompressionHint(request, selection.apiProvider, selection.model) : {}),
        cacheHint: createModelCacheHint({ cacheIdentity: `${request.sessionId}:compaction`, systemPrompt: language, messages, tools: [] }),
        ...(reasoning === undefined ? {} : { reasoning }) })
    },
  })
}

function adaptSummaryImages(request: HarnessModelRequest, config: Readonly<ProviderConfig>): HarnessModelRequest {
  if (!request.messages.some(message => message.content.some(part => part.type === 'image'))) return request
  const live = config.liveModelOverrides?.()
  const support = resolveProviderPromptImageSupport({
    enabled: true, provider: config.provider, endpoint: config.baseUrl, model: config.model,
    capabilityOverride: live?.image ?? config.visionCapabilityOverride ?? config.modelCapabilityOverrides?.image,
    mediaTypesOverride: live?.mediaTypes ?? config.visionMediaTypesOverride,
  })
  const messages = request.messages.map(message => ({
    ...message,
    content: message.content.map((part): HarnessContentPart => {
      if (part.type !== 'image') return part
      const mime = part.source.mediaType
      if (support.capability === 'supported' && mime && support.mediaTypes?.some(type => type === mime)
          && [live, config.modelCapabilityOverrides].every(override => override?.image !== 'unsupported'
            && (!override?.mediaTypes || override.mediaTypes.some(type => type === mime)))) return part
      return { type: 'text', text: `[图片未提供给摘要模型：${part.name ?? mime ?? 'image'}]` }
    }),
  }))
  return { ...request, messages }
}

type CompactionProviderManager = Pick<ProviderManager,
  'configureForExecutionRoute' | 'getSessionContextHistoryOwnership'
  | 'acquireHarnessCoreSessionModelLease' | 'destroyAll'>

interface CompactionModelDependencies {
  loadConfig: () => AppConfig
  resolveApiProviderConfig: typeof resolveApiProviderConfig
  createProviderManager: () => CompactionProviderManager
}

export interface HbsHarnessCoreCompactionModel {
  readonly model: HarnessModel
  readonly sampled?: () => boolean
  release(): void
}

export class HbsHarnessCoreCompactionModelError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HbsHarnessCoreCompactionModelError'
  }
}

function isGoogleSummaryProvider(provider: string | undefined): boolean {
  const normalized = provider?.trim().toLowerCase()
  return normalized === 'google' || normalized === 'google-vertex'
}

/** One-shot summary sessions never chain `previous_interaction_id`; prefer stateless GenerateContent unless Interactions was explicitly selected. */
function withStatelessGoogleSummaryProtocol(config: ProviderConfig): ProviderConfig {
  if (!isGoogleSummaryProvider(config.provider) || config.openaiProtocol === 'google_interactions') return config
  const applyProtocol = (target: ProviderConfig): ProviderConfig => (
    !isGoogleSummaryProvider(target.provider) || target.openaiProtocol === 'google_interactions'
      ? target
      : { ...target, openaiProtocol: 'google_generate_content' }
  )
  const routing = config.credentialRouting
  if (!routing) return applyProtocol(config)
  const wrapSelection = (selection: ReturnType<typeof routing.select>) => (
    selection ? { ...selection, config: applyProtocol(selection.config) } : selection
  )
  return {
    ...applyProtocol(config),
    credentialRouting: {
      get staticSingleCredential() { return routing.staticSingleCredential },
      ...(routing.onSampling ? { onSampling: () => routing.onSampling?.() } : {}),
      ...(routing.onFailure ? { onFailure: (failedConfig, event) => routing.onFailure?.(failedConfig, event) } : {}),
      ...(routing.unavailable ? { unavailable: () => routing.unavailable!() } : {}),
      select: (exclude) => wrapSelection(routing.select(exclude)),
      ...(routing.selectForLegacyContinuation
        ? { selectForLegacyContinuation: (exclude) => wrapSelection(routing.selectForLegacyContinuation!(exclude)) }
        : {}),
    },
  }
}

/** A separately configured summary route cannot rebind the live answer Provider. */
export function createHbsHarnessCoreCompactionModel(
  input: Readonly<{
    sessionId: string
    regex?: SessionRegexRuntime | undefined
    summaryModel: NonNullable<RuntimeContextCompactionPolicy['summaryModel']>
  }>,
  dependencies: Readonly<CompactionModelDependencies> = {
    loadConfig,
    resolveApiProviderConfig,
    createProviderManager: () => new ProviderManager(),
  },
): HbsHarnessCoreCompactionModel {
  const selection = { ...input.summaryModel }
  const providerSessionId = `${input.sessionId}:summary:${randomUUID()}`
  let manager: CompactionProviderManager | undefined
  let summaryConfig: ProviderConfig | undefined
  let lease: ReturnType<CompactionProviderManager['acquireHarnessCoreSessionModelLease']> | undefined
  let regex: SessionRegexRuntime | undefined
  let released = false
  let authorized: (() => boolean) | undefined
  let sampled = false
  let pooled = false
  const fail = (code: string, message: string): never => {
    throw new HbsHarnessCoreCompactionModelError(code, message)
  }
  const acquireModel = () => {
    if (released) return fail('compaction_model_lease_released', 'The summary model lease has ended.')
    if (authorized && !authorized()) return fail('compaction_route_revoked', '辅助压缩模型配置已变更。')
    if (lease?.model) return lease.model
    const route = resolveExecutionRoute(selection)
    if (!route || route.kind !== 'direct_model') {
      if (selection.auxiliary === true) return fail('compaction_auxiliary_unavailable', '辅助压缩模型不可用，请检查能力路由。')
      return fail('compaction_model_route_unsupported', 'The selected summary model does not expose direct model sampling.')
    }
    const config = dependencies.loadConfig()
    if (selection.auxiliary === true) {
      const stamp = routeStamp(config, route.providerId)
      authorized = () => {
        const live = dependencies.loadConfig()
        const keys = Array.isArray(selection.auxiliaryScopes) ? selection.auxiliaryScopes.filter((key): key is string => typeof key === 'string') : []
        const binding = conversationRouting(live, 'compaction', keys)
        const target = selection.localSession && binding.localOnly ? { provider: route.providerId, modelId: selection.model } : binding.plan?.targets[0]
        return !!target && target.provider === route.providerId && target.modelId === selection.model
          && binding.localOnly === selection.localOnly && stamp === routeStamp(live, route.providerId)
          && !inspectAuxiliaryTarget(live, target, binding.localOnly).reason
      }
      if (!authorized()) return fail('compaction_route_revoked', '辅助压缩模型不可用，请检查能力路由。')
    }
    let providerConfig = dependencies.resolveApiProviderConfig(route.providerId, selection.model, config, providerSessionId)
    if (!providerConfig) {
      return fail('compaction_model_provider_not_configured', `The summary Provider ${route.providerId} is not configured.`)
    }
    if (authorized) {
      try { providerConfig = guardAuxiliaryProvider(providerConfig, selection.localOnly === true, authorized) }
      catch { return fail('compaction_route_revoked', '辅助压缩模型不可用，请检查能力路由。') }
      if (providerConfig.credentialRouting) {
        pooled = true
        providerConfig.credentialRouting.onSampling = () => { sampled = true }
      }
    }
    providerConfig = withStatelessGoogleSummaryProtocol(providerConfig)
    regex = input.regex?.withContext({ modelId: selection.model, backendType: route.backendType,
      apiProvider: route.providerId, isRemoteProvider: isRemoteModelEndpoint({ provider: route.providerId, baseUrl: providerConfig.baseUrl }) })
    manager ??= dependencies.createProviderManager()
    summaryConfig = providerConfig
    manager.configureForExecutionRoute(route, { providerConfig, sessionId: providerSessionId, persistedState: null })
    if (manager.getSessionContextHistoryOwnership(providerSessionId) !== 'host_full') {
      return fail('compaction_model_history_unsupported', 'The summary model requires Host-owned history.')
    }
    lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: providerSessionId, executionRoute: route, model: selection.model })
    if (!lease.model) {
      const error = lease.error?.type === 'error' ? lease.error : undefined
      return fail(error?.code ?? 'compaction_model_unavailable', error?.content ?? 'The selected summary model is unavailable.')
    }
    return lease.model
  }
  return Object.freeze({
    ...(selection.auxiliary === true && { sampled: () => sampled }),
    model: Object.freeze({
      async *stream(request: Parameters<HarnessModel['stream']>[0]) {
        sampled = false
        if (request.sessionId !== input.sessionId) return fail('compaction_model_session_mismatch', 'The summary request belongs to another session.')
        request.signal.throwIfAborted()
        const model = acquireModel()
        const target = { ...adaptSummaryImages(request, summaryConfig!), sessionId: providerSessionId, modelId: selection.model }
        const stream = regex ? regex.stream(model, target) : model.stream(target)
        if (!authorized) return yield* stream
        sampled = !pooled
        for await (const event of stream) {
          if (event.type === 'done' && !authorized()) return fail('compaction_route_revoked', '辅助压缩模型配置已变更。')
          yield event
        }
      },
    }),
    release() {
      if (released) return
      released = true
      try {
        lease?.release()
      } finally {
        manager?.destroyAll()
      }
    },
  })
}

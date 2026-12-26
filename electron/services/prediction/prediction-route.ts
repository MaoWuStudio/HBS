// SPDX-License-Identifier: MPL-2.0
import { decideProviderModel } from '../providers/catalog/model-admission'
import { readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import type { EffectivePredictionSettings } from '@shared/agents/predictionPolicy'
import type { InstructionPredictionFallbackModel, InstructionPredictionModelSelection } from '@shared/agents/instructionPrediction'
import type { InstructionPredictionDependencies } from './instruction-prediction-service'
import type { ProviderConfig } from '../ai/types'
import { hydrateSessionExecutionRoute } from '../harness/model-adapters/chat-route-and-provider-state'
import { conversationRouting, conversationScopeKeys, inspectAuxiliaryTarget, routeStamp } from '../providers/auxiliary-models'
import { guardAuxiliaryProvider } from '../providers/auxiliary-admission'
import { readModelDirectory } from '../providers/catalog/model-directory'
import { withSessionPromptCache } from '../routing/session-prompt-cache'
import {
  resolveExecutionRoute,
  type DirectModelExecutionRoute,
} from '@shared/providers/executionRoute'

export function resolvePredictionExecutionRoute(
  input: Readonly<{
    sessionId?: string | null
    workspacePath?: string | null
    secretaryKeys?: readonly string[]
    dictation?: boolean
    fallbackModel?: InstructionPredictionFallbackModel | null
    settings: EffectivePredictionSettings
  }>,
  deps: InstructionPredictionDependencies,
  providerSessionId: string,
): {
  readonly ok: true
  readonly route: DirectModelExecutionRoute
  readonly providerConfig: ProviderConfig
  readonly modelId: string
  readonly modelUsed: InstructionPredictionModelSelection
  readonly assertRouteCurrent?: () => void
} | {
  readonly ok: false
  readonly code: string
  readonly message: string
} {
  const config = deps.loadConfig()
  const { settings } = input
  const keys = input.secretaryKeys ?? conversationScopeKeys(input.sessionId, input.workspacePath)
  const configured = conversationRouting(config, 'prediction', keys)
  const localOnly = settings.localOnly || configured.localOnly
  const layer = settings.sources.route
  const scoped = configured.source && (!layer || keys.indexOf(configured.source) >= keys.indexOf(layer))
  const mode = scoped && !input.dictation ? 'configured' : settings.route
  const auxiliary = mode === 'configured' || mode === 'auxiliary' ? configured.plan : undefined
  if (mode === 'auxiliary' && !auxiliary) {
    return { ok: false, code: 'prediction_auxiliary_unavailable', message: '请先在能力路由中指定辅助预测模型。' }
  }
  if (mode === 'dedicated' && !settings.modelSelection) {
    return { ok: false, code: 'prediction_explicit_model_unavailable', message: '请先选择预测专用模型。' }
  }
  const explicitModel = mode === 'session' || mode === 'configured' && configured.mode === 'session' ? null : settings.modelSelection

  const tryCandidate = (candidate: {
    backendType?: string
    apiProvider?: string
    model?: string
  }): {
    route: DirectModelExecutionRoute
    providerConfig: ProviderConfig
    modelId: string
    modelUsed: InstructionPredictionModelSelection
    assertRouteCurrent: () => void
  } | null => {
    const resolved = resolveExecutionRoute(candidate)
    if (!resolved || resolved.kind !== 'direct_model') return null
    const modelId = (candidate.model ?? resolved.modelId)?.trim()
    if (!modelId) return null
    const entry = config.providers[resolved.providerId]
    if (entry && !decideProviderModel(resolved.providerId, entry, modelId).available) return null
    const channelConfig = input.sessionId && !explicitModel && !auxiliary
      ? withSessionPromptCache(config, resolved.providerId, modelId, deps.getSessionMetadata(input.sessionId))
      : config
    const providerConfig = deps.resolveApiProviderConfig(resolved.providerId, modelId, channelConfig, providerSessionId)
    if (!providerConfig) return null
    const stamp = routeStamp(config, resolved.providerId, modelId)
    const current = () => {
      const live = deps.loadConfig()
      return stamp === routeStamp(live, resolved.providerId, modelId)
        && JSON.stringify(configured) === JSON.stringify(conversationRouting(live, 'prediction', keys))
        && (!auxiliary?.targets[0] || !inspectAuxiliaryTarget(live, auxiliary.targets[0], localOnly).reason)
    }
    let guarded: ProviderConfig
    try { guarded = guardAuxiliaryProvider(providerConfig, localOnly, current) } catch { return null }
    return {
      route: resolved,
      providerConfig: guarded,
      assertRouteCurrent() { if (!current()) throw new Error(auxiliary ? '辅助预测模型配置已变更。' : '预测模型配置已变更。') },
      modelId,
      modelUsed: { provider: resolved.providerId, model: modelId },
    }
  }

  if (auxiliary) {
    const target = auxiliary.targets[0]
    if (target && !inspectAuxiliaryTarget(config, target, localOnly).reason) {
      const matched = tryCandidate({ backendType: 'native_agent', apiProvider: target.provider, model: target.modelId })
      if (matched) return { ok: true, ...matched }
    }
    return { ok: false, code: 'prediction_auxiliary_unavailable', message: '辅助预测模型不可用，请检查能力路由。' }
  }
  if (explicitModel) {
    const matched = tryCandidate({
      backendType: 'native_agent',
      apiProvider: explicitModel.provider,
      model: explicitModel.model,
    })
    if (matched) return { ok: true, ...matched }
    return {
      ok: false,
      code: 'prediction_explicit_model_unavailable',
      message: `预测专用模型（${explicitModel.provider} / ${explicitModel.model}）当前未配置可用凭据，请在设置中检查或改回跟随会话模型。`,
    }
  }

  if (input.sessionId) {
    const metadata = deps.getSessionMetadata(input.sessionId)
    const preferred = !input.fallbackModel?.model && !input.fallbackModel?.provider && !input.fallbackModel?.backendType
      ? readPreferredSessionExecutionRoute(metadata) : null
    const hydrated = preferred ?? hydrateSessionExecutionRoute(
      {
        backendType: input.fallbackModel?.backendType,
        apiProvider: input.fallbackModel?.provider,
        model: input.fallbackModel?.model,
      },
      metadata,
    )
    const matched = tryCandidate(hydrated)
    if (matched) return { ok: true, ...matched }
    if (hydrated.apiProvider || hydrated.model || metadata?.preferredModelId || metadata?.preferredApiProvider) {
      return { ok: false, code: 'prediction_session_model_unavailable', message: '会话模型不可用，请检查模型与渠道。' }
    }
  }

  if (input.fallbackModel?.model || input.fallbackModel?.provider) {
    const matched = tryCandidate({
      backendType: input.fallbackModel.backendType ?? 'native_agent',
      apiProvider: input.fallbackModel.provider,
      model: input.fallbackModel.model,
    })
    if (matched) return { ok: true, ...matched }
  } else if (input.sessionId && !input.secretaryKeys && !input.dictation && !input.fallbackModel?.backendType) {
    // A newly populated session may not have a route yet. Never substitute
    // a channel for a bound route or guess between configured defaults.
    const uniqueDefault = (settings: typeof config) => {
      const matches = readModelDirectory(settings).filter(row => row.visible && row.automatic
        && row.capabilities.includes('chat') && settings.providers[row.provider]?.defaultModel === row.model
        && (!localOnly || row.source === 'local'))
      return matches.length === 1 ? matches[0] : undefined
    }
    const target = uniqueDefault(config)
    if (target) {
      const matched = tryCandidate({ backendType: 'native_agent', apiProvider: target.provider, model: target.model })
      if (matched) return { ok: true, ...matched, assertRouteCurrent() {
        matched.assertRouteCurrent()
        if (uniqueDefault(deps.loadConfig())?.identity !== target.identity) throw new Error('预测模型配置已变更。')
      } }
    }
  }

  return {
    ok: false,
    code: 'prediction_model_not_configured',
    message: '尚未找到可用于预测的模型，请在「设置 → 会话与发送」指定预测专用模型，或先选择可用的对话模型。',
  }
}

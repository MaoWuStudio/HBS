// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { EffectivePredictionSettings } from '@shared/agents/predictionPolicy'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { estimateRuntimePromptTokens } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { resolveMainModelReasoningCapability } from '../providers/capabilities/main-context-capability-registry'
import { projectHbsHarnessReasoningOptions } from '../harness/model-adapters/harness-reasoning'
import { SessionRegexRuntime } from '../harness/regex/session-regex-runtime'
import { inheritRegexVault, releaseRegexVault } from '../harness/regex/session-regex-vaults'
import { resolveHostEffectiveRegexPacks } from '../config/regex-rules-settings'
import { hasInitializedDatabase } from '../persistence/database/app-database'
import { credentialScope } from '../ai/provider-manager-credential-routing'
import { observeProviderRequestManifests } from '../providers/protocol/provider-request-manifest-observer'
import type { PredictionUsage } from '../persistence/prediction-usage'
import type { InstructionPredictionDependencies } from './instruction-prediction-service'
import type { inspectPredictionPrefix } from './prediction-prefix'
import type { resolvePredictionExecutionRoute } from './prediction-route'

type Target = Extract<ReturnType<typeof resolvePredictionExecutionRoute>, { ok: true }>
type SampleInput = {
  media?: import('@hongbaoshu/harness-core').HarnessContentPart
  target: Target
  settings: EffectivePredictionSettings
  providerSessionId: string
  sessionId?: string | null
  workspacePath?: string | null
  systemPrompt: string
  userPrompt: string
  signal: AbortSignal
  cacheKey?: string
  maxOutputTokens?: number
  profile?: boolean
  dictation?: boolean
  plugin?: boolean
  snapshot?: ReturnType<typeof inspectPredictionPrefix>['snapshot']
  assertCurrent: () => void
}

export function predictionFailure(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return 'cancelled'
  switch (error instanceof Error && error.message) {
    case 'usage_budget': return 'budget'
    case 'prediction_stale': return 'stale'
    case 'prediction_disabled': return 'disabled'
    default: return 'failed'
  }
}

export function preparePredictionSample(input: SampleInput) {
  const { target, settings, providerSessionId, snapshot } = input
  const capability = resolveMainModelReasoningCapability({
    backendType: target.route.backendType,
    apiProvider: target.route.providerId,
    model: target.modelId,
    endpoint: target.providerConfig.baseUrl,
  })
  const reasoningConfig = createReasoningRuntimeConfig({
    backendType: target.route.backendType,
    provider: target.providerConfig.provider,
    apiProvider: target.route.providerId,
    model: target.modelId,
    endpoint: target.providerConfig.baseUrl,
    modelCapability: capability,
    tier: settings.reasoning === 'auto' ? (settings.resources === 'quality' ? 'mid' : 'low') : settings.reasoning,
  })
  const projectedReasoning = projectHbsHarnessReasoningOptions(reasoningConfig)
  const reasoning = projectedReasoning === undefined
    ? undefined
    : Object.freeze({
        ...projectedReasoning,
        ...(projectedReasoning.budgetTokens === undefined
          ? {}
          : { budgetTokens: Math.min(projectedReasoning.budgetTokens, 1_024) }),
        summary: 'none' as const,
      })
  // Sign in with ChatGPT (openai-codex) rejects max_output_tokens unless explicitly configured.
  const maxOutputTokens = input.dictation && input.maxOutputTokens !== undefined
    ? Math.min(input.maxOutputTokens, target.providerConfig.maxTokens ?? input.maxOutputTokens)
    : target.providerConfig.provider === 'openai-codex'
    ? target.providerConfig.maxTokens
    : reasoning?.enabled && input.maxOutputTokens !== undefined
      ? Math.max(input.maxOutputTokens + 512, (reasoning.budgetTokens ?? 0) + input.maxOutputTokens)
      : input.maxOutputTokens ?? target.providerConfig.maxTokens


  const turnId = 'pred-' + randomUUID()
  const base = snapshot ? {
    ...snapshot.prefix,
    trailingUserInstruction: [input.systemPrompt, input.userPrompt].join('\n\n'),
  } : {
    systemPrompt: input.systemPrompt,
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: input.userPrompt }, ...input.media ? [input.media] : []] }],
    context: [], tools: [],
    cacheHint: { key: input.cacheKey ?? turnId, stablePrefixMessageCount: 0 },
  }
  const request: HarnessModelRequest = {
    ...base, sessionId: providerSessionId, turnId, modelId: target.modelId,
    ...(reasoning && { reasoning }), ...(maxOutputTokens !== undefined && { maxOutputTokens }), signal: input.signal,
  }
  const estimate = estimateRuntimePromptTokens(JSON.stringify(base), target.modelId)
  const allowed = (usage?: Pick<PredictionUsage, 'blocked'>) => (!settings.inputBudget || estimate <= settings.inputBudget)
    && !usage?.blocked(estimate, maxOutputTokens)
  return { input, request, estimate, allowed }
}

export async function samplePrediction(sample: ReturnType<typeof preparePredictionSample>, deps: InstructionPredictionDependencies, usage: PredictionUsage) {
  const { input, request, estimate } = sample
  const { target, providerSessionId, snapshot, signal } = input
  const check = () => {
    signal.throwIfAborted()
    target.assertRouteCurrent?.()
    input.assertCurrent()
    if (snapshot && !snapshot.current()) throw new Error('prediction_stale')
  }
  check()
  if (!sample.allowed(usage)) throw new Error('usage_budget')
  const manager = deps.createProviderManager()
  let lease: ReturnType<typeof manager.acquireHarnessCoreSessionModelLease> | undefined
  const pool = target.providerConfig.credentialRouting
  const providerConfig = pool && snapshot ? { ...target.providerConfig, credentialRouting: {
    ...pool,
    select(excluded: readonly string[]) {
      check()
      const chosen = pool.select(excluded)
      if (chosen && credentialScope(chosen.config) !== snapshot.credential) throw new Error('prediction_stale')
      return chosen
    },
  } } : target.providerConfig
  let receipt: string | undefined
  const stop = snapshot && observeProviderRequestManifests(request.cacheHint, manifest => { receipt = snapshot.compare(manifest) })
  try {
    manager.configureForExecutionRoute(target.route, { providerConfig, sessionId: providerSessionId, persistedState: null })
    lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: providerSessionId, executionRoute: target.route, model: target.modelId })
    if (!lease.model) throw new Error('prediction_model_lease_unavailable')
    const base = lease.model
    if (snapshot && input.sessionId) inheritRegexVault(providerSessionId, input.sessionId)
    const regex = new SessionRegexRuntime(providerSessionId, {
      sceneIds: input.plugin ? ['chat', 'plugin'] : ['chat'], workspacePath: input.workspacePath ?? undefined,
      apiProvider: target.modelUsed.provider, modelId: target.modelId, backendType: target.route.backendType,
      isRemoteProvider: !!pool || !isLoopbackProviderEndpoint(providerConfig.baseUrl),
    }, hasInitializedDatabase() ? resolveHostEffectiveRegexPacks() : undefined)
    const structured = !input.profile && !input.dictation && lease.model.capabilities?.finalOutputJsonSchema
    const wire: HarnessModelRequest = structured ? { ...request, finalOutput: {
      name: 'prediction', jsonSchema: { type: 'object', properties: { candidates: { type: 'array', items: { type: 'string' } } },
        required: ['candidates'], additionalProperties: false }, ...(snapshot && { toolMode: 'available' as const }),
    } } : request
    let text = ''
    let parsed = ''
    let toolRequested = false
    // Editable instructions are projected too. Keep the original full system prefix
    // in its original position. In that mode our instructions live in the trailing text.
    const protect = (content: string) => regex.userInput({ message: [{ type: 'text', text: content }] })
    const user = protect(wire.trailingUserInstruction ?? input.userPrompt)
    const userText = user.message.flatMap(item => item.type === 'text' ? [item.text] : []).join('')
    const system = !snapshot ? regex.project({ ...wire, context: [], messages: [], trailingUserInstruction: input.systemPrompt }) : undefined
    const protectedWire: HarnessModelRequest = { ...wire,
      ...(snapshot ? { trailingUserInstruction: userText } : {
        systemPrompt: system?.trailingUserInstruction,
        messages: [{ role: 'user' as const, content: [...user.message, ...input.media ? [input.media] : []] }],
      }),
      context: [...wire.context, ...user.context, ...system?.context ?? []],
    }
    const model = {
      stream(projected: HarnessModelRequest) {
        const { systemPrompt, context, tools, messages, trailingUserInstruction, finalOutput } = projected
        const projectedEstimate = Math.max(estimate, estimateRuntimePromptTokens(JSON.stringify({
          systemPrompt, context, tools, messages, trailingUserInstruction, finalOutput,
        }), target.modelId))
        if (input.settings.inputBudget && projectedEstimate > input.settings.inputBudget
          || usage.blocked(projectedEstimate, request.maxOutputTokens)) throw new Error('usage_budget')
        return usage.model(base, { ...target.modelUsed, pooled: !!pool, estimatedInput: projectedEstimate,
          maxOutput: request.maxOutputTokens, assertCurrent: check }).stream(projected)
      },
    }
    const started = performance.now()
    let cached: number | undefined
    let used: number | undefined
    for await (const event of regex.stream(model, protectedWire)) {
      signal.throwIfAborted()
      if (event.type === 'usage') {
        cached = event.usage.cachedInputTokens ?? cached
        used = event.usage.inputTokens ?? used
      }
      if (event.type === 'error') throw new Error(event.code === 'usage_budget' ? 'usage_budget' : event.message)
      if (event.type === 'tool_call' || event.type === 'tool_call_delta') toolRequested = true
      if (event.type === 'text_delta') text += event.delta
      if (event.type === 'final_output') parsed = regex.vault.rehydrateText(JSON.stringify(event.value)).text
    }
    check()
    if (toolRequested) throw new Error('预测只接受候选文本，未执行任何工具。')
    const duration = Math.round(performance.now() - started)
    return { text: text || parsed, receipt, duration, used,
      cache: cached === undefined ? '渠道未报告缓存命中' : '渠道回报缓存读取 ' + cached + ' Token' }
  } finally {
    stop?.()
    releaseRegexVault(providerSessionId)
    try { lease?.release() } finally { manager.destroyAll() }
  }
}

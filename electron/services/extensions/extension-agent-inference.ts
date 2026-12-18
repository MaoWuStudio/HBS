// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, type HarnessExternalContext, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { HbsExtensionAgentTurnRequest } from '@hongbaoshu/frontend-api/plugin'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { executableSources, readModelDirectory, resolveModelTier } from '../providers/catalog/model-directory'
import { buildProviderModelSources } from '../providers/catalog/provider-model-catalog-sources'
import { isOfficialMiniMaxEndpoint } from '@shared/providers/capabilities/minimax'
import { capabilityPlan } from '@shared/providers/auxiliaryRouting'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { discoverChatEnvironmentMcpCapabilities } from '../chat/context/chat-environment-capability-projection'
import { resolveApiProviderConfig } from '../chat/providers/api-provider-config'
import { guardAuxiliaryProvider } from '../providers/auxiliary-admission'
import { originalPluginTarget } from '../providers/auxiliary-models'
import type { ProviderConfig } from '../ai/types'
import { projectMainReasoningRuntimeConfig } from '../chat/providers/main-reasoning-runtime-config'
import { resolveMainModelReasoningCapability } from '../providers/capabilities/main-context-capability-registry'
import { projectHbsHarnessReasoningOptions } from '../harness/chat/hbs-harness-reasoning'
import { ProviderManager } from '../ai/provider-manager'
import { loadConfig } from '../config/config-store'
import { captureUsageContext, meterModel } from '../persistence/agent-usage-observer'
import { getDb } from '../persistence/database/app-database'
import { resolveSessionRuntimeAssemblyForDispatch } from '../harness/agents/agent-runtime-assembly'
import { assembleRuntimeSystemPromptParts } from '../harness/chat/agent-runtime-prompt'
import { buildChatDispatchSystemPromptEnvelope } from '../harness/chat/chat-dispatch-system-prompt-inventory'
import { projectHbsMcpToolDefinition, sessionAllowsMcpTool } from '../harness/chat/hbs-harness-mcp-tools'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../harness/chat/hbs-harness-workspace-runtime-tools'
import { extensionAgentStream, extensionAgentTurnContext, extensionAgentTurnState } from './extension-agent-runtime'

export function extensionModelRoute(request: HbsExtensionAgentTurnRequest, config = loadConfig(), installationId?: string, hostBinding = false) {
  const original = originalPluginTarget(config)
  const fallback = !request.modelTier || (original && config.providers[original.provider]) ? original : undefined
  const provider = fallback?.provider ?? Object.keys(config.providers).find(id => !!config.providers[id].defaultModel)
  const availableTier = !request.modelId && request.modelTier ? resolveModelTier(config, request.modelTier) : undefined
  const settings = storedAuxiliarySettings(config.auxiliaryRouting)
  if (!request.modelId && request.modelTier && settings.modelTiers?.[request.modelTier] && !availableTier) {
    throw new Error('The configured model tier is unavailable.')
  }
  const model = request.modelId || availableTier?.model || fallback?.modelId || (provider && config.providers[provider]?.defaultModel)
  const route = createSessionExecutionRoute({ backendType: 'native_agent', model, ...(model?.startsWith('api_') ? {} : { apiProvider: availableTier?.provider ?? provider }) })
  if (!route?.apiProvider) throw new Error('No native model route is configured.')
  const item = readModelDirectory(config, route.apiProvider).find(model => model.model === route.model)
  const plan = capabilityPlan(settings, { installationId, capability: 'text.generate' })
  if (!item?.available || (request.modelId && !hostBinding && !item.automatic) || !item.capabilities.includes('chat') || plan.reason === 'disabled'
    || plan.localOnly && item.source !== 'local') throw new Error('The selected plugin model is unavailable.')
  // The directory puts off first when allowed, otherwise the lowest supported tier.
  const channel = config.providers[item.provider]
  // Mixed pools are labelled remote. Use the common tiers only when an
  // eligible official endpoint actually participates in this model route.
  const officialMiniMax = item.provider === 'minimax' && channel && !channel.protocolAdapterId
    && (item.source === 'official' || (channel.keyRotationMode === 'round_robin' || channel.keyRotationMode === 'failover')
      && executableSources(item.provider, channel, buildProviderModelSources(item.provider, channel))
        .some(({ config }) => !config.baseUrl || isOfficialMiniMaxEndpoint(config.baseUrl)))
  const thinkingTier = request.thinkingTier ?? (officialMiniMax ? normalizeReasoningTier(item.thinkingTiers?.[0], 'off') : 'off')
  return { ...route, apiProvider: route.apiProvider, thinkingTier }
}

/** Enforce the installation's policy at dispatch too, for both persistent and ephemeral turns.
 * Directory locality identifies the endpoint, not whether its model is a cloud alias. */
export function guardExtensionModel(config: ProviderConfig, routing: unknown, installation: unknown, signal?: AbortSignal) {
  const installationId = typeof installation === 'string' ? installation : undefined
  const plan = capabilityPlan(storedAuxiliarySettings(routing), { installationId, capability: 'text.generate' })
  if (plan.reason === 'disabled') throw new Error('The selected plugin model is unavailable.')
  return plan.localOnly ? guardAuxiliaryProvider(config, true, () => !signal?.aborted) : config
}

export function extensionOutputContract(schema: NonNullable<HbsExtensionAgentTurnRequest['responseJsonSchema']>, native: boolean | undefined) {
  if (native) {
    try {
      assertObjectJsonSchema(schema)
      return { finalOutput: { name: 'plugin_response', jsonSchema: schema, toolMode: 'available' as const } }
    } catch { /* Valid general JSON schemas outside Core's native object subset use the instruction path. */ }
  }
  const context: HarnessExternalContext = { id: 'plugin-response-schema', label: 'JSON output schema',
    content: [{ type: 'text', text: 'Return JSON conforming to this schema.\n' + JSON.stringify(schema) }], metadata: { placement: 'user-turn-tail', extensionResponseSchema: true } }
  return { context }
}

/** No conversation is persisted. Only the host's content-free usage observation survives. */
export async function runEphemeralExtensionInference(id: string, turnId: string, request: HbsExtensionAgentTurnRequest,
  attachments: ChatUserTurnDraftAttachment[], metadata: Record<string, unknown>, signal: AbortSignal, selected: ReturnType<typeof extensionModelRoute>) {
  const route = resolveExecutionRoute(selected)
  if (!route || route.kind !== 'direct_model') throw new Error('Native model route unavailable.')
  const assembly = await resolveSessionRuntimeAssemblyForDispatch(id, { metadata, route: selected, persistMetadata: false, signal })
  if (!assembly?.extensionAgent) throw new Error('Plugin agent assembly unavailable.')
  extensionAgentTurnState(id, turnId)?.scope.assertCurrent()
  const app = loadConfig()
  const resolved = resolveApiProviderConfig(route.providerId, selected.model, app, id, { ...assembly.samplingParameters, ...request.sampling })
  if (!resolved) throw new Error('Plugin model unavailable.')
  const config = guardExtensionModel(resolved, app.auxiliaryRouting, metadata.extensionInstallationId, signal)
  const manager = new ProviderManager()
  let lease: ReturnType<ProviderManager['acquireHarnessCoreSessionModelLease']> | undefined
  try {
    manager.configureForExecutionRoute(route, { sessionId: id, providerConfig: config, persistedState: null })
    lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: id, executionRoute: route, model: selected.model })
    if (!lease.model) throw new Error('Native model unavailable.')
    const reasoningRoute = { ...selected, endpoint: config.baseUrl }
    const { reasoningConfig } = projectMainReasoningRuntimeConfig(reasoningRoute, { modelReasoningCapability: resolveMainModelReasoningCapability(reasoningRoute) })
    const state = extensionAgentTurnState(id, turnId)
    const enabled = isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
    const discovered = enabled && assembly.mcpServerAssets.length ? await discoverChatEnvironmentMcpCapabilities({ mountedAssets: assembly.mcpServerAssets, signal }) : []
    const tools = enabled ? [...projectHbsHarnessWorkspaceToolDefinitions(assembly.permittedTools),
      ...discovered.filter(entry => sessionAllowsMcpTool(entry, assembly.mcpToolRestriction)).map(entry => projectHbsMcpToolDefinition(entry))] : []
    const contract = request.responseJsonSchema && extensionOutputContract(request.responseJsonSchema, lease.model.capabilities?.finalOutputJsonSchema)
    const envelope = buildChatDispatchSystemPromptEnvelope(assembleRuntimeSystemPromptParts(assembly, {}), { personaSections: assembly.promptParts.sections })
    const content: HarnessModelRequest['messages'][number]['content'] = [{ type: 'text', text: request.inputText },
      ...attachments.flatMap(a => a.type === 'image' && a.content && a.mimeType ? [{ type: 'image' as const, name: a.name, source: { type: 'base64' as const, mediaType: a.mimeType, data: a.content } }] : [])]
    signal.throwIfAborted()
    state?.scope.assertCurrent()
    let text = '', completed = false
    const sampling = meterModel(lease.model, captureUsageContext(() => state && ({
      database: getDb(), runId: turnId, rootRunId: turnId, workspacePath: null,
      origin: 'plugin', executor: 'plugin', mode: 'background', trigger: 'unknown', operation: 'plugin_inference',
      packageId: state.scope.packageId, installationId: state.scope.extensionId, appId: state.scope.appId,
    })), { kind: 'inference', provider: route.providerId, model: route.modelId ?? selected.model })
    for await (const event of sampling.stream({ sessionId: id, turnId, requestId: turnId, modelId: selected.model, signal,
      messages: [{ role: 'user', content }], systemPrompt: envelope.systemPrompt,
      ...(envelope.systemPromptCachePrefixLength === undefined ? {} : { systemPromptCachePrefixLength: envelope.systemPromptCachePrefixLength }),
      context: [...extensionAgentTurnContext(id, turnId), ...(contract?.context ? [contract.context] : [])],
      tools, reasoning: projectHbsHarnessReasoningOptions(reasoningConfig), finalOutput: contract?.finalOutput, maxOutputTokens: request.sampling?.maxOutputTokens ?? assembly.samplingParameters?.maxOutputTokens,
      cacheHint: { key: `extension-agent:${id}`, stablePrefixMessageCount: 0 } })) {
      signal.throwIfAborted()
      if (event.type === 'error') throw new Error('Plugin model request failed.')
      if (event.type === 'text_delta') { text += event.delta; extensionAgentStream(id, turnId, { delta: event.delta }) }
      if (event.type === 'tool_call') extensionAgentStream(id, turnId, { toolName: event.call.name })
      if (event.type === 'final_output') text = JSON.stringify(event.value)
      if (event.type === 'usage') state?.usage.set(turnId, event.usage)
      if (event.type === 'done') {
        if (event.outcome || event.nextAction === 'incomplete') throw new Error('Plugin model response incomplete.')
        completed = true
        if (state) state.finishReason = event.finishReason
      }
    }
    if (!completed) throw new Error('Plugin model stream ended before completion.')
    return text
  } finally {
    try { lease?.model?.releaseTurn?.(id, turnId) } finally { lease?.release(); manager.destroyAll() }
  }
}

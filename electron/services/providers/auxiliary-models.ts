// SPDX-License-Identifier: MPL-2.0
import { rankedAutomaticModels, readModelDirectory } from './catalog/model-directory'
import { createHash } from 'node:crypto'
import { isStockPlaceholderAgentRoute, normalizeAgentProfiles, resolveDefaultAgentProfile } from '@shared/agents/agentProfiles'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { auxiliaryTargetIssue, resolveAuxiliaryPlan, resolveConversationChoice, type ConversationTask, type AuxiliaryModel, type AuxiliaryPlan,
  type AuxiliaryTarget, type AuxiliaryTask } from '@shared/providers/auxiliaryRouting'
import type { AppConfig } from '../config/config-store'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'

export function conversationScopeKeys(sessionId?: string | null, workspacePath?: string | null) {
  return [predictionWorkspaceKey(workspacePath), sessionId ? 'session:' + sessionId : ''].filter(Boolean)
}

export function secretaryScopeKeys(id: string, metadata: Readonly<Record<string, unknown>>) {
  if (metadata.secretaryBackground) return []
  switch (metadata.sessionProfile) {
    case 'secretary-chief': return ['secretary', 'secretary:chief']
    case 'secretary-topic': return ['secretary', 'secretary:topic:' + id]
    case 'secretary-specialist': return typeof metadata.specialistId === 'string'
      ? ['secretary', 'secretary:specialist:' + metadata.specialistId] : ['secretary']
    default: return []
  }
}

export function originalPluginTarget(config: Pick<AppConfig, 'agentProfiles' | 'providers'>): AuxiliaryTarget | undefined {
  const profile = resolveDefaultAgentProfile(normalizeAgentProfiles(config.agentProfiles))
  if (profile?.backendType !== 'native_agent') return
  if (isStockPlaceholderAgentRoute(profile)) {
    const directory = readModelDirectory(config)
    if (
      config.providers.anthropic?.defaultModel === profile.model
      || directory.some(item => item.provider === 'anthropic' && item.model === profile.model && item.capabilities.includes('chat'))
    ) {
      return { provider: 'anthropic', modelId: profile.model }
    }
    const fallback = rankedAutomaticModels(config, directory).find(item => item.capabilities.includes('chat'))
    return fallback ? { provider: fallback.provider, modelId: fallback.model } : undefined
  }
  const model = profile.model || (profile.apiProvider && config.providers[profile.apiProvider]?.defaultModel)
  const route = createSessionExecutionRoute({ backendType: profile.backendType, model,
    apiProvider: model?.startsWith('api_') ? undefined : profile.apiProvider })
  if (route?.apiProvider) return { provider: route.apiProvider, modelId: route.model }
}

/** Catalogue reads never acquire a credential or advance the round-robin cursor. */
export function auxiliaryModels(config: Pick<AppConfig, 'providers'>, onlyProvider?: string) {
  return readModelDirectory(config, onlyProvider)
    .filter(entry => entry.capabilities.includes('chat') && !['model_not_selected', 'model_not_allowed'].includes(entry.reason ?? ''))
    .map((entry): AuxiliaryModel => ({
      name: entry.label, provider: entry.provider, modelId: entry.model, channel: config.providers[entry.provider]?.displayName || entry.provider,
      local: entry.source === 'local', supportedTiers: [...entry.thinkingTiers ?? []],
      ...(!entry.visible && entry.available && { hidden: true }),
      ...(entry.reason && { unavailable: entry.reason }),
    }))
}

export function auxiliaryPlan(config: Pick<AppConfig, 'auxiliaryRouting'>, task: AuxiliaryTask, keys: readonly string[] = []) {
  if (config.auxiliaryRouting === undefined) return
  try { return resolveAuxiliaryPlan(storedAuxiliarySettings(config.auxiliaryRouting), task, keys) }
  catch { return { localOnly: true, targets: [] } }
}

export function conversationRouting(config: Pick<AppConfig, 'auxiliaryRouting'>, task: ConversationTask, keys: readonly string[]) {
  try {
    const settings = storedAuxiliarySettings(config.auxiliaryRouting)
    const { choice, source } = resolveConversationChoice(settings, task, keys)
    const plan = resolveAuxiliaryPlan(settings, task, keys)
    return { source, mode: choice.mode, localOnly: !!plan?.localOnly, plan: choice.mode === 'session' ? undefined : plan }
  } catch {
    return { source: '', mode: 'inherit' as const, localOnly: true, plan: { targets: [], localOnly: true } }
  }
}

export function inspectAuxiliaryTarget(config: Pick<AppConfig, 'providers'>, target: AuxiliaryTarget, localOnly: boolean) {
  const model = auxiliaryModels(config, target.provider).find(entry => entry.modelId === target.modelId)
  const reason = auxiliaryTargetIssue(model, target, localOnly)
  return { model, reason }
}

// A short-lived comparison only. No API keys, endpoints or fingerprints enter telemetry.
export function routeStamp(config: Pick<AppConfig, 'providers'>, provider: string, modelId?: string) {
  const entry = config.providers[provider]
  const relevant = (entries?: Record<string, Record<string, unknown>>) => modelId && entries
    ? Object.entries(entries).flatMap(([endpoint, models]) => models && Object.hasOwn(models, modelId) ? [[endpoint, models[modelId]]] : []) : []
  return createHash('sha256').update(JSON.stringify([entry?.authType, entry?.protocolAdapterId, entry?.baseUrl,
    entry?.keyRotationMode, entry?.activeApiKeyId, entry?.activeOAuthCredentialId, entry?.oauthAccounts,
    entry?.apiKeys?.map(item => [item.id, item.apiKey, item.enabled, item.baseUrl]), entry?.apiKey,
    relevant(entry?.visionOverridesByEndpoint), relevant(entry?.capabilityOverridesByEndpoint),
    entry?.openaiProtocol, entry?.modelProtocols, entry?.modelAllowlistMode, entry?.modelAllowlist, entry?.modelPolicy])).digest('hex')
}
export function sameAuxiliaryPlan(left: AuxiliaryPlan | undefined, right: AuxiliaryPlan | undefined) {
  return JSON.stringify(left) === JSON.stringify(right)
}

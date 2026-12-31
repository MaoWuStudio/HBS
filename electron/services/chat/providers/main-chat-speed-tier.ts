// SPDX-License-Identifier: MPL-2.0
import { resolveModelServiceTierRoute, resolveSupportedModelSpeedTiers } from '@shared/providers/modelServiceTier'
import { isModelSpeedTier, type ModelSpeedTier } from '@shared/providers/openaiServiceTier'
import type { ProviderConfig } from '../../ai/types'
import { patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'

/** A host-initiated continuation can outlive the renderer and its per-model preferences. */
export function bindMainChatSpeedTier(
  params: DispatchChatParams,
  config: Readonly<ProviderConfig>,
  metadata: Readonly<Record<string, unknown>> | null,
  parent?: Readonly<Record<string, unknown>> | null,
): ModelSpeedTier | undefined {
  const route = resolveModelServiceTierRoute(config)
  const model = params.model ?? config.model
  if (!route || !model) return undefined
  const tiers = resolveSupportedModelSpeedTiers(model, route)
  if (metadata?.secretaryBackground === true || (metadata?.secretaryBackground === false
    && (params.scheduledDelivery || params.requestId?.startsWith('work-mail:')))) {
    return tiers.includes('standard') ? 'standard' : undefined
  }
  if (params.agentTaskWork && !params.speedTier) {
    const selection = parent?.lastChatSpeedSelection
    if (parent?.secretaryBackground === true || !selection || typeof selection !== 'object'
      || !('model' in selection) || typeof selection.model !== 'string'
      || !('route' in selection) || selection.route !== route || !('tier' in selection)
      || !isModelSpeedTier(selection.tier) || !tiers.includes(selection.tier)
      || !resolveSupportedModelSpeedTiers(selection.model, route).includes(selection.tier)) return undefined
    params = { ...params, speedTier: selection.tier }
  }
  const stored = metadata?.lastChatSpeedSelection
  let previousTier: ModelSpeedTier | undefined
  if (stored && typeof stored === 'object' && 'route' in stored && stored.route === route && 'model' in stored && stored.model === model
      && 'tier' in stored && isModelSpeedTier(stored.tier) && tiers.includes(stored.tier)) {
    previousTier = stored.tier
  }
  if (params.speedTier !== undefined) {
    if (!tiers.includes(params.speedTier)) {
      return undefined
    }
    if (params.speedTier !== previousTier) {
      patchMainSessionMetadataFields(params.sessionId, { set: { lastChatSpeedSelection: { route, model, tier: params.speedTier } } })
    }
    return params.speedTier
  }
  const continuation = params.samplingRetry || params.interruptedContinuation || params.goalContinuation
    || params.runtimeTaskContinuation || params.inboxContinuation || params.orchestratorContinuation
    || params.scheduledDelivery || params.inheritSessionSpeed || params.userMessageId?.startsWith('voice-user-')
    || metadata?.secretaryBackground === false
  return continuation ? previousTier : undefined
}

/** Pure read-only speed tier resolution mirroring a voice-user-* Turn-1 dispatch for prewarm parity. */
export function resolveReadOnlyVoiceChatSpeedTier(input: Readonly<{
  requestedSpeedTier?: ModelSpeedTier | undefined
  model: string
  config: Readonly<ProviderConfig>
  metadata: Readonly<Record<string, unknown>> | null
}>): ModelSpeedTier | undefined {
  const route = resolveModelServiceTierRoute(input.config)
  if (!route || !input.model) return undefined
  const tiers = resolveSupportedModelSpeedTiers(input.model, route)
  if (input.metadata?.secretaryBackground === true) {
    return tiers.includes('standard') ? 'standard' : undefined
  }
  if (input.requestedSpeedTier !== undefined) {
    return tiers.includes(input.requestedSpeedTier) ? input.requestedSpeedTier : undefined
  }
  const stored = input.metadata?.lastChatSpeedSelection
  if (
    stored && typeof stored === 'object'
    && 'route' in stored && stored.route === route
    && 'model' in stored && stored.model === input.model
    && 'tier' in stored && isModelSpeedTier(stored.tier) && tiers.includes(stored.tier)
  ) {
    return stored.tier
  }
  return undefined
}

export function resolveOrchestratorChatSpeedTier(
  requestedSpeedTier: ModelSpeedTier | undefined,
  params: DispatchChatParams,
  config: Readonly<ProviderConfig>,
): ModelSpeedTier | undefined {
  const route = resolveModelServiceTierRoute(config)
  const model = params.model ?? config.model
  if (!route || !model) return undefined
  const tiers = resolveSupportedModelSpeedTiers(model, route)
  if (tiers.length === 0) return undefined
  if (requestedSpeedTier && tiers.includes(requestedSpeedTier)) {
    return requestedSpeedTier
  }
  return 'standard'
}

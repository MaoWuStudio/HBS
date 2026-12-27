// SPDX-License-Identifier: MPL-2.0
import {
  generationParameterState, readGenerationRecord, type GenerationParameterSource, type GenerationRecord,
} from '@shared/contracts/generationParameters'
import { generationScope, type GenerationKind } from '@shared/contracts/generationScopes'
import type { LocalGenerationModel } from '@shared/contracts/localRuntime'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import type { ModalitySettingsSnapshotDto } from '@shared/contracts/modalityRouting'
import type { AppConfig } from '../config/config-store'
import { generationSettingsSnapshot } from '../config/modality-settings'

type Args = Readonly<Record<string, unknown>>
export interface GenerationContext {
  readonly settings: Pick<ModalitySettingsSnapshotDto, 'imageGeneration' | 'videoGeneration' | 'model3dGeneration'>
  readonly profile?: AgentProfile | null | undefined
  readonly metadata?: Args | undefined
}

/** The service already resolved the route. Only merge values for its exact model, never a sibling provider. */
export function prepareGeneration(
  config: AppConfig, kind: GenerationKind, channelId: string, model: string | undefined, request: Args,
  local?: LocalGenerationModel, context?: GenerationContext,
) {
  const settings = context?.settings ?? generationSettingsSnapshot(config)
  const scope = generationScope(kind, settings, context?.profile, context?.metadata)
  const routed = context ? scope.session : scope.global
  const modelSource: GenerationParameterSource = request.provider || request.channelId || request.model ? 'call'
    : routed === 'auto' ? 'auto' : !context ? 'global'
      : scope.sessionSource === 'created' ? 'created'
        : scope.sessionSource !== 'agent' ? 'session' : scope.agentInherited ? 'global' : 'agent'
  const sources: Record<string, GenerationParameterSource> = {}
  const defaults: Record<string, string | number | boolean> = {}
  if ((kind === 'image' || kind === 'video') && model) {
    const state = generationParameterState(kind, { channelId, model }, settings, context?.profile, context?.metadata,
      context ? 'session' : 'global')
    for (const [key, value] of Object.entries(state.values)) {
      if (value == null || request[key] != null || (key === 'seed' && !local)) continue
      if (local?.locked && (key === 'size' && local.size || key === 'resolution' && local.resolution)) continue
      defaults[key] = value
      sources[key] = state.sources[key]!
    }
  }
  function record(values: Args, inputs: string[], result?: GenerationRecord['result']) {
    for (const key of Object.keys(values)) {
      if (request[key] != null) sources[key] = 'call'
      else if (sources[key] === undefined) {
        sources[key] = local && Object.hasOwn(local, key) ? 'local' : 'protocol'
      }
    }
    return readGenerationRecord({ kind, channelId, model, modelSource, parameters: values, sources, inputs, result })
  }
  return { defaults, record }
}

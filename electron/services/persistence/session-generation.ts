// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { inheritSessionSpeechToTextExecution } from './session-modality-preferences'
import { sessionVoiceRoute } from '@shared/contracts/sessionVoiceRoutes'
import { captureGenerationParameters } from '@shared/contracts/generationParameters'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { generationKinds, generationScope, generationUpdate, type GenerationDefaults } from '@shared/contracts/generationScopes'
import type { AppConfig } from '../config/config-store'
import { generationSettingsSnapshot, type PersistedModalitySettings } from '../config/modality-settings'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'

type Metadata = Readonly<Record<string, unknown>> | null | undefined
type Settings = Readonly<PersistedModalitySettings & { agentProfiles?: AgentProfile[] | undefined }>

/** Resolve a tiny, non-identifying preference only for an admitted, matched
 * operation. This never reads the provider inventory or estimates prices. */
export function turnModelPreference(tool: string, config: Settings, metadata: Metadata) {
  const profile = resolveSessionAgentProfile(metadata, config.agentProfiles ?? [])
  function hint(origin: string, choice: unknown) {
    if (!choice || choice === 'auto') return
    const mode = choice === 'off' ? '关闭' : '指定目标'
    const revision = createHash('sha256').update(JSON.stringify([origin, choice])).digest('hex')
    return { text: '本轮模型偏好 · ' + origin + ' · ' + mode, revision }
  }
  if (tool === 'transcribe_media') {
    const route = sessionVoiceRoute(metadata, 'stt')
    if (route) return hint('会话', route)
    const origin = metadata?.speechToTextExecution !== undefined ? '会话' : profile?.speechToTextExecution !== undefined ? '角色' : '全局'
    return hint(origin, inheritSessionSpeechToTextExecution(metadata, config.agentProfiles ?? [], config.voiceSettings?.speechToText?.execution))
  }
  const kind = tool === 'generate_image' ? 'image' : tool === 'generate_video' ? 'video' : tool === 'generate_audio' ? 'audio' : tool === 'generate_3d' ? 'model3d' : undefined
  if (!kind) return
  const scope = generationScope(kind, generationSettingsSnapshot(config), profile, metadata)
  const origin = scope.sessionSource === 'agent' ? scope.agentInherited ? '全局' : '角色'
    : scope.sessionSource === 'created' ? '会话创建时' : '会话'
  return hint(origin, scope.sessionBlocked ? 'off' : scope.session)
}

/** Snapshot model+channel at creation. A later read of a legacy session must never manufacture an initial value. */
export function creationGenerationDefaults(config: Settings, metadata: Metadata): GenerationDefaults {
  const snapshot = generationSettingsSnapshot(config)
  const profile = resolveSessionAgentProfile(metadata, config.agentProfiles ?? [])
  const parameters: NonNullable<GenerationDefaults['parameters']> = {}
  const defaults: GenerationDefaults = { parameters }
  for (const kind of generationKinds) {
    const initial = generationScope(kind, snapshot, profile, metadata)
    const choice = initial.sessionSource === 'legacy' ? initial.session : initial.agent
    if (kind === 'image' || kind === 'video') parameters[kind] = captureGenerationParameters(kind, snapshot, profile, choice)
    if (typeof choice === 'string' || choice.model) defaults[kind] = choice
  }
  return defaults
}

/** Constrain an unbound video request without turning the channel into a saved model choice. */
export function sessionVideoArguments(config: AppConfig, provider?: string, args: Record<string, unknown> = {}) {
  const saved = config.videoGenerationSettings
  if (!provider || saved?.channelId || (saved?.execution && saved.execution !== 'auto')
    || args.channelId !== undefined || args.provider !== undefined || args.model !== undefined) return args
  return { ...args, channelId: provider }
}

/** Derive the same immutable target for tool discovery and dispatch. Only the request copy is changed. */
export function scopedGenerationConfig(
  config: Readonly<AppConfig>, metadata: Metadata,
  profile = resolveSessionAgentProfile(metadata, config.agentProfiles ?? []),
): AppConfig {
  const snapshot = generationSettingsSnapshot(config)
  const scoped = { ...config }
  for (const kind of generationKinds) {
    const route = generationScope(kind, snapshot, profile, metadata)
    const choice = route.sessionBlocked ? 'off' : route.session
    if (typeof choice === 'object' && !choice.model) {
      // Old deployments allowed a channel without a model. Do not borrow a model from another channel.
      if (kind === 'image') scoped.imageGenerationSettings = { execution: choice.channelId, channelId: choice.channelId }
      continue
    }
    const patch = generationUpdate(kind, choice)
    if (patch.imageGeneration) {
      const { channelId, execution, googleModel, openaiModel, metaModel, qwenModel } = patch.imageGeneration
      scoped.imageGenerationSettings = {
        ...config.imageGenerationSettings, execution,
        ...(qwenModel && { qwenModel }), ...(metaModel && { metaModel }), ...(openaiModel && { openaiModel }), ...(googleModel && { googleModel }),
      }
      if (channelId) scoped.imageGenerationSettings.channelId = channelId
      else delete scoped.imageGenerationSettings.channelId
    }
    for (const field of ['videoGeneration', 'model3dGeneration', 'audioGeneration'] as const) {
      const selected = patch[field]
      if (!selected) continue
      const { execution, channelId, model } = selected
      scoped[`${field}Settings`] = { execution, ...(channelId && { channelId }), ...(model && { model }) }
    }
  }
  return scoped
}

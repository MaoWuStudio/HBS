// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechVoices } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel } from '@shared/providers/capabilities/realtimeVoice'
import type { HbsAssistantConversationModels, HbsAssistantHubSnapshot, HbsAssistantProfile } from '@hongbaoshu/frontend-api/plugin'
import { resolveAuxiliaryPlan, resolveConversationChoice, setConversationChoice,
  type AuxiliaryChoice, type AuxiliaryTarget, type ConversationTask } from '@shared/providers/auxiliaryRouting'
import { secretaryVoiceChoice } from '@shared/secretary/secretaryVoice'
import { isLocalLiveChannelId, DEEPSEEK_TTS_VOICES, GOOGLE_TTS_VOICES, OPENAI_TTS_VOICES } from '@shared/contracts/voiceRouting'
import { originalPluginTarget } from '../providers/auxiliary-models'
import { readModelDirectory } from '../providers/catalog/model-directory'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { loadConfig, loadModalitySettings } from '../config/config-store'
import { auxiliarySnapshot, saveAuxiliarySettings } from '../config/auxiliary-routing-settings'
import { record, type Specialist } from './secretary-store'

export function secretaryModelCatalog() {
  const config = loadConfig(['providers', 'agentProfiles'])
  const models: HbsAssistantHubSnapshot['models'][number][] = []
  for (const item of readModelDirectory(config)) {
    if (!item.available || !item.capabilities.includes('chat')) continue
    const { provider, model: modelId, label: name } = item
    const channel = config.providers[provider]?.displayName || provider
    const supportedTiers = item.thinkingTiers ?? []
    models.push({ id: `api_${provider}::${modelId}`, name, channel, modelId, provider, supportedTiers })
  }
  const target = originalPluginTarget(config)
  const appDefault = (target && models.find(item => item.provider === target.provider && item.modelId === target.modelId))
    ?? models.find(item => config.providers[item.provider]?.defaultModel === item.modelId)
  return { models, appDefault: appDefault?.id }
}

export function secretaryRoute(profile: HbsAssistantProfile, specialist: Pick<Specialist, 'model' | 'preferredThinkingTier'> | undefined, catalog: ReturnType<typeof secretaryModelCatalog>) {
  const saved = specialist?.model || profile.defaultModel || catalog.appDefault
  const matched = catalog.models.find(item => item.id === saved)
  const id = matched?.id ?? saved
  const route = createSessionExecutionRoute({ model: id, backendType: 'native_agent' })
  const requestedTier = specialist?.preferredThinkingTier ?? profile.defaultThinkingTier
  const supported = matched?.supportedTiers
  const preferredThinkingTier = requestedTier && (!supported?.length || supported.includes(requestedTier))
    ? requestedTier
    : supported?.[0] ?? requestedTier ?? 'off'
  return { preferredBackendType: 'native_agent', preferredApiProvider: route?.apiProvider,
    preferredModelId: route?.selectionId ?? id, preferredThinkingTier }
}

const targetId = (target: AuxiliaryTarget) => 'api_' + target.provider + '::' + target.modelId

/** The page never receives other scopes, provider secrets or the ability to post a raw policy. */
export function conversationModels(key: string, change: unknown,
  contacts?: readonly { sessionId: string; scope: string }[]): HbsAssistantConversationModels {
  const { settings, models } = auxiliarySnapshot()
  const parent = key === 'secretary' ? [] : ['secretary']
  const keys = [...parent, key]
  const auxiliary = resolveAuxiliaryPlan(settings, 'default')?.targets[0]
  const effective = (task: ConversationTask, selectors: string[]) => {
    const { choice } = resolveConversationChoice(settings, task, selectors)
    if (choice.mode === 'session' || choice.mode === 'original') return 'session'
    const plan = resolveAuxiliaryPlan(settings, task, selectors)
    return plan?.targets[0] ? targetId(plan.targets[0]) : plan ? 'unavailable' : 'session'
  }
  const row = (task: ConversationTask) => {
    const saved = settings.scopes?.[key]?.[task]
    return {
      selection: saved?.target ? targetId(saved.target) : saved?.mode ?? 'parent',
      effective: effective(task, keys), parent: effective(task, parent),
      localOnly: !!resolveConversationChoice(settings, task, keys).choice.localOnly,
    }
  }
  const rows = { prediction: row('prediction'), compaction: row('compaction') }
  if (change !== undefined) {
    if (!record(change) || change.task !== 'prediction' && change.task !== 'compaction'
      || typeof change.selection !== 'string') throw new Error('Invalid assistant model selection.')
    const { task, previous, selection } = change
    if (rows[task].selection !== previous) throw new Error('设置已变化，请重新选择。')
    const prior = settings.scopes?.[key]?.[task]
    let next: AuxiliaryChoice | undefined
    if (selection === 'inherit' || selection === 'session') next = { mode: selection }
    else if (selection !== 'parent') {
      const model = models.find(item => targetId(item) === selection && !item.unavailable && !item.hidden)
      if (!model || rows[task].localOnly && !model.local) throw new Error('当前模型不可用，请重新选择。')
      next = { mode: 'model', target: { provider: model.provider, modelId: model.modelId } }
    }
    if (prior?.localOnly) {
      if (!next) throw new Error('请先调整本机限制。')
      next.localOnly = true
    }
    saveAuxiliarySettings(setConversationChoice(settings, task, key, next), settings)
    return conversationModels(key, undefined, contacts)
  }
  return { ok: true, rows, auxiliary: auxiliary ? targetId(auxiliary) : 'unavailable',
    ...(contacts && { previews: contacts.map(({ sessionId, scope }) => ({
      sessionId, prediction: effective('prediction', ['secretary', scope]), compaction: effective('compaction', ['secretary', scope]),
    })) }),
    localModels: models.filter(item => item.local && !item.unavailable).map(targetId) }
}

export function secretaryVoices() {
  const voice = loadModalitySettings().voice
  if (!voice) return []
  const options = new Map<string, string>()
  for (const channel of Object.values(voice.channels)) {
    if (!channel || isLocalLiveChannelId(channel.channelId) || channel.channelId === 'meta_muse' || isRealtimeChannel(channel.channelId)) continue
    if (!channel.configured || (!channel.supportsLiveVoice && !channel.supportsTextToSpeech)) continue
    const family = channel.channelId === 'google-vertex' ? 'google' : channel.channelId
    if (isSpeechChannel(family)) {
      for (const item of speechVoices[family]) options.set(secretaryVoiceChoice(family, item.id), item.label + ' · ' + family)
      continue
    }
    const voices = family === 'google' ? GOOGLE_TTS_VOICES : family === 'deepseek' ? DEEPSEEK_TTS_VOICES : OPENAI_TTS_VOICES
    for (const item of voices) options.set(secretaryVoiceChoice(family, item.id), item.label + ' · ' + family)
    const custom = family === 'google' ? [voice.live?.googleVoice, voice.textToSpeech.googleVoice]
      : family === 'deepseek' ? [voice.textToSpeech.deepseekVoice] : [voice.live?.openaiVoice, voice.textToSpeech.openaiVoice]
    for (const id of custom) if (id && !options.has(secretaryVoiceChoice(family, id))) options.set(secretaryVoiceChoice(family, id), id + ' · ' + family)
  }
  return Array.from(options, ([id, name]) => ({ id, name }))
}

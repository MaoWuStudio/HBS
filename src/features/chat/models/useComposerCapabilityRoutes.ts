// SPDX-License-Identifier: MPL-2.0
import { useEffect, useReducer, useRef, useState } from 'react'
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import type { AutomaticModalityModels, ModalitySettingsSnapshotDto } from '@shared/contracts/modalityRouting'
import { generationOverride, generationScope, type GenerationChoice } from '@shared/contracts/generationScopes'
import { sessionVoiceRoute, voiceRouteKeys, type SessionVoiceRoute, type VoiceSlot } from '@shared/contracts/sessionVoiceRoutes'
import type { AuxiliaryChoice, AuxiliarySnapshot, ConversationTask } from '@shared/providers/auxiliaryRouting'
import type { RendererSafeSessionMetadata } from '@shared/chat/sessionHostCommands'
import { modalityCache } from '@/features/agent/modalitySettings'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { hydrateSessionIndexEntryMetadata } from '@/store/sessionIndexMetadataHydration'
import { conversationChoice, saveConversationChoice } from '../composer/conversationRouting'
import { ensureMainConversationDraft } from '../composer/prototypeSessionDraft'
import type { useComposerSessionPreset } from '../composer/useComposerSessionPreset'

export type Capability = 'voice' | 'image' | 'video' | 'auxiliary'
export const voiceSlots = ['stt', 'live', 'tts'] as const
export const auxiliaryTasks = ['compaction', 'prediction'] as const
type Input = {
  sessionId: string | null
  preview: boolean
  provider: string | undefined
  chatModel: string | undefined
  workspacePath: string | null | undefined
  preset: ReturnType<typeof useComposerSessionPreset>
  prepare: (() => Promise<string | null> | string | null) | undefined
  main: boolean
}

export function useComposerCapabilityRoutes(open: boolean, { sessionId, workspacePath, preset, prepare, main, preview, provider, chatModel }: Input) {
  const t = usePrototypeText()
  const revision = useAgentConfigurationRevision()
  const bridge = typeof window === 'undefined' ? undefined : window.workbench
  const available = !!bridge?.getModalitySettings && !!bridge.patchSessionState
  const [settings, setSettings] = useState<ModalitySettingsSnapshotDto>()
  const [automatic, setAutomatic] = useState<AutomaticModalityModels | null>()
  const [previewRevision, refreshPreview] = useReducer((n: number) => n + 1, 0)
  const [auxiliary, setAuxiliary] = useState<AuxiliarySnapshot>()
  const [readError, setReadError] = useState('')
  const [auxError, setAuxError] = useState('')
  const auxiliaryUnavailable = t('无法读取辅助模型配置')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const preparing = useRef<string | true | null>(null)
  const current = useRef(sessionId)
  current.current = sessionId
  const [receipt, setReceipt] = useState<{ id: string; metadata: Record<string, unknown> | null }>()
  const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)
  useEffect(() => {
    setError('')
    setReceipt(undefined)
    preparing.current = null
  }, [open])
  useEffect(() => {
    if (!open || !available) return
    let active = true
    const read = () => {
      setReadError('')
      void modalityCache.read('modality', () => bridge.getModalitySettings()).then(
        value => { if (active) setSettings(value) },
        failure => { if (active) { setSettings(undefined); setReadError(message(failure)) } },
      )
    }
    read()
    const unsubscribe = modalityCache.subscribeChanges(read)
    return () => { active = false; unsubscribe() }
  }, [open, available, bridge])
  useEffect(() => {
    setAutomatic(undefined)
    if (!open || !preview || !available || !bridge.previewAutomaticModalityModels) return
    let active = true
    void bridge.previewAutomaticModalityModels(sessionId, provider).then(
      models => { if (active) setAutomatic(models) },
      () => { if (active) setAutomatic(null) },
    )
    return () => { active = false }
  }, [open, preview, available, bridge, sessionId, provider, revision, previewRevision])
  useEffect(() => {
    if (!open || !available) return
    let active = true
    setAuxError('')
    if (!bridge.getAuxiliaryRouting || !bridge.setAuxiliaryRouting) {
      setAuxError(auxiliaryUnavailable)
      return
    }
    void bridge.getAuxiliaryRouting().then(
      value => { if (active) setAuxiliary(value) },
      failure => { if (active) { setAuxiliary(undefined); setAuxError(message(failure)) } },
    )
    return () => { active = false }
  }, [open, available, bridge, revision, auxiliaryUnavailable])

  if (!available || !open) return null
  const metadata = receipt && receipt.id === sessionId ? receipt.metadata : preset.metadata
  const profile = sessionId ? resolveSessionAgentProfile(metadata, preset.profiles) : preset.profile
  const scope = sessionId ? 'session:' + sessionId : ''
  const keys = [predictionWorkspaceKey(workspacePath), scope].filter(Boolean)
  const auxiliaryRoute = (task: ConversationTask) => auxiliary && conversationChoice(auxiliary.settings, task, keys, metadata)
  const generation = (kind: 'image' | 'video') => generationScope(kind, settings?.imageGeneration ? settings : null, profile, metadata)
  const custom = {
    voice: voiceSlots.some(slot => sessionVoiceRoute(metadata, slot) !== undefined),
    image: generation('image').sessionSource === 'override',
    video: generation('video').sessionSource === 'override',
    auxiliary: !!scope && auxiliaryTasks.some(task => auxiliaryRoute(task)?.source === scope),
  }
  const count = Object.values(custom).filter(Boolean).length
  const summary = count ? t('{{count}} 项自定义', { count }) : ''

  const save = async (write: (id: string, valid: () => boolean) => Promise<void>) => {
    if (saving.current || preset.busy) return
    let id = sessionId
    const valid = () => current.current === sessionId || current.current === id
    saving.current = true
    setBusy(true)
    setError('')
    try {
      if (!id) {
        preparing.current = true
        id = await (prepare ? prepare() : main ? ensureMainConversationDraft(t) : null)
        preparing.current = id
      }
      if (!id || !valid()) throw new Error(t('会话或工作区已切换，请在当前输入器重试。'))
      await write(id, valid)
    } catch (failure) {
      preparing.current = null
      if (valid()) setError(message(failure))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }
  const patch = (set: RendererSafeSessionMetadata) => save(async (id, valid) => {
    const result = await bridge.patchSessionState({ sessionId: id, patch: { set }, touchUpdatedAt: true })
    useWorkbenchStore.setState(state => ({ sessions: state.sessions.map(item => item.id === id
      ? hydrateSessionIndexEntryMetadata(item, result.metadata, 'patch') : item) }))
    if (valid()) setReceipt({ id, metadata: result.metadata })
  })
  const saveAuxiliary = (task: ConversationTask, choice: AuxiliaryChoice | undefined) => save(async (id, valid) => {
    if (!auxiliary) throw new Error(auxiliaryUnavailable)
    const saved = await saveConversationChoice(auxiliary.settings, task, 'session:' + id, choice, metadata, valid)
    if (valid()) setAuxiliary(saved)
    if (task === 'compaction') {
      const latest = await bridge.getSessionMetadata(id)
      if (valid()) setReceipt({ id, metadata: latest })
    }
  })
  return {
    settings, profile, metadata, summary, custom, scope, auxiliary, auxiliaryRoute, generation, preparing, automatic, chatModel, refreshPreview,
    busy: busy || preset.busy, readError, auxError, error, clearError: () => setError(''),
    saveVoice: (slot: VoiceSlot, choice: SessionVoiceRoute | null) => patch({ [voiceRouteKeys[slot]]: choice }),
    saveGeneration: (kind: 'image' | 'video', choice: GenerationChoice | null) => patch(generationOverride(kind, choice)),
    saveAuxiliary,
  }
}

// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { normalizeRuntimeContextPolicy, RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY, type RuntimeContextPolicy, type RuntimeContextCompactionPolicy, type CompactionReasoning } from '@shared/runtime/runtimeContextPolicy'
import { persistRendererSessionMetadataPatch } from '@/store/sessionMetadataPatch'
import { useWorkbenchStore, type ModelOption } from '@/store'
import { buildRuntimePolicyFromLedger } from '../context/sessionContextPolicy'
import { ensureMainConversationDraft } from './prototypeSessionDraft'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import type { AuxiliaryChoice, AuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import { conversationChoice, effectiveSummaryChoice, saveConversationChoice } from './conversationRouting'

/** The composer edits the current session policy, retaining other compaction settings. */
export function useComposerCompactionModel(sessionId: string | null, active: boolean, prepareSession: (() => Promise<string | null>) | undefined, mainDraft: boolean, workspacePath?: string | null) {
  const configurationRevision = useAgentConfigurationRevision()
  const uiText = usePrototypeText()
  const [policy, setPolicy] = useState<RuntimeContextPolicy | null>(null)
  const [source, setSource] = useState<{ settings: AuxiliarySettings; metadata?: Record<string, unknown> | null }>()
  const workspace = predictionWorkspaceKey(workspacePath)
  const session = sessionId ? 'session:' + sessionId : ''
  const keys = [workspace, session].filter(Boolean)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const current = useRef(sessionId); current.current = sessionId
  const saving = useRef(false)
  const readGeneration = useRef(0)
  const read = async (id: string) => buildRuntimePolicyFromLedger(await window.workbench.getRuntimeContextLedger({ sessionId: id, detailLevel: 'summary' }))
  useEffect(() => setAnchor(null), [active, sessionId])
  useEffect(() => {
    if (!active) return
    let alive = true
    const generation = ++readGeneration.current
    const isCurrent = () => alive && generation === readGeneration.current
    setBusy(true); setPolicy(null); setSource(undefined); setError(null)
    // A draft has no session override until the user chooses. Its global/profile
    // policy is read through the same Host ledger after creation on save.
    const request = sessionId ? read(sessionId) : Promise.resolve().then(() => Promise.all([window.workbench.getRuntimeContextPolicy(), window.workbench.loadAgentProfiles()])).then(([host, personas]) => normalizeRuntimeContextPolicy({ ...host, ...personas.find(persona => persona.defaultForChat)?.runtimeContextPolicy }))
    const bridge = window.workbench
    const shared = typeof bridge.getAuxiliaryRouting === 'function' && typeof bridge.setAuxiliaryRouting === 'function'
    void Promise.all([request, shared ? bridge.getAuxiliaryRouting() : undefined,
      shared && sessionId ? bridge.getSessionMetadata(sessionId) : undefined]).then(([next, snapshot, metadata]) => {
      if (!isCurrent()) return
      setPolicy(next)
      if (snapshot) setSource({ settings: snapshot.settings, metadata })
    }).catch(failure => { if (isCurrent()) setError(String(failure)) }).finally(() => { if (isCurrent()) setBusy(false) })
    return () => { alive = false }
  }, [active, sessionId, configurationRevision])
  const update = async (change: Partial<RuntimeContextCompactionPolicy>, route?: AuxiliaryChoice | 'parent') => {
    if (saving.current || busy) return
    const startingSession = sessionId
    let targetSession = sessionId
    saving.current = true; setBusy(true); setError(null)
    try {
      const id = sessionId ?? await (prepareSession ? prepareSession() : mainDraft ? ensureMainConversationDraft(uiText) : null)
      targetSession = id
      if (!id) throw new Error('compaction_session_unavailable')
      if (current.current !== startingSession && current.current !== id) throw new Error('compaction_session_changed')
      if (route && source) {
        const saved = await saveConversationChoice(source.settings, 'compaction', 'session:' + id,
          route === 'parent' ? undefined : route, source.metadata, () => current.current === startingSession || current.current === id)
        if (current.current === startingSession || current.current === id) {
          setSource({ settings: saved.settings })
        }
        return
      }
      if (route && typeof window.workbench.setAuxiliaryRouting === 'function') throw new Error('auxiliary_settings_unavailable')
      const [previous, effective] = await Promise.all([window.workbench.getSessionMetadata(id), read(id)])
      if (current.current !== startingSession && current.current !== id) throw new Error('compaction_session_changed')
      const metadata = previous ?? {}
      const compaction = { enabled: true, ...effective.compaction, ...change }
      if (source) {
        // Adjusting reasoning must never pin the current global/workspace choice to this session.
        const prior = normalizeRuntimeContextPolicy(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]).compaction?.summaryModel
        compaction.summaryModel = prior?.auxiliary ? undefined : prior
      }
      if (compaction.summaryModel === undefined) delete compaction.summaryModel
      if (compaction.summaryReasoning === undefined) delete compaction.summaryReasoning
      const nextPolicy = { ...effective, compaction, updatedAt: new Date().toISOString() }
      const result = await persistRendererSessionMetadataPatch({ sessionId: id, previous: metadata, next: { ...metadata, [RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]: nextPolicy }, touchUpdatedAt: true })
      if (result) useWorkbenchStore.setState(state => ({ sessions: state.sessions.map(session => session.id === id ? { ...session, metadata: result.metadata } : session) }))
      if (current.current === id || current.current === startingSession) { readGeneration.current += 1; setPolicy(nextPolicy) }
    } catch (failure) { if (current.current === startingSession || current.current === targetSession) setError(String(failure)) }
    finally { saving.current = false; if (current.current === startingSession || current.current === targetSession) setBusy(false) }
  }
  const pick = (model: ModelOption | undefined) => update({
    summaryModel: model ? { backendType: model.backendType, apiProvider: model.providerId, model: model.modelId } : undefined,
  }, model ? { mode: 'model', target: { provider: model.providerId ?? model.provider, modelId: model.modelId } } : 'parent')
  const setReasoning = (summaryReasoning: CompactionReasoning) => update({ summaryReasoning })
  const resolved = source && conversationChoice(source.settings, 'compaction', keys, source.metadata)
  const routing = resolved && {
    mode: session && resolved.source === session ? resolved.choice.mode : 'parent',
    parent: uiText(workspace ? '跟随工作区' : '跟随全局设置'),
    select: (mode: 'session' | 'inherit' | 'parent') => { void update({}, mode === 'parent' ? mode : { mode }) },
  }
  const summary = source && resolved?.choice.mode !== 'original'
    ? effectiveSummaryChoice(source.settings, keys, source.metadata) : policy?.compaction?.summaryModel
  return { summary, routing, reasoning: policy?.compaction?.summaryReasoning, anchor, setAnchor, busy, error, pick, setReasoning }
}

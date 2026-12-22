// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { useEffect, useRef, useState } from 'react'
import { resolveDefaultAgentProfile, type AgentProfile } from '@shared/agents/agentProfiles'
import { resolveAgentProfileFromIdentity } from '@shared/agents/agentAssetAssembly'
import { extractAgentIdentity, isLocalToolSessionMetadata } from '@shared/agents/agentRuntimeAssembly'
import { useWorkbenchStore, type ModelOption } from '@/store'
import type { ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { hydrateSessionIndexEntryMetadata } from '@/store/sessionIndexMetadataHydration'
import { persistRendererSessionMetadataPatch } from '@/store/sessionMetadataPatch'
import { ensureMainConversationDraft } from './prototypeSessionDraft'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'

/** Select only the persona identity. Model and reasoning remain session execution settings. */
export function useComposerSessionPreset(sessionId: string | null, active: boolean, prepareSession: (() => Promise<string | null>) | undefined, mainDraft: boolean, execution: { model?: ModelOption; thinkingTier: ReasoningTier }) {
  const configurationRevision = useAgentConfigurationRevision()
  const text = usePrototypeText()
  const session = useWorkbenchStore(state => selectSessionById(state, sessionId))
  const [profiles, setProfiles] = useState<AgentProfile[]>([])
  const [metadata, setMetadata] = useState<Record<string, unknown> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const current = useRef(sessionId); current.current = sessionId
  const currentExecution = useRef(execution); currentExecution.current = execution
  const saving = useRef(false)
  const readGeneration = useRef(0)
  useEffect(() => {
    if (!active) return
    let alive = true
    const generation = ++readGeneration.current
    const isCurrent = () => alive && generation === readGeneration.current
    setBusy(true); setError(null); setMetadata(null)
    void Promise.resolve().then(() => Promise.all([window.workbench.loadAgentProfiles(), sessionId ? window.workbench.getSessionMetadata(sessionId) : Promise.resolve(null)]))
      .then(([next, data]) => { if (isCurrent()) { setProfiles(next); setMetadata(data) } })
      .catch(failure => { if (isCurrent()) setError(String(failure)) })
      .finally(() => { if (isCurrent()) setBusy(false) })
    return () => { alive = false }
  }, [active, sessionId, configurationRevision])
  const identity = extractAgentIdentity(metadata?.agentConfig ?? session?.agentConfig)
  const profile = (identity ? resolveAgentProfileFromIdentity(profiles, identity) : undefined) ?? resolveDefaultAgentProfile(profiles)
  const available = !isLocalToolSessionMetadata(metadata ?? session?.metadata)
  const pick = async (id: string) => {
    if (busy || saving.current || !available) return
    const selected = profiles.find(item => item.id === id)
    if (!selected) return
    const startingSession = sessionId
    let target = sessionId
    saving.current = true; setBusy(true); setError(null)
    try {
      target ??= await (prepareSession ? prepareSession() : mainDraft ? ensureMainConversationDraft(text) : null)
      if (!target) throw new Error('session_preset_unavailable')
      if (current.current !== startingSession && current.current !== target) throw new Error('session_preset_changed')
      const previous = await window.workbench.getSessionMetadata(target) ?? {}
      if (current.current !== startingSession && current.current !== target) throw new Error('session_preset_changed')
      const previousAgent = previous.agentConfig && typeof previous.agentConfig === 'object' && !Array.isArray(previous.agentConfig) ? previous.agentConfig as Record<string, unknown> : {}
      const selectedExecution = currentExecution.current
      const currentModel = selectedExecution.model
      const result = await persistRendererSessionMetadataPatch({ sessionId: target, previous,
        next: { ...previous,
          ...(currentModel ? { preferredModelId: currentModel.id, preferredBackendType: currentModel.backendType, ...(currentModel.providerId ? { preferredApiProvider: currentModel.providerId } : {}) } : {}),
          preferredThinkingTier: selectedExecution.thinkingTier,
          agentConfig: { ...previousAgent, id: selected.id, name: selected.name, role: selected.role },
        }, touchUpdatedAt: true })
      if (result) {
        useWorkbenchStore.setState(state => ({ sessions: state.sessions.map(item => item.id === target ? hydrateSessionIndexEntryMetadata(item, result.metadata, 'patch') : item) }))
        if (current.current === startingSession || current.current === target) { ++readGeneration.current; setMetadata(result.metadata) }
      }
    } catch (failure) { if (current.current === startingSession || current.current === target) setError(String(failure)) }
    finally { saving.current = false; if (current.current === startingSession || current.current === target) setBusy(false) }
  }
  return { profiles, profile, metadata, available, busy, error, pick }
}

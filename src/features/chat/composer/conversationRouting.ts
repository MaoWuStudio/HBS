// SPDX-License-Identifier: MPL-2.0
import {
  resolveConversationChoice, resolveAuxiliaryPlan, setConversationChoice,
  type AuxiliaryChoice, type AuxiliarySettings, type ConversationTask,
} from '@shared/providers/auxiliaryRouting'
import { RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY, type RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { useWorkbenchStore } from '@/store'
import { persistRendererSessionMetadataPatch } from '@/store/sessionMetadataPatch'

type Metadata = Record<string, unknown> | null | undefined
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Only a model explicitly stored in session metadata predates the scoped route.
 * Never promote an inherited target from the effective ledger to an override. */
export function previousSummaryChoice(metadata: Metadata): AuxiliaryChoice | undefined {
  const policy = metadata?.[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]
  if (!record(policy) || !record(policy.compaction)) return
  const model = policy.compaction.summaryModel
  if (!record(model) || model.auxiliary === true) return
  const route = createSessionExecutionRoute(model)
  if (route?.backendType === 'native_agent' && route.apiProvider) {
    return { mode: 'model', target: { provider: route.apiProvider, modelId: route.model } }
  }
}

export function conversationChoice(
  settings: AuxiliarySettings, task: ConversationTask, keys: string[], metadata?: Metadata,
) {
  const key = keys.at(-1)
  const legacy = task === 'compaction' && key?.startsWith('session:') && !settings.scopes?.[key]?.compaction
    ? previousSummaryChoice(metadata) : undefined
  const current = legacy && key ? setConversationChoice(settings, task, key, legacy) : settings
  const { choice, source } = resolveConversationChoice(current, task, keys)
  const plan = resolveAuxiliaryPlan(current, task, keys)
  const target = plan?.targets[0]
  return { choice, source, target, followsSession: choice.mode === 'session' || choice.mode === 'original' || !plan }
}

export function effectiveSummaryChoice(
  settings: AuxiliarySettings, keys: string[], metadata?: Metadata,
): RuntimeContextCompactionPolicy['summaryModel'] {
  const { target } = conversationChoice(settings, 'compaction', keys, metadata)
  return target && { backendType: 'native_agent', apiProvider: target.provider, model: target.modelId }
}

async function clearPreviousSummaryModel(sessionId: string, expected: AuxiliaryChoice) {
  const previous = await window.workbench.getSessionMetadata(sessionId)
  const policy = previous?.[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]
  if (!record(policy) || !record(policy.compaction) || policy.compaction.summaryModel === undefined) return
  if (JSON.stringify(previousSummaryChoice(previous)) !== JSON.stringify(expected)) throw new Error('auxiliary_settings_changed')
  const compaction = { ...policy.compaction }
  delete compaction.summaryModel
  const updated = await persistRendererSessionMetadataPatch({
    sessionId, previous, touchUpdatedAt: true,
    next: { ...previous, [RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]: { ...policy, compaction } },
  })
  if (updated) useWorkbenchStore.setState(state => ({
    sessions: state.sessions.map(item => item.id === sessionId ? { ...item, metadata: updated.metadata } : item),
  }))
}

export async function saveConversationChoice(
  settings: AuxiliarySettings, task: ConversationTask, key: string,
  choice: AuxiliaryChoice | undefined, metadata: Metadata, current: () => boolean,
) {
  if (!key) throw new Error('auxiliary_scope_missing')
  const old = settings.scopes?.[key]?.[task]
  const session = task === 'compaction' && key.startsWith('session:') ? key.slice(8) : undefined
  const previous = session && previousSummaryChoice(metadata)
  const fresh = await window.workbench.getAuxiliaryRouting()
  if (JSON.stringify(fresh.settings) !== JSON.stringify(settings) || !current()) throw new Error('auxiliary_settings_changed')
  if (session && previous) {
    const latest = await window.workbench.getSessionMetadata(session)
    if (JSON.stringify(previousSummaryChoice(latest)) !== JSON.stringify(previous) || !current()) throw new Error('auxiliary_settings_changed')
  }
  const next = choice && old?.localOnly ? { ...choice, localOnly: true } : choice
  const saved = await window.workbench.setAuxiliaryRouting(setConversationChoice(settings, task, key, next), settings)
  if (session && previous) await clearPreviousSummaryModel(session, previous)
  return saved
}

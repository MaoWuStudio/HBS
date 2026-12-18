// SPDX-License-Identifier: MPL-2.0
import type { HbsContextPolicyCapabilityV1, HbsContextPolicyResult, HbsContextPolicySnapshot, HbsContextPolicyTarget } from '@hongbaoshu/frontend-api/experimental'
import { isConversationInputBudget, type ContextPolicyTargetInput, type ConversationContextPolicyApi } from '@shared/chat/conversationContextPolicy'
import { selectSessionDraft } from '@/store/sessionIndexSelectors'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { ensureMainConversationDraft } from '@/features/chat/composer/prototypeSessionDraft'

const failure = (code: 'invalid_input' | 'not_found' | 'conflict' | 'unavailable', message: string): HbsContextPolicyResult<never> => ({ ok: false, error: { code, message, retryable: code === 'conflict' || code === 'unavailable' } })
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }

function selector(value: unknown): { target: HbsContextPolicyTarget; modelId?: string } | null {
  if (!isRecord(value) || !isRecord(value.target) || value.modelId !== undefined && typeof value.modelId !== 'string') return null
  const target = value.target
  if (target.kind !== 'draft' && (target.kind !== 'session' || typeof target.sessionId !== 'string' || !target.sessionId)) return null
  return { target: target.kind === 'draft' ? { kind: 'draft' } : { kind: 'session', sessionId: target.sessionId as string },
    ...(typeof value.modelId === 'string' ? { modelId: value.modelId } : {}) }
}

/** Adapts semantic frontend handles; Store/preload/owner tokens never become plugin APIs. */
export function createLegacyContextPolicyCapability(host?: Partial<ConversationContextPolicyApi>): HbsContextPolicyCapabilityV1 | undefined {
  if (!host?.readConversationContextPolicy || !host.bindConversationContextPolicy || !host.updateConversationContextPolicy
      || !host.releaseConversationContextPolicyBinding || !host.onConversationContextPolicyChanged) return undefined
  const api = host as ConversationContextPolicyApi
  const targetInput = (target: HbsContextPolicyTarget, modelId?: string): ContextPolicyTargetInput => {
    const state = useWorkbenchStore.getState()
    const sessionId = target.kind === 'session' ? target.sessionId : state.currentSessionId
    const session = state.sessions.find((item) => item.id === sessionId)
    if (sessionId && !session) throw new Error('context_target_missing')
    const provisional = selectSessionDraft(state, sessionId)
    if (target.kind === 'draft' && sessionId && !provisional) throw new Error('context_target_changed')
    const model = resolveSelectedModelOption(state.availableModels, modelId ?? state.selectedModel, state.selectedBackendType)
    if (modelId && (!model || model.id !== modelId)) throw new Error('context_model_changed')
    return { sessionId: sessionId ?? null, ...(provisional ? { provisionalOwnerToken: provisional.ownerToken } : {}),
      selection: { backendType: state.selectedBackendType, ...(model?.providerId ? { apiProvider: model.providerId } : {}), ...(model?.modelId ? { model: model.modelId } : {}) } }
  }
  const read = async (raw: unknown, prepare: boolean): Promise<HbsContextPolicyResult<HbsContextPolicySnapshot>> => {
    const input = selector(raw)
    if (!input) return failure('invalid_input', 'The context policy target is invalid.')
    try {
      let target = targetInput(input.target, input.modelId)
      if (prepare && target.sessionId === null) {
        const before = useWorkbenchStore.getState()
        const sessionId = await ensureMainConversationDraft((text) => text)
        const after = useWorkbenchStore.getState()
        if (after.currentSessionId !== sessionId || after.selectedModel !== before.selectedModel || after.selectedBackendType !== before.selectedBackendType) {
          return failure('conflict', 'The conversation or selected model changed while preparing this draft.')
        }
        target = targetInput({ kind: 'session', sessionId }, input.modelId)
      }
      return await (prepare ? api.bindConversationContextPolicy(target) : api.readConversationContextPolicy(target))
    } catch (error) {
      if (error instanceof Error && ['context_target_changed', 'context_model_changed'].includes(error.message)) return failure('conflict', 'The conversation or selected model changed.')
      return failure('unavailable', 'The context policy could not be loaded.')
    }
  }
  const capability: HbsContextPolicyCapabilityV1 = {
    read: (input) => read(input, false),
    prepare: (input) => read(input, true),
    update: async (input) => {
      if (!isRecord(input) || typeof input.sessionId !== 'string' || typeof input.expectedRevision !== 'string'
          || input.modelId !== undefined && typeof input.modelId !== 'string' || !isConversationInputBudget(input.inputBudgetTokens)) return failure('invalid_input', 'The context policy update is invalid.')
      try {
        return await api.updateConversationContextPolicy({ ...targetInput({ kind: 'session', sessionId: input.sessionId }, input.modelId),
          expectedRevision: input.expectedRevision, inputBudgetTokens: input.inputBudgetTokens })
      } catch { return failure('unavailable', 'The context policy could not be saved.') }
    },
    release: (input) => api.releaseConversationContextPolicyBinding(input),
    subscribe: (listener) => api.onConversationContextPolicyChanged(listener),
  }
  return Object.freeze(capability)
}

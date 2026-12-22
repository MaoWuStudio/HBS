// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect } from 'react'
import {
  EXTENSION_ASSISTANT_APP_METADATA_KEY,
  type ExtensionAssistantAppSelection,
} from '@shared/extensions/extensionAssistantApp'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { selectSessionDraft } from '@/store/sessionIndexSelectors'
import type { HostChatAssistantTarget } from '@/features/extensions/extensionAssistantChatRoute'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { buildDraftSessionOrchestratorMetadata } from '../models/useOrchestratorState'
import { deriveChatSessionTaskDescription, isDraftSessionTitle } from '../history/chatSessionLifecycle'

let pendingDraft: Promise<string> | null = null
let activeHostChatAssistantTarget: HostChatAssistantTarget | null = null
const initialDraftTitles = new Map<string, string>()

function assistantMetadataKey(target: HostChatAssistantTarget | null): string {
  return target ? `${target.extensionId}:${target.appId}` : ''
}

function buildAssistantDraftMetadata(target: HostChatAssistantTarget | null): Record<string, unknown> {
  if (!target) return {}
  const selection: ExtensionAssistantAppSelection = {
    extensionId: target.extensionId,
    packageId: target.packageId,
    appId: target.appId,
  }
  return {
    [EXTENSION_ASSISTANT_APP_METADATA_KEY]: selection,
    ...(target.workspaceSlotId
      ? { workspaceSlot: { extensionId: target.extensionId, slotId: target.workspaceSlotId } }
      : {}),
  }
}

/** Shared by the default composer and the public context editor. */
export async function ensureMainConversationDraft(
  uiText: (text: string) => string,
  content?: string,
  onSessionReady?: (sessionId: string) => void,
  assistantOverride?: HostChatAssistantTarget | null,
): Promise<string> {
  const effectiveAssistant = assistantOverride !== undefined ? assistantOverride : activeHostChatAssistantTarget
  const title = content ? content.slice(0, 40) + (content.length > 40 ? '…' : '') : uiText('新对话')
  if (!pendingDraft) {
    const initial = useWorkbenchStore.getState()
    const initialWorkspace = initial.currentWorkspace
    const initialCollectionId = initial.preferredWorkspaceCollectionId
    const initialAssistantKey = assistantMetadataKey(effectiveAssistant)
    pendingDraft = (async () => {
      const active = initial.sessions.find((session) => session.id === initial.currentSessionId)
      if (active) return active.id
      const model = resolveSelectedModelOption(initial.availableModels, initial.selectedModel, initial.selectedBackendType)
      const created = await initial.addSession({
        title,
        status: 'active',
        backendType: initial.selectedBackendType,
        model: model?.modelId,
        metadata: {
          preferredModelId: model?.id ?? initial.selectedModel,
          preferredWorkspaceId: initialWorkspace?.id ?? null,
          preferredWorkspacePath: initialWorkspace?.path ?? null,
          preferredWorkspaceCollectionId: initialCollectionId,
          ...buildAssistantDraftMetadata(effectiveAssistant),
          ...buildDraftSessionOrchestratorMetadata(),
        },
        ...(content ? { taskDescription: deriveChatSessionTaskDescription(content) } : {}),
      }, { provisional: true })
      const ownerToken = created.provisionalOwnerToken
      if (!ownerToken) throw new Error(uiText('未能取得新会话的创建凭据。'))
      const currentAssistantKey = () => assistantMetadataKey(assistantOverride !== undefined ? assistantOverride : activeHostChatAssistantTarget)
      const latest = useWorkbenchStore.getState()
      if (latest.currentSessionId !== initial.currentSessionId || latest.currentWorkspace?.id !== initialWorkspace?.id || latest.currentWorkspace?.path !== initialWorkspace?.path || latest.preferredWorkspaceCollectionId !== initialCollectionId || currentAssistantKey() !== initialAssistantKey) {
        await initial.abortProvisionalSession(created.session.id, ownerToken)
        throw new Error(uiText('会话或工作区已切换，请在当前输入器重试。'))
      }
      try { await window.workbench?.terminalWorkbenchPromoteDraft?.(created.session.id) }
      catch (error) { await initial.abortProvisionalSession(created.session.id, ownerToken); throw error }
      const afterBinding = useWorkbenchStore.getState()
      if (afterBinding.currentSessionId !== initial.currentSessionId || afterBinding.currentWorkspace?.id !== initialWorkspace?.id || afterBinding.currentWorkspace?.path !== initialWorkspace?.path || afterBinding.preferredWorkspaceCollectionId !== initialCollectionId || currentAssistantKey() !== initialAssistantKey) {
        await initial.abortProvisionalSession(created.session.id, ownerToken)
        throw new Error(uiText('会话或工作区已切换，请在当前输入器重试。'))
      }
      initial.setSession(created.session.id)
      initialDraftTitles.set(created.session.id, created.session.title)
      return created.session.id
    })()
  }
  const pending = pendingDraft
  let sessionId: string
  try { sessionId = await pending } finally { if (pendingDraft === pending) pendingDraft = null }
  if (content !== undefined) {
    const current = useWorkbenchStore.getState()
    if (current.currentSessionId !== sessionId) throw new Error(uiText('会话或工作区已切换，请在当前输入器重试。'))
    // Keep submission feedback attached to the created draft while its metadata
    // is finalized. This is presentation identity, not an admission receipt.
    onSessionReady?.(sessionId)
    const session = current.sessions.find((entry) => entry.id === sessionId)
    const owner = selectSessionDraft(current, sessionId)
    const initialTitle = initialDraftTitles.get(sessionId)
    const hasCustomTitle = Boolean(
      session
      && (initialTitle !== undefined
        ? session.title !== initialTitle
        : !isDraftSessionTitle(session.title, uiText('新对话'))),
    )
    const nextTitle = hasCustomTitle && session ? session.title : title
    if (owner) await current.finalizeDraftSession(sessionId, { provisionalOwnerToken: owner.ownerToken, title: nextTitle, taskDescription: content })
    initialDraftTitles.delete(sessionId)
  }
  return sessionId
}

/** New Chat creates an owned provisional session before permissions or its first send. */
export function usePrototypeSessionDraft(assistant: HostChatAssistantTarget | null = null) {
  const uiText = usePrototypeText()
  useEffect(() => {
    activeHostChatAssistantTarget = assistant
    return () => {
      if (activeHostChatAssistantTarget === assistant) {
        activeHostChatAssistantTarget = null
      }
    }
  }, [assistant])
  const ensure = useCallback((content?: string, onSessionReady?: (sessionId: string) => void) => ensureMainConversationDraft(uiText, content, onSessionReady, assistant), [assistant, uiText])
  const ensureSessionBeforeSend = useCallback(({ content, onSessionReady }: { content: string; now: number; onSessionReady?: (sessionId: string) => void }) => ensure(content, onSessionReady), [ensure])
  const ensureProvisionalSession = useCallback(() => ensure(undefined, undefined), [ensure])
  const isPendingDraftSession = (sessionId: string | null) => {
    return Boolean(selectSessionDraft(useWorkbenchStore.getState(), sessionId))
  }
  return { ensureSessionBeforeSend, ensureProvisionalSession, isPendingDraftSession }
}

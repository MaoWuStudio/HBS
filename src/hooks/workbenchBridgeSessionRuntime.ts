// SPDX-License-Identifier: MPL-2.0
/** Session-scoped runtime helpers used by the renderer workbench bridge. */

import { ensureActiveSessionWorkspace } from '@/features/sessions/sessionWorkspace'
import { findMessageById } from '@/features/chat/history/messageIdIndex'
import { useWorkbenchStore } from '@/store'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimePromptSnapshot } from '@shared/runtime/runtimeTrace'
import { findUniqueProviderToolCallLocation } from '@/features/chat/activity/providerToolCallIdentityIndex'
import { isBridgeRecord, normalizeRuntimePromptSnapshot, uid } from './workbenchBridgeSupport'

type WorkbenchState = ReturnType<typeof useWorkbenchStore.getState>

export async function hydrateWorkbenchBridgeSessionIndexForLifecycle(input: {
  hydrateSessionIndex: () => Promise<unknown>
  isActive: () => boolean
  isConnected: () => boolean
  getCurrentSessionId: () => string | null | undefined
  requestPlanList: (sessionId: string) => void
}): Promise<boolean> {
  try {
    await input.hydrateSessionIndex()
  } catch {
    return false
  }
  if (!input.isActive() || !input.isConnected()) {
    return false
  }
  const sessionId = input.getCurrentSessionId()?.trim()
  if (!sessionId) {
    return false
  }
  input.requestPlanList(sessionId)
  return true
}

export function createWorkbenchBridgeSessionRuntime(
  streamingMessageIdsRef: { current: Record<string, string> },
) {
  const resolveTargetSessionId = (candidate?: string | null) =>
    candidate?.trim() || useWorkbenchStore.getState().currentSessionId || ''

  const getStreamingMessageId = (sessionId: string) =>
    sessionId ? streamingMessageIdsRef.current[sessionId] ?? null : null

  const setStreamingMessageId = (sessionId: string, messageId: string | null) => {
    if (!sessionId) {
      return
    }
    if (messageId) {
      streamingMessageIdsRef.current = {
        ...streamingMessageIdsRef.current,
        [sessionId]: messageId,
      }
      return
    }
    const { [sessionId]: _removed, ...rest } = streamingMessageIdsRef.current
    streamingMessageIdsRef.current = rest
  }

  const getSessionMessages = (
    state: WorkbenchState,
    sessionId: string,
  ) => (state.currentSessionId === sessionId ? state.messages : state.messagesBySession[sessionId] ?? [])

  const findLatestAssistantForMessageMetadata = (
    state: WorkbenchState,
    sessionId: string,
  ): ChatMessage | null => {
    const messages = getSessionMessages(state, sessionId)
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role === 'user') return null
      if (message.role === 'assistant') return message
    }
    return null
  }

  const resolveRuntimePromptSnapshotForSession = (
    state: WorkbenchState,
    sessionId: string,
  ): RuntimePromptSnapshot | null => {
    const session = state.sessions.find((candidate) => candidate.id === sessionId) ?? null
    const metadata = isBridgeRecord(session?.metadata) ? session.metadata : {}
    const metadataAgentConfig = isBridgeRecord(metadata.agentConfig) ? metadata.agentConfig : {}
    return normalizeRuntimePromptSnapshot(metadata.agentPromptAssembly)
      ?? normalizeRuntimePromptSnapshot(metadataAgentConfig.promptAssembly)
  }

  const findToolCallLocation = (
    state: WorkbenchState,
    callId: string,
    providerToolCallRef?: unknown,
    preferredSessionId?: string | null,
  ) => {
    const preferred = preferredSessionId?.trim() || ''
    const sessionIds = (preferred
      ? [preferred]
      : [
          state.currentSessionId || '',
          ...Object.keys(state.messagesBySession),
        ]
    ).filter((sessionId, index, list) => (
      Boolean(sessionId) && list.indexOf(sessionId) === index
    ))
    return findUniqueProviderToolCallLocation(
      sessionIds.map((sessionId) => ({
        sessionId,
        messages: getSessionMessages(state, sessionId),
      })),
      callId,
      providerToolCallRef,
    )
  }

  const ensureRuntimeStreamingMessage = (
    state: WorkbenchState,
    sessionId: string,
    timestamp: number,
  ) => {
    const existingStreamingId = getStreamingMessageId(sessionId)
    if (existingStreamingId) {
      const existing = findMessageById(getSessionMessages(state, sessionId), existingStreamingId)
      if (existing) {
        return existingStreamingId
      }
    }

    const openAssistantMessage = [...getSessionMessages(state, sessionId)]
      .reverse()
      .find((message) => message.role === 'assistant' && message.isComplete === false)
    if (openAssistantMessage) {
      setStreamingMessageId(sessionId, openAssistantMessage.id)
      return openAssistantMessage.id
    }

    const messageId = uid()
    const runtimeMessage: ChatMessage = {
      id: messageId,
      role: 'assistant',
      content: '',
      timestamp,
      isComplete: false,
      segments: [],
      meta: {
        runtimeActivity: {
          status: 'running',
          startedAt: timestamp,
        },
      },
    }
    setStreamingMessageId(sessionId, messageId)
    state.addMessageToSession(sessionId, runtimeMessage, {
      deferProjection: true,
      ephemeral: true,
    })
    return messageId
  }

  const refreshWorkspaceGitStatus = () => {
    const wb = window.workbench

    if (!wb?.getWorkspaceStatus) {
      return
    }

    void ensureActiveSessionWorkspace()
      .then((workspace) => {
        if (!workspace?.path) {
          return null
        }
        return wb.getWorkspaceStatus(workspace.path).then((status: any) => ({ workspace, status }))
      })
      .then((payload) => {
        if (!payload?.workspace || !payload.status) return
        useWorkbenchStore.getState().mergeWorkspaceGitStatus(payload.workspace.id, payload.status)
      })
      .catch(() => {
        // Git status refresh failure must not interrupt the message stream.
      })
  }

  return {
    findLatestAssistantForMessageMetadata,
    ensureRuntimeStreamingMessage,
    findToolCallLocation,
    getSessionMessages,
    getStreamingMessageId,
    refreshWorkspaceGitStatus,
    resolveRuntimePromptSnapshotForSession,
    resolveTargetSessionId,
    setStreamingMessageId,
  }
}

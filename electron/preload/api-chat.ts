// SPDX-License-Identifier: MPL-2.0
import { VIDEO_RECEIPTS, type RecoveredVideoReceipt } from '@shared/chat/videoReceipts'
import { HANDOFF_CHANNEL, type HandoffRequest, type HandoffView } from '@shared/chat/sessionHandoff'

import { runtimeChannels, type RuntimeEnvelope } from '@shared/gen-ui/runtimePreview'
import type * as Electron from 'electron'
import { IPC_CACHE_TTL_MS, type PreloadBridgeContext } from './preload-ipc-cache'
import { CHAT_COMPOSER_DRAFT_ACTIVE_SESSIONS_CHANNEL, CHAT_COMPOSER_DRAFT_CHANNEL, CHAT_COMPOSER_DRAFT_READY_CHANNEL, CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL, CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL, CHAT_COMPOSER_DRAFT_DELETED_CHANNEL } from '@shared/chat/chatComposerDraft'
import { CHAT_CONTEXT_RESET_CHANNEL, type ChatContextResetRequest, type ChatContextResetResult } from '@shared/chat/chatContextReset'
import { CONTEXT_POLICY_CHANNELS, type ConversationContextPolicyApi, type ContextPolicyResult } from '@shared/chat/conversationContextPolicy'
import { SESSION_PROMPT_CACHE_CHANNELS, type SessionCacheTarget, type SessionCacheUpdate, type SessionCacheView } from '@shared/chat/sessionPromptCache'
import { CHAT_HISTORY_REWIND_CHANNELS, type SessionHistoryRewindApi } from '@shared/chat/chatHistoryRewind'
import type { AbortProvisionalSessionInput, AbortProvisionalSessionResult } from '@shared/chat/provisionalSessionLifecycle'
import { SESSION_ABORT_PROVISIONAL_CHANNEL, SESSION_CREATE_BRANCH_CHANNEL, SESSION_CREATE_CHANNEL, SESSION_FINALIZE_DRAFT_CHANNEL, SESSION_PATCH_STATE_CHANNEL, SESSION_RENAME_CHANNEL, type CreateSessionCommandRequest, type CreateSessionCommandResult, type CreateSessionBranchCommandRequest, type FinalizeSessionDraftCommandRequest, type FinalizeSessionDraftCommandResult, type PatchSessionStateCommandRequest, type PatchSessionStateCommandResult, type RenameSessionCommandRequest, type RenameSessionCommandResult } from '@shared/chat/sessionHostCommands'
import { SESSION_INDEX_LIST_CHANNEL, type SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import {
  SESSION_INDEX_PAGE_CHANNEL, SESSION_TEXT_SEARCH_CHANNEL,
  type SessionIndexPage, type SessionIndexPageRequest, type SessionSearchPage, type SessionSearchRequest,
} from '@shared/chat/sessionDiscovery'
import type { ClarificationResponseAck, ClarificationResponsePayload } from '@shared/tools/clarification'
import { CHAT_CONTINUE_CHANNEL, CHAT_SEND_CHANNEL, CHAT_STOP_CHANNEL, type RendererChatCommandResult, type RendererChatContinueRequest, type RendererChatSendRequest, type RendererChatStopRequest, type RendererChatStopResult } from '@shared/chat/chatTurnCommand'
import { SELECTION_AI_COMPLETE_CHANNEL, type RendererSelectionAiCompleteRequest } from '@shared/selection-ai/selectionAiCompletion'
import { parseRuntimeCheckpointLedgerResponse, parseRuntimeContextLedgerResponse, projectRendererRuntimeContextLedgerRequest, RUNTIME_CONTEXT_LEDGER_CHANNEL, type RendererRuntimeCheckpointLedgerReadRequest, type RendererRuntimeContextLedgerReadRequest, type RendererRuntimeContextLedgerRequest, type RuntimeCheckpointLedger, type RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'
import { SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL, SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL, SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL, type SelectionAiPersistedDirectModelRunRequest, type SelectionAiPersistedRunCancelRequest, type SelectionAiPersistedRunCommandResult, type SelectionAiPersistedRunIdentityResponse } from '@shared/selection-ai/selectionAiPersistedRun'
import { RUNTIME_CONTEXT_ORIGINAL_CHANNEL, type RuntimeContextOriginalApi } from '@shared/runtime/runtimeContextOriginal'
import { CONTEXT_COMPACTION_COMMAND_CHANNEL, type ContextCompactionSubmissionInput, type ContextCompactionSubmissionResult } from '@shared/chat/contextCompactionCommand'
import { SESSION_IMAGE_PREVIEWS_CHANNEL, SESSION_MESSAGE_PAGE_LOAD_CHANNEL, type SessionImagePreview, type RendererMessagePage, type RendererMessagePageRequest, type RendererSessionHistoryBranchResult, type RendererSessionHistoryMutationResult, type RendererSessionHistoryTruncateResult } from '@shared/chat/rendererMessagePage'
import { SESSION_TOOL_RESULT_RELEASE_CHANNEL, SESSION_TOOL_RESULT_READ_CHANNEL, type RendererToolResultReadRequest, type RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'
import { parseSessionNavigationOutlineResponse, SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL, type SessionNavigationOutline, type SessionNavigationOutlineRequest } from '@shared/chat/sessionNavigationOutline'
import { parseSessionCacheUsageResponse, SESSION_CACHE_USAGE_READ_CHANNEL, type SessionCacheUsageRequest, type SessionCacheUsageResponse } from '@shared/chat/sessionCacheUsage'
import { CHAT_TURN_CONTROL_CHANNEL, CHAT_TURN_CONTROL_CHANGED_CHANNEL, CHAT_STEERING_ACCEPTED_CHANNEL, type ChatQueuedMessage, type ChatTurnControlChange, type ChatTurnControlRequest, type ChatTurnControlResult, type ChatTurnControlSnapshot, type ChatSteeringAcceptedEvent } from '@shared/chat/chatTurnControl'
import { GEN_UI_CHANNELS, type GenUiMcpCallToolRequest, type GenUiMcpListResourcesRequest, type GenUiMcpOpenLinkRequest, type GenUiMcpReadResourceRequest, type GenUiMcpSessionRef, type GenUiOpenDocumentRequest, type GenUiOpenDocumentResult, type GenUiReadStateRequest, type GenUiStateSnapshot, type GenUiWriteStateRequest, type McpAppInitialToolFeed } from '@shared/chat/chatUiArtifactDelivery'

export function createChatPreloadApi({ ipcRenderer, cachedInvoke }: PreloadBridgeContext) {
  // A React commit can mount many messages at once. Flush once per session at the
  // microtask boundary, retaining the single-message API for all consumers.
  const previewBatches = new Map<string, { positions: Map<string, number>; result: Promise<unknown> }>()
  const toolPreviewInflight = new Map<string, Promise<SessionImagePreview[]>>()
  async function readHistoryImagePreviews({ sessionId, messageId, toolCallId }: { sessionId: string; messageId: string; toolCallId?: string }): Promise<SessionImagePreview[]> {
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof messageId !== 'string' || !messageId.trim()) throw new TypeError('invalid_session_image_request')
    if (toolCallId !== undefined) {
      if (typeof toolCallId !== 'string' || !toolCallId.trim()) throw new TypeError('invalid_session_image_request')
      const normalizedCallId = toolCallId.trim()
      const inflightKey = JSON.stringify([sessionId, messageId, normalizedCallId])
      const existing = toolPreviewInflight.get(inflightKey)
      if (existing) return existing
      const request = ipcRenderer.invoke(SESSION_IMAGE_PREVIEWS_CHANNEL, { sessionId, messageId, toolCallId: normalizedCallId }).then((response: unknown) => {
        if (!Array.isArray(response)) throw new Error('session_image_descriptor_unavailable')
        return response as SessionImagePreview[]
      }).finally(() => {
        if (toolPreviewInflight.get(inflightKey) === request) toolPreviewInflight.delete(inflightKey)
      })
      toolPreviewInflight.set(inflightKey, request)
      return request
    }
    let batch = previewBatches.get(sessionId)
    if (!batch) {
      const positions = new Map<string, number>()
      const result = Promise.resolve().then(() => {
        previewBatches.delete(sessionId)
        return ipcRenderer.invoke(SESSION_IMAGE_PREVIEWS_CHANNEL, { sessionId, messageIds: [...positions.keys()] })
      })
      batch = { positions, result }
      previewBatches.set(sessionId, batch)
    }
    const index = batch.positions.get(messageId) ?? batch.positions.size
    batch.positions.set(messageId, index)
    const response = await batch.result
    if (!Array.isArray(response) || !Array.isArray(response[index])) throw new Error('session_image_descriptor_unavailable')
    return response[index]
  }

  const queueListeners = new Set<(snapshot: ChatTurnControlSnapshot) => void>()
  const previousQueues = new Map<string, ChatTurnControlSnapshot>()
  const recovering = new Map<string, { latest: ChatTurnControlChange }>()
  function deliverQueue(snapshot: ChatTurnControlSnapshot) {
    if (snapshot.queue.some(item => (item.delivery === 'immediate' || item.status === 'receiving')
      && item.send.userTurn.attachments?.some(file => file.type === 'image' && file.content))) {
      previousQueues.set(snapshot.sessionId, snapshot)
    } else previousQueues.delete(snapshot.sessionId)
    for (const listener of queueListeners) listener(snapshot)
  }
  function restoreQueue(change: ChatTurnControlChange, known: readonly Pick<ChatQueuedMessage, 'id' | 'send'>[] = []): ChatTurnControlSnapshot | undefined {
    const { reusedImageContents, ...snapshot } = change
    if (!reusedImageContents?.length) return snapshot
    const queue = []
    for (const item of snapshot.queue) {
      if (!reusedImageContents.includes(item.id)) { queue.push(item); continue }
      const files = item.send.userTurn.attachments
      const original = known.find(entry => entry.id === item.id)?.send.userTurn.attachments
      if (!files || !original || files.length !== original.length || files.some((file, index) => file.type !== original[index]?.type)) return
      const attachments = files.map((file, index) => file.type === 'image' ? { ...file, content: original[index]!.content } : file)
      queue.push({ ...item, send: { ...item.send, userTurn: { ...item.send.userTurn, attachments } } })
    }
    return { ...snapshot, queue }
  }
  function queueChanged(_event: Electron.IpcRendererEvent, change: ChatTurnControlChange) {
    const id = change.sessionId
    const restored = restoreQueue(change, previousQueues.get(id)?.queue)
    if (restored) {
      recovering.delete(id)
      deliverQueue(restored)
      return
    }
    // A newly attached renderer may have missed the first publication. Share
    // one full read among its listeners and keep newer activity at equal revision.
    const pending = recovering.get(id)
    if (pending) { pending.latest = change; return }
    const recovery = { latest: change }
    recovering.set(id, recovery)
    const read: Promise<ChatTurnControlResult> = ipcRenderer.invoke(CHAT_TURN_CONTROL_CHANNEL, { type: 'read', sessionId: id })
    void read.then(result => {
      if (recovering.get(id) !== recovery || !result.ok || !result.snapshot) return
      const fresh = result.snapshot
      const latest = recovery.latest
      const snapshot = fresh.revision > latest.revision ? fresh : restoreQueue(latest, fresh.queue)
      if (snapshot) deliverQueue(snapshot)
      else if (fresh.revision < latest.revision) {
        recovering.delete(id)
        queueChanged(_event, latest)
      } else deliverQueue(fresh)
    }).catch(() => { /* A later change retries after a bridge failure. */ }).finally(() => {
      if (recovering.get(id) === recovery) recovering.delete(id)
    })
  }
  function getRuntimeContextLedger(
    params: RendererRuntimeContextLedgerReadRequest,
  ): Promise<RuntimeContextLedger>
  function getRuntimeContextLedger(
    params: RendererRuntimeCheckpointLedgerReadRequest,
  ): Promise<RuntimeCheckpointLedger>
  async function getRuntimeContextLedger(
    params: RendererRuntimeContextLedgerRequest,
  ): Promise<RuntimeContextLedger | RuntimeCheckpointLedger> {
    const projection = projectRendererRuntimeContextLedgerRequest(params)
    if (!projection.ok) throw new Error('runtime_context_ledger_invalid_request')
    const request = projection.request
    const rawResponse = 'checkpointOnly' in request
      ? await cachedInvoke<unknown>(
          RUNTIME_CONTEXT_LEDGER_CHANNEL,
          IPC_CACHE_TTL_MS.runtimeCheckpointLedger,
          request,
        )
      : request.detailLevel !== 'full'
        ? await cachedInvoke<unknown>(
            RUNTIME_CONTEXT_LEDGER_CHANNEL,
            IPC_CACHE_TTL_MS.runtimeContextLedger,
            request,
          )
        : await ipcRenderer.invoke(RUNTIME_CONTEXT_LEDGER_CHANNEL, request) as unknown
    const response = 'checkpointOnly' in request
      ? parseRuntimeCheckpointLedgerResponse(rawResponse, request.sessionId)
      : parseRuntimeContextLedgerResponse(rawResponse, request)
    if (!response) throw new Error('runtime_context_ledger_invalid_response')
    return response
  }

  const contextPolicyApi: ConversationContextPolicyApi = {
    readConversationContextPolicy: (input) => ipcRenderer.invoke(CONTEXT_POLICY_CHANNELS.read, input),
    bindConversationContextPolicy: (input) => ipcRenderer.invoke(CONTEXT_POLICY_CHANNELS.bind, input),
    updateConversationContextPolicy: (input) => ipcRenderer.invoke(CONTEXT_POLICY_CHANNELS.update, input),
    releaseConversationContextPolicyBinding: (input) => ipcRenderer.invoke(CONTEXT_POLICY_CHANNELS.release, input),
    onConversationContextPolicyChanged: (listener) => {
      const handler = (_event: unknown, value: { sessionId: string }) => listener(value)
      ipcRenderer.on(CONTEXT_POLICY_CHANNELS.changed, handler)
      return () => { ipcRenderer.removeListener(CONTEXT_POLICY_CHANNELS.changed, handler) }
    },
  }

  // Product-extension management is exposed only through these named operations.
  const sessionHistoryRewindApi: SessionHistoryRewindApi = {
    beginSessionHistoryRewind: (input) => ipcRenderer.invoke(CHAT_HISTORY_REWIND_CHANNELS.begin, input),
    undoSessionHistoryRewind: (input) => ipcRenderer.invoke(CHAT_HISTORY_REWIND_CHANNELS.undo, input),
    getSessionHistoryRewindStatus: (input) => ipcRenderer.invoke(CHAT_HISTORY_REWIND_CHANNELS.read, input),
    loadSessionHistoryRewindArchivePage: (input) => ipcRenderer.invoke(CHAT_HISTORY_REWIND_CHANNELS.archivePage, input),
    deleteSessionHistoryRewindArchive: (input) => ipcRenderer.invoke(CHAT_HISTORY_REWIND_CHANNELS.deleteArchive, input),
  }

  const contextResetApi = {
    resetChatSessionContext: (input: ChatContextResetRequest): Promise<ChatContextResetResult> => ipcRenderer.invoke(CHAT_CONTEXT_RESET_CHANNEL, input),
  }

  return {
    composerDraft: (request: import('@shared/chat/chatComposerDraft').ComposerDraftRequest): Promise<import('@shared/chat/chatComposerDraft').ComposerDraftResult> => ipcRenderer.invoke(CHAT_COMPOSER_DRAFT_CHANNEL, request),
    listActiveComposerDraftSessions: (): Promise<string[]> => ipcRenderer.invoke(CHAT_COMPOSER_DRAFT_ACTIVE_SESSIONS_CHANNEL),
    onComposerDraftFlushRequest: (callback: (request: import('@shared/chat/chatComposerDraft').ComposerDraftFlushRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, request: import('@shared/chat/chatComposerDraft').ComposerDraftFlushRequest) => callback(request)
    ipcRenderer.on(CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, listener)
    ipcRenderer.send(CHAT_COMPOSER_DRAFT_READY_CHANNEL)
    return () => { ipcRenderer.removeListener(CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, listener) }
  },
    onComposerDraftDeleted: (callback: (event: { sessionIds: string[] }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: { sessionIds: string[] }) => callback(event)
    ipcRenderer.on(CHAT_COMPOSER_DRAFT_DELETED_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(CHAT_COMPOSER_DRAFT_DELETED_CHANNEL, listener) }
  },
    onComposerDraftFlushCancelled: (callback: () => void) => {
    ipcRenderer.on(CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL, callback)
    return () => { ipcRenderer.removeListener(CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL, callback) }
  },
    completeComposerDraftFlush: (result: import('@shared/chat/chatComposerDraft').ComposerDraftFlushResult): void => ipcRenderer.send(CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL, result),
    ...contextPolicyApi,
    readSessionPromptCache: (input: SessionCacheTarget): Promise<ContextPolicyResult<SessionCacheView | null>> =>
      ipcRenderer.invoke(SESSION_PROMPT_CACHE_CHANNELS.read, input),
    updateSessionPromptCache: (input: SessionCacheUpdate): Promise<ContextPolicyResult<SessionCacheView | null>> =>
      ipcRenderer.invoke(SESSION_PROMPT_CACHE_CHANNELS.update, input),
    onSessionPromptCacheChanged: (listener: (sessionId: string) => void) => {
      const handler = (_event: unknown, id: unknown) => { if (typeof id === 'string') listener(id) }
      ipcRenderer.on(SESSION_PROMPT_CACHE_CHANNELS.changed, handler)
      return () => { ipcRenderer.removeListener(SESSION_PROMPT_CACHE_CHANNELS.changed, handler) }
    },
    retryModel3dDownload: (sessionId: string, messageId: string, callId: string): Promise<void> =>
      ipcRenderer.invoke(VIDEO_RECEIPTS.retryModel3d, sessionId, messageId, callId),
    videoReceipts: (sessionId: string): Promise<RecoveredVideoReceipt[]> => ipcRenderer.invoke(VIDEO_RECEIPTS.read, sessionId),
    onVideoReceipt: (listener: (sessionId: string) => void) => {
      const handler = (_: unknown, id: unknown) => { if (typeof id === 'string') listener(id) }
      ipcRenderer.on(VIDEO_RECEIPTS.changed, handler)
      return () => { ipcRenderer.removeListener(VIDEO_RECEIPTS.changed, handler) }
    },
    ...sessionHistoryRewindApi,
    ...contextResetApi,
    onGenUiRuntimeRequest: (run: (input: RuntimeEnvelope) => void, abort: (id: string) => void) => {
      const handler = (_: Electron.IpcRendererEvent, value: RuntimeEnvelope) => run(value)
      const cancel = (_: Electron.IpcRendererEvent, id: string) => abort(id)
      ipcRenderer.on(runtimeChannels.request, handler)
      ipcRenderer.on(runtimeChannels.abort, cancel)
      void ipcRenderer.invoke(runtimeChannels.ready, true).catch(() => {})
      return () => {
        ipcRenderer.removeListener(runtimeChannels.request, handler)
        ipcRenderer.removeListener(runtimeChannels.abort, cancel)
        void ipcRenderer.invoke(runtimeChannels.ready, false).catch(() => {})
      }
    },
    genUiRuntimeSessions: (sessionIds: string[]) => ipcRenderer.invoke(runtimeChannels.ready, { sessionIds }),
    genUiRuntimeReply: (result: { id: string; value?: unknown; error?: string }) => ipcRenderer.invoke(runtimeChannels.reply, result),
    genUiOpenDocument: (input: GenUiOpenDocumentRequest): Promise<{ ok: true; value: GenUiOpenDocumentResult } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.openDocument, input),
    genUiReadState: (input: GenUiReadStateRequest): Promise<{ ok: true; value: GenUiStateSnapshot } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.readState, input),
    genUiWriteState: (input: GenUiWriteStateRequest): Promise<{ ok: true; value: GenUiStateSnapshot } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.writeState, input),
    genUiMcpReadInitialFeed: (input: GenUiMcpSessionRef): Promise<{ ok: true; value: McpAppInitialToolFeed | null } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.mcpReadInitialFeed, input),
    genUiMcpCallTool: (input: GenUiMcpCallToolRequest): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.mcpCallTool, input),
    genUiMcpReadResource: (input: GenUiMcpReadResourceRequest): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.mcpReadResource, input),
    genUiMcpListResources: (input: GenUiMcpListResourcesRequest): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.mcpListResources, input),
    genUiMcpOpenLink: (input: GenUiMcpOpenLinkRequest): Promise<{ ok: true; value: Record<string, never> } | { ok: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke(GEN_UI_CHANNELS.mcpOpenLink, input),
    saveConversationExport: (payload: {
    content: string
    defaultBaseName?: string
    extension?: 'md' | 'txt'
    bom?: boolean
    windowsLineEndings?: boolean
  }): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }> =>
    ipcRenderer.invoke('window:conversation-export:save', payload),
    writeConversationExportTemp: (payload: {
    content: string
    defaultBaseName?: string
    extension?: 'md' | 'txt'
    bom?: boolean
    windowsLineEndings?: boolean
  }): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('window:conversation-export:write-temp', payload),
    getLastSessionId: (): Promise<string | null> =>
    ipcRenderer.invoke('config:last-session:get'),
    setLastSessionId: (sessionId: string | null): Promise<void> =>
    ipcRenderer.invoke('config:last-session:set', sessionId),
    sendChat: (
    params: RendererChatSendRequest,
  ): Promise<RendererChatCommandResult | void> =>
    ipcRenderer.invoke(CHAT_SEND_CHANNEL, params),
    chatTurnControl: async (request: ChatTurnControlRequest): Promise<ChatTurnControlResult> => {
      const result: ChatTurnControlResult = await ipcRenderer.invoke(CHAT_TURN_CONTROL_CHANNEL, request)
      if (request.type !== 'enqueue' || !result.ok || !result.snapshot) return result
      const snapshot = restoreQueue(result.snapshot, [{ id: request.send.requestId, send: request.send }])
      return snapshot ? { ...result, snapshot } : ipcRenderer.invoke(CHAT_TURN_CONTROL_CHANNEL, { type: 'read', sessionId: request.sessionId })
    },
    onChatTurnControlChanged: (callback: (snapshot: ChatTurnControlSnapshot) => void) => {
    if (!queueListeners.size) ipcRenderer.on(CHAT_TURN_CONTROL_CHANGED_CHANNEL, queueChanged)
    queueListeners.add(callback)
    return () => {
      queueListeners.delete(callback)
      if (queueListeners.size) return
      ipcRenderer.removeListener(CHAT_TURN_CONTROL_CHANGED_CHANNEL, queueChanged)
      previousQueues.clear()
      recovering.clear()
    }
  },
    onChatSteeringAccepted: (callback: (event: ChatSteeringAcceptedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: ChatSteeringAcceptedEvent) => callback(event)
    ipcRenderer.on(CHAT_STEERING_ACCEPTED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(CHAT_STEERING_ACCEPTED_CHANNEL, listener)
  },
    sessionHandoff: (request: HandoffRequest): Promise<HandoffView> => ipcRenderer.invoke(HANDOFF_CHANNEL, request),
    compactContext: (params: ContextCompactionSubmissionInput): Promise<ContextCompactionSubmissionResult> =>
    ipcRenderer.invoke(CONTEXT_COMPACTION_COMMAND_CHANNEL, params),
    completeSelectionAi: (params: RendererSelectionAiCompleteRequest): Promise<{
    ok?: boolean
    assistantResponseText?: string
    completed?: boolean
    errorCode?: string
    errorMessage?: string
  }> =>
    ipcRenderer.invoke(SELECTION_AI_COMPLETE_CHANNEL, params),
    reservePersistedSelectionAiRun: (): Promise<SelectionAiPersistedRunIdentityResponse | null> =>
    ipcRenderer.invoke(SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL),
    completePersistedSelectionAiRun: (
    request: SelectionAiPersistedDirectModelRunRequest,
  ): Promise<SelectionAiPersistedRunCommandResult> =>
    ipcRenderer.invoke(SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL, request),
    cancelPersistedSelectionAiRun: (
    request: SelectionAiPersistedRunCancelRequest,
  ): Promise<SelectionAiPersistedRunCommandResult> =>
    ipcRenderer.invoke(SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL, request),
    continueChat: (
    params: RendererChatContinueRequest,
  ): Promise<RendererChatCommandResult | void> =>
    ipcRenderer.invoke(CHAT_CONTINUE_CHANNEL, params),
    getRuntimeContextLedger,
    readRuntimeContextOriginal: (input: Parameters<RuntimeContextOriginalApi['readRuntimeContextOriginal']>[0]): ReturnType<RuntimeContextOriginalApi['readRuntimeContextOriginal']> => ipcRenderer.invoke(RUNTIME_CONTEXT_ORIGINAL_CHANNEL, input),
    stopChat: (sessionId?: RendererChatStopRequest): Promise<RendererChatStopResult> =>
    ipcRenderer.invoke(CHAT_STOP_CHANNEL, sessionId),
    clearChatSession: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('chat:clear-session', sessionId),
    respondClarificationRequest: (
    payload: ClarificationResponsePayload,
  ): Promise<ClarificationResponseAck> =>
    ipcRenderer.invoke('clarification:respond', payload),
    listSessions: (): Promise<SessionInfo[]> =>
    ipcRenderer.invoke(SESSION_INDEX_LIST_CHANNEL),
    listSessionPage: (input: SessionIndexPageRequest): Promise<SessionIndexPage> =>
    ipcRenderer.invoke(SESSION_INDEX_PAGE_CHANNEL, input),
    searchSessionText: (input: SessionSearchRequest): Promise<SessionSearchPage> =>
    ipcRenderer.invoke(SESSION_TEXT_SEARCH_CHANNEL, input),
    createSession: (request: CreateSessionCommandRequest): Promise<CreateSessionCommandResult> =>
    ipcRenderer.invoke(SESSION_CREATE_CHANNEL, request),
    abortProvisionalSession: (
    input: AbortProvisionalSessionInput,
  ): Promise<AbortProvisionalSessionResult> =>
    ipcRenderer.invoke(SESSION_ABORT_PROVISIONAL_CHANNEL, input),
    finalizeSessionDraft: (
    input: FinalizeSessionDraftCommandRequest,
  ): Promise<FinalizeSessionDraftCommandResult> =>
    ipcRenderer.invoke(SESSION_FINALIZE_DRAFT_CHANNEL, input),
    renameSession: (request: RenameSessionCommandRequest): Promise<RenameSessionCommandResult> =>
    ipcRenderer.invoke(SESSION_RENAME_CHANNEL, request),
    patchSessionState: (
    request: PatchSessionStateCommandRequest,
  ): Promise<PatchSessionStateCommandResult> =>
    ipcRenderer.invoke(SESSION_PATCH_STATE_CHANNEL, request),
    getSessionMetadata: (id: string): Promise<Record<string, unknown> | null> =>
    ipcRenderer.invoke('db:sessions:get-metadata', id),
    loadMessagePage: (payload: RendererMessagePageRequest): Promise<RendererMessagePage> =>
    ipcRenderer.invoke(SESSION_MESSAGE_PAGE_LOAD_CHANNEL, payload),
    readHistoryImagePreviews,
    supportsBidirectionalMessagePages: true as const,
    readToolResultText: (payload: RendererToolResultReadRequest, reader?: string): Promise<RendererToolResultTextPage> =>
      reader === undefined ? ipcRenderer.invoke(SESSION_TOOL_RESULT_READ_CHANNEL, payload) : ipcRenderer.invoke(SESSION_TOOL_RESULT_READ_CHANNEL, payload, reader),
    releaseToolResultText: (reader: string): Promise<void> => ipcRenderer.invoke(SESSION_TOOL_RESULT_RELEASE_CHANNEL, reader),
    loadSessionNavigationOutline: async (payload: SessionNavigationOutlineRequest): Promise<SessionNavigationOutline> => {
      const raw = await ipcRenderer.invoke(SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL, payload) as unknown
      const parsed = parseSessionNavigationOutlineResponse(raw)
      if (!parsed) throw new Error('session_navigation_outline_invalid_response')
      return parsed
    },
    readSessionCacheUsage: async (payload: SessionCacheUsageRequest): Promise<SessionCacheUsageResponse> => {
      const raw = await ipcRenderer.invoke(SESSION_CACHE_USAGE_READ_CHANNEL, payload) as unknown
      const parsed = parseSessionCacheUsageResponse(raw)
      if (!parsed) throw new Error('session_cache_usage_invalid_response')
      return parsed
    },
    editSessionUserMessageAndTruncate: (payload: {
    sessionId: string
    messageId: string
    content: string
    timestamp?: number
  }): Promise<RendererSessionHistoryMutationResult> =>
    ipcRenderer.invoke('db:messages:edit-user-and-truncate', payload),
    truncateSessionMessagesFrom: (payload: {
    sessionId: string
    messageId: string
    timestamp?: number
    prepareReplayUser?: boolean
  }): Promise<RendererSessionHistoryTruncateResult> =>
    ipcRenderer.invoke('db:messages:truncate-from', payload),
    createSessionBranchThrough: (
    request: CreateSessionBranchCommandRequest,
  ): Promise<RendererSessionHistoryBranchResult> =>
    ipcRenderer.invoke(SESSION_CREATE_BRANCH_CHANNEL, request),
  }
}

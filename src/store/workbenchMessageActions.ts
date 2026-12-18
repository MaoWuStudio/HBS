// SPDX-License-Identifier: MPL-2.0
/** Message history, clarification, and worksurface view actions. */

import { create } from 'zustand';
import { createTranslator, detectAppLocale } from '@shared/i18n/core'
import {
  deriveWorkspacePreferenceMetadata,
  resolveBoundWorkspaceFromMetadata,
  resolveWorkspacePreferenceFromMetadata,
} from '@/features/workspace/workspaceDisplayNames'
import { isEmptyDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { mergeAuthoritativeReloadedMessages } from '@/features/chat/history/messageReloadMerge'
import { findMessageIndexById, inheritMessageIdIndex } from '@/features/chat/history/messageIdIndex'
import {
  getSessionParentSessionId,
  isUserFacingSession,
} from '@/features/sessions/sessionVisibility'
import { DEEPSEEK_FALLBACK_MODEL } from '@shared/providers/providerDefaults'
import {
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import {
  readSessionExecutionRoute,
  resolveSessionExecutionRoute,
  writeSessionExecutionRouteMetadata,
} from '@shared/runtime/sessionExecutionRoute'
import {
  isChatModelSource,
  pickPreferredChatModel,
} from '@/features/chat/models/chatModelSourcePolicy'
import {
  createEmptyPendingClarificationQueue,
  enqueuePendingClarification,
  pendingClarificationKey,
  removePendingClarification,
  selectCurrentPendingClarification,
} from '@/features/chat/turn-control/pendingClarificationQueue'
import type {
  BackendStatusSnapshot,
  BackendType,
  ChatMessageFocusState,
  ChatWorkspaceActiveAssetState,
  ExecEnvironment,
  MessageHistoryPageState,
  MessageProjectionUpdateOptions,
  ModelOption,
  PlanDocumentFocusState,
  SessionFocusState,
  ThinkingDisplayMode,
  ThinkingTier,
  WorkbenchActions,
  WorkbenchState,
  Workspace,
} from '@/app/workbenchStoreTypes'
import {
  buildSessionObjectStateMetadata,
  deriveRecoveredWorksurfaceState,
  PREFERRED_CHAT_MESSAGE_FOCUS_KEY,
  PREFERRED_SESSION_FOCUS_KEY,
} from './sessionWorksurfaceState'
import type {
  ActiveView,
  ChatMessage,
  PersistedBackendType,
  SessionInfo,
} from '@shared/chat/workbenchMessageProtocol'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type {
  SessionHistoryRewindMutationResult,
  SessionHistoryRewindResult,
} from '@shared/chat/chatHistoryRewind'
import type { PlanStep } from '@shared/plans/planProtocol'
import type {
  Plan,
  PlanUpdatePayload,
  SessionArchiveReason,
} from '@shared/chat/workbenchProtocol'
import type { SessionWorkContext } from '@shared/workspace/workContext'
import {
  SESSION_DOMAIN_OBJECT_GRAPH_KEY,
} from '@/features/sessions/sessionDomainObjects';
import {
  SESSION_OBJECT_STATE_KEY,
} from '@/features/sessions/sessionObjectState';
import { deriveSessionRecoveryDiagnostics, formatSessionRecoveryDiagnostics } from '@/features/sessions/sessionRecovery';
import { workbenchStorePersistence } from './workbenchStorePersistence'
import { appendChatMessages, beginMessageArrayUpdate } from '@shared/chat/messageArrayUpdate'
import type { WorkbenchStoreGet, WorkbenchStoreRuntime, WorkbenchStoreSet } from './workbenchStoreRuntime'
import { persistRendererSessionMetadataPatch } from './sessionMetadataPatch'

export function createWorkbenchMessageActions(
  set: WorkbenchStoreSet,
  get: WorkbenchStoreGet,
  runtime: WorkbenchStoreRuntime,
): Partial<WorkbenchActions> {
  const {
    getWb,
    detectStoreLocale,
    storeT,
    normalizeSessionArchiveReason,
    normalizePositiveTimestamp,
    isSessionArchived,
    isSessionArchiveExcluded,
    isAutoArchiveCandidate,
    getDefaultSelectableSessions,
    resolveUserFacingSessionId,
    withSessionArchiveState,
    toSessionMetadata,
    normalizeBackendType,
    normalizeModelLookupId,
    getModelLookupAliases,
    deriveRecoveredExecutionSelection,
    normalizeThinkingTier,
    normalizeThinkingDisplayMode,
    deriveRecoveredInteractionPreferences,
    normalizeExecEnvironment,
    getMetadataString,
    resolveWorkspaceById,
    resolveWorkspaceFromMetadataRecord,
    deriveRecoveredWorkspacePreferences,
    createSessionScopedResetState,
    SESSION_CURRENT_PLAN_MOUNT_KEY,
    PLAN_STATUS_VALUES,
    PLAN_STEP_STATUS_VALUES,
    normalizeMountedString,
    normalizeMountedNumber,
    parseMountedPlanStep,
    parseSessionMountedPlanSnapshot,
    deriveSessionMountedPlanFromMetadata,
    toSessionMountedPlanSnapshot,
    DAY_MS,
    applyAutoArchivePolicy,
    updateSessionById,
    persistLastSessionId,
    getSessionListSortTimestamp,
    INTERRUPTED_TOOL_RESULT,
    planFromServerPayload,
    recoverInterruptedToolCalls,
    recoverIncompletePersistedMessages,
    createMessageHistoryPageState,
    loadPersistedMessagePage,
    resolveSelectedModelOption,
    syncCliModelAvailability,
    resolveEffectiveWorkspace,
    defaultModels,
    MESSAGE_PROJECTION_SYNC_DELAY_MS,
    MESSAGE_PROJECTION_IDLE_TIMEOUT_MS,
    ACTIVE_VIEW_METADATA_IDLE_TIMEOUT_MS,
    INITIAL_MESSAGE_PAGE_SIZE,
    OLDER_MESSAGE_PAGE_SIZE,
    initialState,
    uid,
  } = workbenchStorePersistence
  const {
    getSessionSelectionRequestEpoch,
    isSessionSelectionRequestCurrent,
    maintainSessionMessageCache,
    persistCurrentSessionInteractionPreferences,
    persistSessionWorkContext,
    persistCurrentSessionWorkspacePreferences,
    persistCurrentSessionWorkbenchState,
    persistCurrentSessionMountedPlan,
    syncCurrentSessionObjectState,
    cancelScheduledCurrentSessionProjectionSync,
    syncCurrentSessionProjectionsNow,
    scheduleCurrentSessionProjectionSync,
    syncCurrentSessionProjectionsForMessageUpdate,
    buildActiveViewSessionMetadataUpdate,
    pendingActiveViewMetadataBySession,
    flushDeferredActiveViewMetadata,
    scheduleDeferredActiveViewMetadata,
    beginSessionMessagePageRequest,
    invalidateSessionMessagePageRequests,
    isSessionMessagePageRequestCurrent,
  } = runtime

  const refreshSessionAfterHistoryMutation = async (
    sessionId: string,
    messageCount: number,
    committedPage?: RendererMessagePage,
  ) => {
    const wb = getWb()
    if (!committedPage && !wb?.loadMessagePage) {
      throw new Error('Authoritative message history bridge is unavailable.')
    }
    let page: { messages: ChatMessage[]; history: MessageHistoryPageState }
    if (committedPage) {
      const messages = Array.isArray(committedPage.messages) ? committedPage.messages : []
      page = {
        messages,
        history: createMessageHistoryPageState(
          messages,
          Boolean(committedPage.hasMore),
          committedPage,
        ),
      }
    } else {
      if (!wb) throw new Error('Authoritative message history bridge is unavailable.')
      page = await loadPersistedMessagePage(wb, sessionId, {
          limit: INITIAL_MESSAGE_PAGE_SIZE,
      })
    }
    const now = Date.now()
    let applied = false
    set((current) => {
      const currentRevision = current.messageHistoryBySession[sessionId]?.historyRevision
      const incomingRevision = page.history.historyRevision
      if (currentRevision !== undefined && incomingRevision !== undefined && currentRevision > incomingRevision) {
        return {}
      }
      applied = true
      const lastMessageAt = page.messages.at(-1)?.timestamp
      return {
        ...(current.currentSessionId === sessionId ? { messages: page.messages } : {}),
        messagesBySession: {
          ...current.messagesBySession,
          [sessionId]: page.messages,
        },
        messageHistoryBySession: {
          ...current.messageHistoryBySession,
          [sessionId]: {
            ...page.history,
            ...(page.history.rewindStatus === undefined && current.messageHistoryBySession[sessionId]?.rewindStatus !== undefined
              ? { rewindStatus: current.messageHistoryBySession[sessionId].rewindStatus }
              : {}),
          },
        },
        sessions: current.sessions.map((session) => session.id === sessionId
          ? {
              ...session,
              updatedAt: Math.max(session.updatedAt, now),
              messageCount,
              ...(typeof lastMessageAt === 'number'
                ? { lastMessageAt }
                : { lastMessageAt: null }),
            }
          : session),
      }
    })
    if (!applied) return
    maintainSessionMessageCache({ touchSessionId: sessionId })
    if (get().currentSessionId === sessionId) {
      syncCurrentSessionObjectState()
    }
  }

  const reconcileCommittedHistoryMutation = async (
    sessionId: string,
    messageCount: number,
    committedPage: RendererMessagePage,
  ): Promise<boolean> => {
    try {
      await refreshSessionAfterHistoryMutation(sessionId, messageCount, committedPage)
      return true
    } catch (error) {
      // The Main transaction has already committed. A renderer hydration
      // failure must not turn a successful destructive mutation into a
      // retryable operation against an anchor that no longer exists.
      console.error('[Store] Failed to hydrate committed history mutation:', error)
      set((current) => {
        const { [sessionId]: _removedMessages, ...messagesBySession } = current.messagesBySession
        const { [sessionId]: _removedHistory, ...messageHistoryBySession } = current.messageHistoryBySession
        return {
          ...(current.currentSessionId === sessionId ? { messages: [] } : {}),
          messagesBySession,
          messageHistoryBySession,
          sessions: current.sessions.map((session) => session.id === sessionId
            ? { ...session, messageCount, updatedAt: Math.max(session.updatedAt, Date.now()) }
            : session),
        }
      })
      maintainSessionMessageCache({ forgetSessionIds: [sessionId] })
      return false
    }
  }

  const activeHistoryMutationBySession = new Map<string, Promise<void>>()

  const rewindUnavailable = (cause: unknown): Extract<SessionHistoryRewindResult<never>, { ok: false }> => ({
    ok: false,
    error: {
      code: 'unavailable',
      message: cause instanceof Error ? cause.message : 'The session history rewind bridge is unavailable.',
    },
  })

  const readRewindExpectedRevision = async (sessionId: string): Promise<SessionHistoryRewindResult<number>> => {
    const revision = get().messageHistoryBySession[sessionId]?.historyRevision
    if (Number.isSafeInteger(revision) && revision! >= 0) return { ok: true, value: revision! }
    const wb = getWb()
    if (!wb?.getSessionHistoryRewindStatus) return rewindUnavailable(null)
    const result = await wb.getSessionHistoryRewindStatus({ sessionId })
    // A status-only read cannot assign a revision to the existing message page.
    // The mutation will return the matching authoritative page and status.
    return result.ok ? { ok: true, value: result.value.historyRevision } : result
  }

  const reconcileRewindMutation = async (result: SessionHistoryRewindMutationResult) => {
    const rendererHydrated = await reconcileCommittedHistoryMutation(result.sessionId, result.messageCount, {
      ...result.messagePage,
      rewindStatus: result.rewindStatus,
    })
    const currentRevision = get().messageHistoryBySession[result.sessionId]?.historyRevision
    if (currentRevision === undefined || currentRevision <= result.historyRevision) {
      get().mergeSessionIndex([result.session])
    }
    return { ...result, rendererHydrated }
  }

  const settleStoppedMessageProjection = (expected?: Readonly<{
    sessionId: string
    messageId: string
  }>): void => {
    const state = get()
    const sessionId = expected?.sessionId ?? state.currentSessionId
    if (
      !sessionId
      || state.currentSessionId !== sessionId
      || activeHistoryMutationBySession.has(sessionId)
    ) return

    let messageIndex = expected
      ? findMessageIndexById(state.messages, expected.messageId)
      : -1
    if (!expected) {
      for (let index = state.messages.length - 1; index >= 0; index -= 1) {
        if (isAssistantActivityInFlight(state.messages[index]!)) {
          messageIndex = index
          break
        }
      }
    }
    const message = messageIndex >= 0 ? state.messages[messageIndex] : undefined
    if (!message || !isAssistantActivityInFlight(message)) return

    const interrupted = storeT()('common.interrupted')
    const toolCalls = message.toolCalls?.map((toolCall) => (
      toolCall.status === 'pending' || toolCall.status === 'running'
        ? { ...toolCall, status: 'failed' as const }
        : toolCall
    ))
    const runtimeActivity = message.meta?.runtimeActivity
    const meta = runtimeActivity
      && typeof runtimeActivity === 'object'
      && !Array.isArray(runtimeActivity)
      && (runtimeActivity as { status?: unknown }).status === 'running'
      ? {
          ...message.meta,
          runtimeActivity: {
            ...runtimeActivity,
            status: 'failed',
            completedAt: Date.now(),
          },
        }
      : message.meta
    const messages = [...state.messages]
    messages[messageIndex] = {
      ...message,
      content: message.content
        ? `${message.content}\n\n*[${interrupted}]*`
        : `*[${interrupted}]*`,
      isComplete: true,
      ...(toolCalls ? { toolCalls } : {}),
      ...(meta ? { meta } : {}),
    }
    inheritMessageIdIndex(state.messages, messages)
    set({
      messages,
      messagesBySession: {
        ...state.messagesBySession,
        [sessionId]: messages,
      },
    })
    maintainSessionMessageCache({ touchSessionId: sessionId })
    // Main owns the durable terminal row. This is only the immediate Renderer
    // projection after Host acknowledged the exact stop request.
  }

  const runSessionHistoryMutation = <T>(
    sessionId: string,
    mutation: () => Promise<T>,
  ): Promise<T> => {
    const previous = activeHistoryMutationBySession.get(sessionId) ?? Promise.resolve()
    const current = previous.then(mutation)
    const observed = current.then(
      () => undefined,
      (error) => {
        console.error('[Store] Durable history mutation failed:', error)
      },
    )
    activeHistoryMutationBySession.set(sessionId, observed)
    // Close the paging generation synchronously, before waiting for an earlier
    // history mutation, so an older page can never land while the rewrite is queued.
    invalidateSessionMessagePageRequests(sessionId)
    set((state) => {
      const history = state.messageHistoryBySession[sessionId]
      if (!history?.loading) return {}
      return {
        messageHistoryBySession: {
          ...state.messageHistoryBySession,
          [sessionId]: { ...history, loading: false },
        },
      }
    })
    return (async () => {
      try {
        return await current
      } finally {
        if (activeHistoryMutationBySession.get(sessionId) === observed) {
          activeHistoryMutationBySession.delete(sessionId)
        }
      }
    })()
  }

  const updateMessagesInSessions: WorkbenchActions['updateMessagesInSessions'] = (updates, options) => {
    const state = get()
    const changed = new Map<string, { source: ChatMessage[]; edit: ReturnType<typeof beginMessageArrayUpdate>; renamed: boolean }>()
    const touched = new Set<string>()
    for (const { sessionId, id, partial } of updates) {
      if (!sessionId) continue
      const entry = changed.get(sessionId)
      const source = entry?.source ?? (state.currentSessionId === sessionId
        ? state.messages : state.messagesBySession[sessionId] ?? [])
      // A batch may rename a row before updating it again. Never cache an index
      // on an array we are still mutating, or inherit it after an identity change.
      const index = entry?.renamed ? entry.edit.findId(id) : findMessageIndexById(source, id)
      if (index < 0) continue
      const next = entry ?? { source, edit: beginMessageArrayUpdate(source), renamed: false }
      const previous = next.edit.at(index)
      if (Object.prototype.hasOwnProperty.call(partial, 'id') && partial.id !== previous.id) next.renamed = true
      next.edit.replace(index, { ...previous, ...partial })
      changed.set(sessionId, next)
      touched.delete(sessionId); touched.add(sessionId)
    }
    if (!changed.size) return
    const messagesBySession = { ...state.messagesBySession }
    for (const [sessionId, entry] of changed) {
      const messages = entry.edit.finish()
      if (!entry.renamed) inheritMessageIdIndex(entry.source, messages)
      messagesBySession[sessionId] = messages
    }
    const current = state.currentSessionId && changed.has(state.currentSessionId) ? messagesBySession[state.currentSessionId] : undefined
    set({ ...(current ? { messages: current } : {}), messagesBySession })
    // One flush publishes every session together and performs cache maintenance
    // once. Main-only updates already belong to the protected reading window.
    if ([...touched].some(sessionId => sessionId !== state.currentSessionId)) {
      maintainSessionMessageCache({ touchSessionIds: [...touched] })
    }
    if (current && state.currentSessionId && !options?.deferProjection) {
      syncCurrentSessionProjectionsForMessageUpdate(state.currentSessionId, options)
    }
  }

  return {
    // -- 消息 --
    addMessageToSession: (sessionId, message, options) => {
      if (!sessionId) {
        return Promise.resolve()
      }

      const s = get()

      const baseMessages = s.currentSessionId === sessionId
        ? s.messages
        : s.messagesBySession[sessionId] ?? []
      const msgs = appendChatMessages(baseMessages, [message])
      set({
        ...(s.currentSessionId === sessionId ? { messages: msgs } : {}),
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]: msgs,
        },
      })
      maintainSessionMessageCache({ touchSessionId: sessionId })

      if (s.currentSessionId === sessionId) {
        syncCurrentSessionProjectionsForMessageUpdate(sessionId, options)
      }
      return Promise.resolve()
    },

    updateMessageInSession: (sessionId, id, partial, options) => updateMessagesInSessions([{ sessionId, id, partial }], options),
    updateMessagesInSessions,

    setMessages: (messages) => {
      const currentSessionId = get().currentSessionId
      if (!currentSessionId) {
        set({ messages })
        return
      }
      get().setMessagesForSession(currentSessionId, messages)
    },

    setMessagesForSession: (sessionId, messages, history, options) => {
      const s = get()
      if (!sessionId) {
        return
      }
      invalidateSessionMessagePageRequests(sessionId)
      const previousHistory = s.messageHistoryBySession[sessionId]
      const suppliedHistory = history ?? (
        previousHistory
          ? {
              ...previousHistory,
              oldestMessageId: messages[0]?.id ?? null,
            }
          : createMessageHistoryPageState(messages, false)
      )
      const nextHistory = suppliedHistory.rewindStatus === undefined && previousHistory?.rewindStatus !== undefined
        ? { ...suppliedHistory, rewindStatus: previousHistory.rewindStatus }
        : suppliedHistory
      set({
        ...(s.currentSessionId === sessionId ? { messages } : {}),
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]: messages,
        },
        messageHistoryBySession: {
          ...s.messageHistoryBySession,
          [sessionId]: nextHistory,
        },
      })
      maintainSessionMessageCache({ touchSessionId: sessionId })
      if (s.currentSessionId === sessionId) {
        if (options?.deferProjectionSync) scheduleCurrentSessionProjectionSync(sessionId)
        else syncCurrentSessionObjectState()
      }
    },

    editMessageAndTruncateSession: async (sessionId, messageId, content) => {
      const wb = getWb()
      if (!wb?.editSessionUserMessageAndTruncate) {
        throw new Error('Durable edit history bridge is unavailable.')
      }
      return runSessionHistoryMutation(sessionId, async () => {
        const result = await wb.editSessionUserMessageAndTruncate({
          sessionId,
          messageId,
          content,
          timestamp: Date.now(),
        })
        const rendererHydrated = await reconcileCommittedHistoryMutation(
          sessionId,
          result.messageCount,
          result.messagePage,
        )
        return { ...result, rendererHydrated }
      })
    },

    beginSessionHistoryRewind: (sessionId, userMessageId) => {
      const requestId = uid()
      return runSessionHistoryMutation(sessionId, async () => {
        const wb = getWb()
        if (!wb?.beginSessionHistoryRewind) return rewindUnavailable(null)
        try {
          const revision = await readRewindExpectedRevision(sessionId)
          if (!revision.ok) return revision
          const result = await wb.beginSessionHistoryRewind({
            sessionId,
            userMessageId,
            requestId,
            expectedHistoryRevision: revision.value,
          })
          return result.ok ? { ok: true as const, value: await reconcileRewindMutation(result.value) } : result
        } catch (cause) {
          return rewindUnavailable(cause)
        }
      })
    },

    deleteSessionHistoryRewindArchive: async (sessionId, rewindId) => {
      const wb = getWb()
      if (!wb?.deleteSessionHistoryRewindArchive) return rewindUnavailable(null)
      try {
        const result = await wb.deleteSessionHistoryRewindArchive({ sessionId, rewindId })
        // 当前对话没动：消息页和历史版本号照旧，只换回退状态
        if (result.ok) set((state) => {
          const history = state.messageHistoryBySession[sessionId]
          return history ? { messageHistoryBySession: { ...state.messageHistoryBySession, [sessionId]: { ...history, rewindStatus: result.value.rewindStatus } } } : {}
        })
        return result
      } catch (cause) {
        return rewindUnavailable(cause)
      }
    },

    undoSessionHistoryRewind: (sessionId, rewindId) => runSessionHistoryMutation(sessionId, async () => {
      const wb = getWb()
      if (!wb?.undoSessionHistoryRewind) return rewindUnavailable(null)
      try {
        const revision = await readRewindExpectedRevision(sessionId)
        if (!revision.ok) return revision
        const result = await wb.undoSessionHistoryRewind({ sessionId, rewindId, expectedHistoryRevision: revision.value })
        return result.ok ? { ok: true as const, value: await reconcileRewindMutation(result.value) } : result
      } catch (cause) {
        return rewindUnavailable(cause)
      }
    }),

    truncateMessagesFromSession: async (sessionId, messageId, options) => {
      const wb = getWb()
      if (!wb?.truncateSessionMessagesFrom) {
        throw new Error('Durable truncate history bridge is unavailable.')
      }
      return runSessionHistoryMutation(sessionId, async () => {
        const result = await wb.truncateSessionMessagesFrom({
          sessionId,
          messageId,
          timestamp: Date.now(),
          prepareReplayUser: options?.prepareReplayUser === true,
        })
        const rendererHydrated = await reconcileCommittedHistoryMutation(
          sessionId,
          result.messageCount,
          result.messagePage,
        )
        return {
          ...result,
          rendererHydrated,
          ...(result.replayUser
            ? {
                replayUser: {
                  id: result.replayUser.id,
                  content: result.replayUser.content,
                  ...(result.replayUser.modelContent
                    ? { modelContent: result.replayUser.modelContent }
                    : {}),
                  ...(result.replayUser.attachments
                    ? { attachments: result.replayUser.attachments }
                    : {}),
                },
              }
            : {}),
        }
      })
    },

    cloneMessagesToBranch: async (sourceSessionId, targetSession, throughMessageId, predictionCandidateId) => {
      const wb = getWb()
      if (!wb?.createSessionBranchThrough) {
        throw new Error('Durable branch history bridge is unavailable.')
      }
      return runSessionHistoryMutation(sourceSessionId, async () => {
        const stateBeforeLoad = get()
        const sourceSessionBeforeLoad = stateBeforeLoad.sessions.find((entry) => entry.id === sourceSessionId) ?? null
        const persistedSourceMetadata = sourceSessionBeforeLoad?.metadata && typeof sourceSessionBeforeLoad.metadata === 'object'
          ? sourceSessionBeforeLoad.metadata as Record<string, unknown>
          : wb.getSessionMetadata
            ? ((await wb.getSessionMetadata(sourceSessionId).catch(() => null)) as Record<string, unknown> | null)
            : null
        const state = get()
        const sourceIsActive = state.currentSessionId === sourceSessionId
        const sourceSession = state.sessions.find((entry) => entry.id === sourceSessionId) ?? sourceSessionBeforeLoad
        const sourceMetadataRecord = sourceSession?.metadata && typeof sourceSession.metadata === 'object'
          ? sourceSession.metadata as Record<string, unknown>
          : persistedSourceMetadata
        const inheritedPreferences = sourceMetadataRecord
          ? Object.fromEntries(
              Object.entries(sourceMetadataRecord).filter(
                ([key]) => key.startsWith('preferred') || key === 'workContext' || key === 'agentConfig',
              ),
            )
          : {}
        const sessionMetadataRecord: Record<string, unknown> = {
          ...inheritedPreferences,
          ...(sourceSession?.workContext && inheritedPreferences.workContext === undefined
            ? { workContext: sourceSession.workContext }
            : {}),
          ...(sourceSession?.workspaceCollectionId && inheritedPreferences.preferredWorkspaceCollectionId === undefined
            ? { preferredWorkspaceCollectionId: sourceSession.workspaceCollectionId }
            : {}),
          ...(sourceSession?.workspacePath && inheritedPreferences.preferredWorkspacePath === undefined
            ? { preferredWorkspacePath: sourceSession.workspacePath }
            : {}),
          ...(targetSession.metadata ?? {}),
        }
        const preferredWorkspace = resolveWorkspaceFromMetadataRecord(
          sessionMetadataRecord,
          state.workspaces,
          sourceIsActive ? state.currentWorkspace : null,
        )
        const workspacePreference = deriveWorkspacePreferenceMetadata(preferredWorkspace, state.workspaces)
        const targetMetadata = {
          ...sessionMetadataRecord,
          preferredModelId: sessionMetadataRecord.preferredModelId
            ?? targetSession.model
            ?? sourceSession?.model
            ?? state.selectedModel,
          preferredBackendType: sessionMetadataRecord.preferredBackendType
            ?? targetSession.backendType
            ?? sourceSession?.backendType
            ?? state.selectedBackendType,
          preferredThinkingTier: sessionMetadataRecord.preferredThinkingTier ?? state.thinkingTier,
          preferredThinkingDisplayMode: sessionMetadataRecord.preferredThinkingDisplayMode
            ?? state.thinkingDisplayMode,
          preferredWorkspaceId: getMetadataString(sessionMetadataRecord, 'preferredWorkspaceId')
            ?? workspacePreference.preferredWorkspaceId,
          preferredWorkspacePath: getMetadataString(sessionMetadataRecord, 'preferredWorkspacePath')
            ?? workspacePreference.preferredWorkspacePath,
          preferredProjectPath: getMetadataString(sessionMetadataRecord, 'preferredProjectPath')
            ?? workspacePreference.preferredProjectPath,
          preferredUseWorktree: typeof sessionMetadataRecord.preferredUseWorktree === 'boolean'
            ? sessionMetadataRecord.preferredUseWorktree
            : (sourceIsActive ? state.useWorktree : false),
          preferredExecEnvironment: normalizeExecEnvironment(sessionMetadataRecord.preferredExecEnvironment)
            ?? (sourceIsActive ? state.execEnvironment : 'local'),
        }
        const durableTargetSession = {
          ...targetSession,
          model: targetSession.model ?? String(targetMetadata.preferredModelId),
          backendType: (
            normalizeBackendType(targetMetadata.preferredBackendType) ?? state.selectedBackendType
          ) as SessionInfo['backendType'],
          metadata: targetMetadata,
        }
        const result = await wb.createSessionBranchThrough({
          sourceSessionId,
          ...(predictionCandidateId && { predictionCandidateId }),
          ...(throughMessageId !== undefined ? { throughMessageId } : {}),
          title: durableTargetSession.title,
          initialMetadata: toSessionMetadata(durableTargetSession) ?? undefined,
        })
        const authoritativeSession: SessionInfo = result.session
        set((current) => ({
          sessions: current.sessions.some((session) => session.id === authoritativeSession.id)
            ? current.sessions.map((session) => session.id === authoritativeSession.id
                ? authoritativeSession
                : session)
            : [...current.sessions, authoritativeSession].sort((left, right) =>
                getSessionListSortTimestamp(right) - getSessionListSortTimestamp(left)),
        }))
        const rendererHydrated = await reconcileCommittedHistoryMutation(
          authoritativeSession.id,
          result.messageCount,
          result.messagePage,
        )
        return {
          ...result,
          session: authoritativeSession,
          rendererHydrated,
        }
      })
    },

    ...(() => {
      const loadOlderMessageWindow = async (
        sessionId: string,
        untilMessageId?: string,
      ) => {
      const wb = getWb()
      if (!sessionId || !wb?.loadMessagePage) {
        return 'unavailable' as const
      }

      const state = get()
      const mainColumn = state.currentSessionId === sessionId
      const sideColumn = state.workbenchPanel.sessionId === sessionId && state.workbenchPanel.tabs.includes('session')
      if (!mainColumn && !sideColumn) {
        return 'superseded' as const
      }
      if (activeHistoryMutationBySession.has(sessionId)) {
        return 'busy' as const
      }
      const history = state.messageHistoryBySession[sessionId]
      if (!history) return 'unavailable' as const
      if (!history.hasMore) return 'exhausted' as const
      if (history.loading) return 'already_loading' as const
      const baseMessages = state.currentSessionId === sessionId
        ? state.messages
        : state.messagesBySession[sessionId] ?? []
      if (untilMessageId && baseMessages.some(message => message.id === untilMessageId)) {
        return 'loaded' as const
      }
      const oldestMessageId = history.oldestMessageId ?? baseMessages[0]?.id ?? null
      if (!oldestMessageId) {
        return 'unavailable' as const
      }
      const requestEpoch = beginSessionMessagePageRequest(sessionId)
      const selectionRequestEpoch = getSessionSelectionRequestEpoch()
      const ownsColumn = (current: ReturnType<typeof get>) => mainColumn
        ? current.currentSessionId === sessionId && isSessionSelectionRequestCurrent(selectionRequestEpoch)
        : current.workbenchPanel.sessionId === sessionId && current.workbenchPanel.tabs.includes('session')

      set((current) => ({
        messageHistoryBySession: {
          ...current.messageHistoryBySession,
          [sessionId]: {
            ...current.messageHistoryBySession[sessionId],
            hasMore: current.messageHistoryBySession[sessionId]?.hasMore ?? true,
            loading: true,
            oldestMessageId,
          },
        },
      }))

      try {
        let latestFetched = await loadPersistedMessagePage(wb, sessionId, {
          limit: OLDER_MESSAGE_PAGE_SIZE,
          beforeMessageId: oldestMessageId,
        })
        const batchesNewestFirst: ChatMessage[][] = [latestFetched.messages]
        if (untilMessageId) {
          let cursor = latestFetched.messages[0]?.id ?? null
          while (
            cursor
            && latestFetched.history.hasMore
            && !latestFetched.messages.some(message => message.id === untilMessageId)
            && isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
            && ownsColumn(get())
          ) {
            const expectedRevision = get().messageHistoryBySession[sessionId]?.historyRevision
            if (
              typeof latestFetched.history.historyRevision === 'number'
              && typeof expectedRevision === 'number'
              && latestFetched.history.historyRevision !== expectedRevision
            ) {
              break
            }
            const earlierPage = await loadPersistedMessagePage(wb, sessionId, {
              limit: OLDER_MESSAGE_PAGE_SIZE,
              beforeMessageId: cursor,
            })
            if (
              typeof earlierPage.history.historyRevision === 'number'
              && typeof latestFetched.history.historyRevision === 'number'
              && earlierPage.history.historyRevision !== latestFetched.history.historyRevision
            ) {
              latestFetched = earlierPage
              break
            }
            latestFetched = earlierPage
            if (earlierPage.messages.length === 0) break
            batchesNewestFirst.push(earlierPage.messages)
            const nextCursor = earlierPage.messages[0]?.id ?? null
            if (!nextCursor || nextCursor === cursor) break
            cursor = nextCursor
          }
        }
        const page = batchesNewestFirst.length === 1
          ? latestFetched
          : {
              messages: [...batchesNewestFirst].reverse().flat(),
              history: latestFetched.history,
            }
        const responseHistoryRevision = page.history.historyRevision
        const stateBeforeCommit = get()
        const historyBeforeCommit = stateBeforeCommit.messageHistoryBySession[sessionId]
        const requestStillOwnsLoading = isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
          && ownsColumn(stateBeforeCommit)
          && historyBeforeCommit?.loading === true
          && historyBeforeCommit.oldestMessageId === oldestMessageId
        if (
          requestStillOwnsLoading
          && typeof responseHistoryRevision === 'number'
          && typeof historyBeforeCommit?.historyRevision === 'number'
          && responseHistoryRevision !== historyBeforeCommit.historyRevision
        ) {
          let reloadedCurrentSession = false
          if (responseHistoryRevision > historyBeforeCommit.historyRevision) {
            const latestPage = await loadPersistedMessagePage(wb, sessionId, {
              limit: INITIAL_MESSAGE_PAGE_SIZE,
            })
            set((current) => {
              const currentHistory = current.messageHistoryBySession[sessionId]
              if (
                !isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
                || !ownsColumn(current)
                || currentHistory?.loading !== true
                || currentHistory.oldestMessageId !== oldestMessageId
              ) return {}
              const latestHistoryRevision = latestPage.history.historyRevision
              if (
                typeof latestHistoryRevision === 'number'
                && typeof currentHistory.historyRevision === 'number'
                && latestHistoryRevision < currentHistory.historyRevision
              ) {
                return {
                  messageHistoryBySession: {
                    ...current.messageHistoryBySession,
                    [sessionId]: { ...currentHistory, loading: false },
                  },
                }
              }
              const currentMessages = current.currentSessionId === sessionId
                ? current.messages
                : current.messagesBySession[sessionId] ?? []
              const nextMessages = mergeAuthoritativeReloadedMessages(
                currentMessages,
                latestPage.messages,
              )
              reloadedCurrentSession = current.currentSessionId === sessionId
              return {
                ...(reloadedCurrentSession ? { messages: nextMessages } : {}),
                messagesBySession: {
                  ...current.messagesBySession,
                  [sessionId]: nextMessages,
                },
                messageHistoryBySession: {
                  ...current.messageHistoryBySession,
                  [sessionId]: latestPage.history,
                },
              }
            })
            if (reloadedCurrentSession) {
              syncCurrentSessionObjectState()
            } else {
              set((current) => {
                const currentHistory = current.messageHistoryBySession[sessionId]
                if (
                  !isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
                  || currentHistory?.loading !== true
                  || currentHistory.oldestMessageId !== oldestMessageId
                ) return {}
                return {
                  messageHistoryBySession: {
                    ...current.messageHistoryBySession,
                    [sessionId]: { ...currentHistory, loading: false },
                  },
                }
              })
            }
          } else {
            set((current) => {
              const currentHistory = current.messageHistoryBySession[sessionId]
              if (
                !isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
                || currentHistory?.loading !== true
                || currentHistory.oldestMessageId !== oldestMessageId
              ) return {}
              return {
                messageHistoryBySession: {
                  ...current.messageHistoryBySession,
                  [sessionId]: { ...currentHistory, loading: false },
                },
              }
            })
          }
          // The requested page did not land: a newer durable history revision
          // replaced it. Reloading the latest window repairs Renderer state but
          // does not satisfy the original "load earlier" command.
          return 'superseded'
        }
        let loadedCurrentSession = false
        set((current) => {
          const currentHistory = current.messageHistoryBySession[sessionId]
          const requestIsCurrent = isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
            && ownsColumn(current)
            && currentHistory?.loading === true
            && currentHistory.oldestMessageId === oldestMessageId
            && (
              responseHistoryRevision === undefined
              || currentHistory.historyRevision === undefined
              || responseHistoryRevision === currentHistory.historyRevision
            )
          if (!requestIsCurrent) {
            if (
              isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
              && currentHistory?.loading === true
              && currentHistory.oldestMessageId === oldestMessageId
            ) {
              return {
                messageHistoryBySession: {
                  ...current.messageHistoryBySession,
                  [sessionId]: {
                    ...currentHistory,
                    loading: false,
                  },
                },
              }
            }
            return {}
          }
          const currentMessages = current.currentSessionId === sessionId
            ? current.messages
            : current.messagesBySession[sessionId] ?? []
          const existingIds = new Set(currentMessages.map((message) => message.id))
          const olderMessages = page.messages.filter((message) => !existingIds.has(message.id))
          const nextMessages = olderMessages.length > 0
            ? [...olderMessages, ...currentMessages]
            : currentMessages
          loadedCurrentSession = true
          return {
            ...(current.currentSessionId === sessionId ? { messages: nextMessages } : {}),
            messagesBySession: {
              ...current.messagesBySession,
              [sessionId]: nextMessages,
            },
            messageHistoryBySession: {
              ...current.messageHistoryBySession,
              [sessionId]: {
                ...currentHistory,
                hasMore: page.history.hasMore,
                loading: false,
                oldestMessageId: nextMessages[0]?.id ?? null,
                historyRevision: page.history.historyRevision,
                ...(page.history.rewindStatus !== undefined ? { rewindStatus: page.history.rewindStatus } : {}),
                firstHistorySequence: Number.isSafeInteger(nextMessages[0]?.historySequence)
                  ? nextMessages[0]!.historySequence!
                  : null,
                lastHistorySequence: Number.isSafeInteger(nextMessages.at(-1)?.historySequence)
                  ? nextMessages.at(-1)!.historySequence!
                  : null,
              },
            },
          }
        })
        return loadedCurrentSession ? 'loaded' : 'superseded'
      } catch (err) {
        console.warn('[Store] 加载更早会话消息失败:', err)
        set((current) => {
          const currentHistory = current.messageHistoryBySession[sessionId]
          if (
            !isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
            || currentHistory?.oldestMessageId !== oldestMessageId
          ) {
            return {}
          }
          return {
            messageHistoryBySession: {
              ...current.messageHistoryBySession,
              [sessionId]: {
                ...(currentHistory ?? createMessageHistoryPageState([], true)),
                loading: false,
              },
            },
          }
        })
        return ownsColumn(get())
          && isSessionMessagePageRequestCurrent(sessionId, requestEpoch)
          ? 'unavailable'
          : 'superseded'
      }
  }

      return {
        loadOlderMessagesForSession: (sessionId: string) => loadOlderMessageWindow(sessionId),
        loadMessagesThroughTargetForSession: (sessionId: string, targetMessageId: string) =>
          loadOlderMessageWindow(sessionId, targetMessageId),
      }
    })(),

    forceStopGeneration: settleStoppedMessageProjection,

    // -- 视图 --
    setActiveView: (view, options) => {
      const currentSessionId = get().currentSessionId
      if (!currentSessionId) {
        set({
          activeView: view,
          ...(view !== 'chat'
            ? {
                chatPlanPanelOpen: false,
                chatContextDrawerOpen: false,
                chatMessageFocus: { messageId: null },
              }
            : {}),
        })
        return
      }

      const currentSession = get().sessions.find((session) => session.id === currentSessionId)
      const metadataUpdate = buildActiveViewSessionMetadataUpdate(currentSession, view)
      if (!options?.deferSessionMetadata) {
        pendingActiveViewMetadataBySession.delete(currentSessionId)
      }

      set((s) => ({
        activeView: view,
        ...(view !== 'chat'
          ? {
              chatPlanPanelOpen: false,
              chatContextDrawerOpen: false,
              chatMessageFocus: { messageId: null },
            }
          : {}),
        sessions: metadataUpdate.shouldPersist && !options?.deferSessionMetadata
          ? updateSessionById(s.sessions, currentSessionId, (session) => ({
              ...session,
              metadata: metadataUpdate.metadata,
            }))
          : s.sessions,
      }))

      if (!metadataUpdate.shouldPersist) {
        return
      }

      if (options?.deferSessionMetadata) {
        scheduleDeferredActiveViewMetadata(currentSessionId, view)
        return
      }

      void persistRendererSessionMetadataPatch({
        returnMetadata: false,
        sessionId: currentSessionId,
        previous: currentSession?.metadata,
        next: metadataUpdate.metadata,
        touchUpdatedAt: true,
      }).catch((error) => console.warn('[Store] Failed to persist active view:', error))
    },

    openChatPlanPanel: () => {
      set({
        activeView: 'chat',
        chatPlanPanelOpen: true,
      })
    },

    closeChatPlanPanel: () => {
      set({ chatPlanPanelOpen: false })
    },

    toggleChatPlanPanel: () => {
      set((s) => ({
        activeView: 'chat',
        chatPlanPanelOpen: !s.chatPlanPanelOpen,
      }))
    },

    setChatContextDrawerOpen: (open) => {
      set({
        activeView: 'chat',
        chatContextDrawerOpen: open,
      })
    },

    toggleChatContextDrawer: () => {
      set((s) => ({
        activeView: 'chat',
        chatContextDrawerOpen: !s.chatContextDrawerOpen,
      }))
    },

    setChatWorkspaceActiveAsset: (asset) => {
      if (!asset?.path) {
        set({
          chatWorkspaceActiveAsset: {
            path: null,
          },
        })
        return
      }

      set({
        chatWorkspaceActiveAsset: {
          ...asset,
          updatedAt: Date.now(),
        },
      })
    },

  }
}
